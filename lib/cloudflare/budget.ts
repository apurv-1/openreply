/**
 * The subrequest budget of the current invocation.
 *
 * On the Workers free plan one invocation may make 50 subrequests, and every
 * D1 query, Durable Object call, queue send and fetch counts. Going over
 * throws in the middle of whatever was running. cloudflare/worker.ts counts
 * them per invocation, and long jobs read the count here so they can stop at a
 * safe point and continue in a fresh queue message.
 */

export interface SubrequestBudget {
  readonly limit: number;
  readonly used: number;
  remaining(): number;
}

const BUDGET_ACCESSOR = Symbol.for("openreply.subrequest-budget");

/** The running invocation's budget, or null outside the Worker (tests, build). */
export function currentBudget(): SubrequestBudget | null {
  const accessor = (globalThis as Record<symbol, unknown>)[BUDGET_ACCESSOR];
  return typeof accessor === "function"
    ? ((accessor as () => SubrequestBudget | undefined)() ?? null)
    : null;
}

/** True when at least `needed` subrequests are left, or when nothing counts. */
export function hasBudgetFor(needed: number): boolean {
  const budget = currentBudget();
  return budget === null || budget.remaining() >= needed;
}

/**
 * Thrown by a job that stopped early to stay inside the budget. The job runner
 * sends the same job again at once, without counting it as a failed attempt.
 * `cursor` is handed to the continuation so it resumes after the last item
 * done; a job that throws this must have finished at least one item since it
 * started or since its cursor, so every continuation makes progress.
 */
export class ContinueLater extends Error {
  constructor(
    reason: string,
    readonly cursor?: string
  ) {
    super(`Continuing in a new invocation: ${reason}`);
    this.name = "ContinueLater";
  }
}
