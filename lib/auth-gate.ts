import { prisma } from "@/lib/db/client";

/**
 * Sign-up is closed: only an account that already exists can sign in.
 *
 * openreply runs for one owner. The magic-link provider would otherwise create
 * an account, and a workspace, for any email typed on /login. Returning false
 * here stops that before the link is sent and again when a link is used, so no
 * new user row is ever written.
 */
export async function canSignIn(email: string | null | undefined): Promise<boolean> {
  const address = email?.trim();
  if (!address) return false;
  // SQLite compares text case-sensitively, and Prisma's "insensitive" mode is
  // Postgres-only, so the comparison is written with NOCASE here.
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "User" WHERE "email" = ${address} COLLATE NOCASE LIMIT 1
  `;
  return rows.length > 0;
}
