/**
 * The follow gate's words when a campaign does not set its own.
 *
 * The first prompt can reach someone who already follows, because Instagram
 * does not always say whether a commenter follows before they have messaged
 * us. So it asks for the follow without claiming they have not. The recheck
 * only goes out after a tap, when Instagram has said they still do not follow.
 */

export const DEFAULT_FOLLOW_PROMPT =
  "Quick one before I send it: follow me here, then tap the button below and it comes straight to you. I really appreciate the follow.";

export const DEFAULT_FOLLOW_BUTTON = "I'm following";

export const FOLLOW_RECHECK_MESSAGE =
  "It looks like you haven't followed me yet. Follow me here, then tap the button again and I'll send it straight over. I really appreciate it.";
