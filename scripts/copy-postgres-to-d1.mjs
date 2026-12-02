#!/usr/bin/env node
/**
 * One-time copy of openreply's data from the Mac's Postgres (and the YouTube
 * poll state from its Redis) into the D1 database "openreply".
 *
 * Run it at the cutover, after the Mac stack has stopped taking work, from the
 * repository root on the Mac:
 *
 *   node scripts/copy-postgres-to-d1.mjs            # dry run: counts and estimate only
 *   node scripts/copy-postgres-to-d1.mjs --execute  # replaces everything in D1
 *
 * What it does:
 * 1. Reads every table with `docker exec <postgres> psql`, one JSON row per line.
 * 2. Converts each value to what Prisma writes on D1: dates as
 *    "YYYY-MM-DDTHH:MM:SS.mmm+00:00" text, booleans as 0/1, lists and JSON as
 *    JSON text. Column types come from migrations/0001_init.sql.
 * 3. Reads the YouTube poller's cursor and poll times from Redis into
 *    YouTubePollState, so no campaign starts over.
 * 4. Writes one SQL file that empties every D1 table and inserts all rows,
 *    runs it with `wrangler d1 execute --remote`, then compares row counts.
 *
 * The SQL file holds encrypted tokens and email addresses. It is written to a
 * private temporary directory with mode 0600 and deleted at the end. Nothing
 * from the rows is printed.
 *
 * D1's free plan allows 100,000 rows written per day, and each index on a
 * table adds a write per row. The dry run prints an estimate; --execute stops
 * when the estimate is over 90,000 unless --force is given.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const D1_DATABASE = option("database", "openreply");
const PG_CONTAINER = option("postgres", "openreply-prod-postgres-1");
const REDIS_CONTAINER = option("redis", "openreply-prod-redis-1");
const EXECUTE = flag("execute");
const FORCE = flag("force");
const ROWS_WRITTEN_BUDGET = 90_000;

// Parents before children, so foreign keys hold as rows go in.
const TABLES = [
  "User",
  "Account",
  "Session",
  "VerificationToken",
  "Workspace",
  "WorkspaceMember",
  "WorkspaceInvitation",
  "InstagramAccount",
  "FollowerSnapshot",
  "YouTubeChannel",
  "Automation",
  "DmLog",
  "YouTubeReplyLog",
  "InstagramReplyLog",
  "ProcessedComment",
  "TrackedLink",
  "LinkClick",
  "WebhookEvent",
  "OperationalEvent",
];
const POLL_STATE_TABLE = "YouTubePollState";

/** Column name to declared type, and index count, per table, from the migration. */
function readD1Schema() {
  const sql = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
  const tables = new Map();
  for (const match of sql.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)) {
    const columns = new Map();
    for (const line of match[2].split("\n")) {
      const column = line.match(/^\s+"(\w+)" (\w+)/);
      if (column) columns.set(column[1], column[2].toUpperCase());
    }
    tables.set(match[1], { columns, indexes: 0 });
  }
  for (const match of sql.matchAll(/CREATE (?:UNIQUE )?INDEX "\w+" ON "(\w+)"/g)) {
    const table = tables.get(match[1]);
    if (table) table.indexes += 1;
  }
  return tables;
}

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
}

function psqlJsonRows(table) {
  // The container knows its own user and database, so none are passed here.
  const query = `SELECT row_to_json(t) FROM "${table}" t`;
  const out = run("docker", [
    "exec",
    PG_CONTAINER,
    "sh",
    "-c",
    `psql -X -q -A -t -P pager=off -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c '${query.replace(/'/g, "'\\''")}'`,
  ]);
  return out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function redis(...commandArgs) {
  return run("docker", ["exec", REDIS_CONTAINER, "redis-cli", "--raw", ...commandArgs]);
}

/** Prisma's D1 date format: ISO with milliseconds and an explicit +00:00. */
function d1Date(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  // Postgres timestamp(3) has no zone and holds UTC; a date column has no time.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T00:00:00Z`
    : /[zZ]|[+-]\d{2}:?\d{2}$/.test(text)
      ? text
      : `${text}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error(`Unreadable date in copy: ${text.slice(0, 40)}`);
  return date.toISOString().replace("Z", "+00:00");
}

function convert(value, type) {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "DATETIME":
      return d1Date(value);
    case "BOOLEAN":
      return value ? 1 : 0;
    case "JSONB":
      return JSON.stringify(value);
    case "INTEGER":
    case "REAL":
      return Number(value);
    default:
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}

function sqlLiteral(value) {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in copy");
    return String(value);
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function insertStatement(table, columns, values) {
  const names = columns.map((c) => `"${c}"`).join(", ");
  return `INSERT INTO "${table}" (${names}) VALUES (${values.map(sqlLiteral).join(", ")});`;
}

function readPollState(automationIds) {
  const rows = new Map();
  const keys = redis("--scan", "--pattern", "yt:*")
    .split("\n")
    .map((key) => key.trim())
    .filter((key) => /^yt:(cursor|lastpoll|lastvisit):/.test(key));
  for (const key of keys) {
    const [, kind, automationId] = key.split(":");
    if (!automationIds.has(automationId)) continue;
    const raw = redis("GET", key).trim();
    if (!raw) continue;
    const when = kind === "cursor" ? new Date(raw) : new Date(Number(raw));
    if (Number.isNaN(when.getTime())) continue;
    const row = rows.get(automationId) ?? { automationId };
    if (kind === "cursor") row.cursorAt = when;
    if (kind === "lastpoll") row.lastPollAt = when;
    if (kind === "lastvisit") row.lastVisitAt = when;
    rows.set(automationId, row);
  }
  return [...rows.values()];
}

function d1Counts(tables) {
  const select = tables
    .map((table) => `(SELECT count(*) FROM "${table}") AS "${table}"`)
    .join(", ");
  const out = run("npx", [
    "wrangler",
    "d1",
    "execute",
    D1_DATABASE,
    "--remote",
    "--json",
    "--command",
    `SELECT ${select}`,
  ]);
  return JSON.parse(out)[0].results[0];
}

function main() {
  const schema = readD1Schema();
  const statements = ["PRAGMA defer_foreign_keys = on;"];
  for (const table of [POLL_STATE_TABLE, ...TABLES].reverse()) {
    statements.push(`DELETE FROM "${table}";`);
  }

  const expected = {};
  let rowsWritten = 0;
  const automationIds = new Set();

  for (const table of TABLES) {
    const d1 = schema.get(table);
    if (!d1) throw new Error(`Table ${table} is missing from migrations/0001_init.sql`);
    const rows = psqlJsonRows(table);
    expected[table] = rows.length;
    rowsWritten += rows.length * (1 + d1.indexes);
    for (const row of rows) {
      const unknown = Object.keys(row).filter((column) => !d1.columns.has(column));
      if (unknown.length > 0) {
        throw new Error(`${table} has columns D1 does not: ${unknown.join(", ")}`);
      }
      const columns = Object.keys(row);
      statements.push(
        insertStatement(
          table,
          columns,
          columns.map((column) => convert(row[column], d1.columns.get(column)))
        )
      );
      if (table === "Automation") automationIds.add(row.id);
    }
    console.log(`${table}: ${rows.length} rows`);
  }

  const pollState = readPollState(automationIds);
  const now = d1Date(new Date().toISOString());
  for (const row of pollState) {
    statements.push(
      insertStatement(
        POLL_STATE_TABLE,
        ["automationId", "cursorAt", "lastPollAt", "lastVisitAt", "updatedAt"],
        [
          row.automationId,
          row.cursorAt ? d1Date(row.cursorAt.toISOString()) : null,
          row.lastPollAt ? d1Date(row.lastPollAt.toISOString()) : null,
          row.lastVisitAt ? d1Date(row.lastVisitAt.toISOString()) : null,
          now,
        ]
      )
    );
  }
  expected[POLL_STATE_TABLE] = pollState.length;
  rowsWritten += pollState.length;
  console.log(`${POLL_STATE_TABLE}: ${pollState.length} rows (from Redis)`);
  // Emptying D1 first also counts: each deleted row and its index entries.
  const present = d1Counts([POLL_STATE_TABLE, ...TABLES]);
  for (const [table, count] of Object.entries(present)) {
    const indexes = schema.get(table)?.indexes ?? 0;
    rowsWritten += Number(count) * (1 + indexes);
  }
  console.log(`Estimated D1 rows written, deletes included: ${rowsWritten}`);

  if (!EXECUTE) {
    console.log("Dry run. Pass --execute to replace the data in D1.");
    return;
  }
  if (rowsWritten > ROWS_WRITTEN_BUDGET && !FORCE) {
    throw new Error(
      `About ${rowsWritten} rows written is over the ${ROWS_WRITTEN_BUDGET} safety line for D1's free daily 100,000. Re-run with --force to go ahead.`
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "openreply-d1-copy-"));
  const file = join(dir, "copy.sql");
  const removeFile = () => rmSync(dir, { recursive: true, force: true });
  // The file holds tokens and emails: remove it on Ctrl-C too, which skips
  // the finally block below.
  const onSignal = () => {
    removeFile();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    writeFileSync(file, statements.join("\n") + "\n", { mode: 0o600 });
    try {
      // wrangler's output is not shown: an error message can quote the SQL.
      run(
        "npx",
        ["wrangler", "d1", "execute", D1_DATABASE, "--remote", "--yes", "--file", file],
        { stdio: ["ignore", "ignore", "ignore"] }
      );
    } catch (error) {
      throw new Error(
        `wrangler d1 execute failed (exit ${error.status ?? "unknown"}). D1 may be partly written: run the copy again before switching over.`
      );
    }
  } finally {
    removeFile();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  const actual = d1Counts(Object.keys(expected));
  let mismatches = 0;
  for (const [table, count] of Object.entries(expected)) {
    const got = Number(actual[table]);
    const ok = got === count;
    if (!ok) mismatches += 1;
    console.log(`${ok ? "ok      " : "MISMATCH"} ${table}: postgres ${count}, d1 ${got}`);
  }
  if (mismatches > 0) {
    throw new Error(`${mismatches} tables differ; do not switch over`);
  }
  console.log("Copy complete and row counts match.");
}

main();
