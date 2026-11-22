/**
 * Narrowing for Instagram campaigns.
 *
 * Automation rows hold both platforms. An Instagram row always has an account
 * and a DM, and a database CHECK constraint guarantees it, but the generated
 * types make those columns nullable because YouTube rows leave them empty.
 * Code that only handles Instagram narrows each row once with this helper.
 */

type InstagramFields<Account> = {
  instagramAccountId: string | null;
  instagramAccount: Account | null;
  dmMessage: string | null;
};

export type InstagramCampaign<T extends InstagramFields<unknown>> = T & {
  instagramAccountId: string;
  instagramAccount: NonNullable<T["instagramAccount"]>;
  dmMessage: string;
};

/** Returns the row typed as an Instagram campaign, or null for any other row. */
export function asInstagramCampaign<T extends InstagramFields<unknown>>(
  automation: T
): InstagramCampaign<T> | null {
  if (
    automation.instagramAccountId === null ||
    automation.instagramAccount === null ||
    automation.dmMessage === null
  ) {
    return null;
  }
  return automation as InstagramCampaign<T>;
}
