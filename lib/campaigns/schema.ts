/**
 * Input schemas for campaigns.
 *
 * createAutomationSchema and updateAutomationSchema validate the dashboard's
 * session API (app/api/automations). v1CampaignSchema validates the internal
 * machine API (app/api/v1/campaigns) that the reel publisher calls once per
 * posted reel.
 */

import { z } from "zod";
import { MAX_PUBLIC_REPLIES } from "./limits";

export const createAutomationSchema = z
  .object({
    name: z.string().min(1).max(100),
    goal: z.string().min(1).max(120).optional().nullable(),
    instagramAccountId: z.string().min(1).optional().nullable(),
    postId: z.string().min(1).optional().nullable(),
    postUrl: z.string().url().startsWith("https://").optional().nullable(),
    pendingNextReel: z.boolean().optional().default(false),
    matchAnyPost: z.boolean().optional().default(false),
    keywords: z.array(z.string().min(1).max(50)).max(10).optional().default([]),
    matchAnyWord: z.boolean().optional().default(false),
    dmMessage: z.string().min(1).max(1000),
    openingDmEnabled: z.boolean().optional().default(false),
    openingDmMessage: z.string().max(1000).optional().nullable(),
    openingDmButtonLabel: z.string().max(64).optional().nullable(),
    linkButtonLabel: z.string().max(20).optional().nullable(),
    requireFollow: z.boolean().optional().default(false),
    followPromptMessage: z.string().max(1000).optional().nullable(),
    followPromptButtonLabel: z.string().max(20).optional().nullable(),
    followUpEnabled: z.boolean().optional().default(false),
    followUpMessage: z.string().max(1000).optional().nullable(),
    publicReplyEnabled: z.boolean().optional().default(false),
    publicReplyMessage: z.string().max(1000).optional().nullable(),
    publicReplyMessages: z
      .array(z.string().max(1000))
      .max(MAX_PUBLIC_REPLIES)
      .optional()
      .default([]),
    // With it, the reply writer writes each public reply; see lib/replies/writer.ts.
    replyContext: z.string().trim().min(1).max(6000).optional().nullable(),
    // Empty string means "no tracked link"; a URL sets one.
    trackedDestinationUrl: z
      .union([z.string().url(), z.literal("")])
      .optional()
      .nullable(),
    // Optional second tracked link, rendered as a second DM button.
    secondaryDestinationUrl: z
      .union([z.string().url(), z.literal("")])
      .optional()
      .nullable(),
    secondaryButtonLabel: z.string().max(20).optional().nullable(),
    isActive: z.boolean().optional().default(true),
    wholeWordMatch: z.boolean().optional().default(true),
  })
  // A campaign must target a specific post, any post, or the next reel.
  .refine(
    (d) => d.matchAnyPost || d.pendingNextReel || Boolean(d.postId),
    { message: "Choose which post(s) trigger the campaign", path: ["postId"] }
  )
  // And it must match either specific words or any word.
  .refine((d) => d.matchAnyWord || d.keywords.length >= 1, {
    message: "Add at least one keyword, or match any word",
    path: ["keywords"],
  })
  // An opening DM needs both a message and a button label.
  .refine(
    (d) =>
      !d.openingDmEnabled ||
      (Boolean(d.openingDmMessage?.trim()) &&
        Boolean(d.openingDmButtonLabel?.trim())),
    { message: "Opening DM needs a message and a button label", path: ["openingDmMessage"] }
  );

export const updateAutomationSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  goal: z.string().min(1).max(120).optional().nullable(),
  postId: z.string().min(1).optional().nullable(),
  postUrl: z.string().url().startsWith("https://").optional().nullable(),
  pendingNextReel: z.boolean().optional(),
  matchAnyPost: z.boolean().optional(),
  keywords: z.array(z.string().min(1).max(50)).max(10).optional(),
  matchAnyWord: z.boolean().optional(),
  dmMessage: z.string().min(1).max(1000).optional(),
  openingDmEnabled: z.boolean().optional(),
  openingDmMessage: z.string().max(1000).optional().nullable(),
  openingDmButtonLabel: z.string().max(64).optional().nullable(),
  linkButtonLabel: z.string().max(20).optional().nullable(),
  requireFollow: z.boolean().optional(),
  followPromptMessage: z.string().max(1000).optional().nullable(),
  followPromptButtonLabel: z.string().max(20).optional().nullable(),
  followUpEnabled: z.boolean().optional(),
  followUpMessage: z.string().max(1000).optional().nullable(),
  publicReplyEnabled: z.boolean().optional(),
  publicReplyMessage: z.string().max(1000).optional().nullable(),
  publicReplyMessages: z
    .array(z.string().max(1000))
    .max(MAX_PUBLIC_REPLIES)
    .optional(),
  replyContext: z.string().trim().min(1).max(6000).optional().nullable(),
  isActive: z.boolean().optional(),
  wholeWordMatch: z.boolean().optional(),
  reportShareEnabled: z.boolean().optional(),
  // Empty string clears the tracked link; a URL updates/creates it; undefined
  // leaves it unchanged.
  trackedDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  // Same semantics for the optional second tracked link / DM button.
  secondaryDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  secondaryButtonLabel: z.string().max(20).optional().nullable(),
});

/** Ids from Instagram and YouTube: digits, letters, "_" and "-". */
const externalId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id");

const publicReplies = z
  .array(z.string().trim().min(1).max(300))
  .min(1)
  .max(MAX_PUBLIC_REPLIES)
  // Rotation counts usage by text, so the same text twice would skew it.
  // Keep the first occurrence of each text, in the order given.
  .transform((list) => [...new Set(list)]);

const v1Base = {
  externalAccountId: externalId,
  postId: externalId,
  // Rendered as a link on the dashboard, so only https is accepted.
  postUrl: z.string().url().startsWith("https://").optional(),
  name: z.string().trim().min(1).max(100),
  keywords: z.array(z.string().trim().min(1).max(50)).max(10),
  matchAnyWord: z.boolean(),
  // Canned replies, used in rotation only when there is no replyContext.
  publicReplies: publicReplies.optional(),
  // What the post says. With it, the reply writer (lib/replies/writer.ts)
  // writes every public reply for the comment it answers.
  replyContext: z.string().trim().min(1).max(6000).optional(),
};

/**
 * One campaign on one post. The publisher sends this after the post is live.
 *
 * Both branches are strict, so a field that belongs to the other platform
 * (dmMessage on YouTube, say) is an error instead of being dropped silently.
 */
export const v1CampaignSchema = z
  .discriminatedUnion("platform", [
    z
      .object({
        platform: z.literal("instagram"),
        ...v1Base,
        dmMessage: z.string().trim().min(1).max(1000),
        linkUrl: z.string().url().startsWith("https://").optional(),
        // Meta rejects button titles longer than 20 characters.
        linkLabel: z.string().trim().min(1).max(20).optional(),
        openingDm: z
          .object({
            message: z.string().trim().min(1).max(1000),
            button: z.string().trim().min(1).max(20),
          })
          .strict()
          .optional(),
        requireFollow: z.boolean().optional().default(false),
        // What a non-follower gets before the link, with its button.
        followPrompt: z
          .object({
            message: z.string().trim().min(1).max(1000),
            button: z.string().trim().min(1).max(20),
          })
          .strict()
          .optional(),
      })
      .strict(),
    z
      .object({
        platform: z.literal("youtube"),
        ...v1Base,
      })
      .strict(),
  ])
  .refine((d) => d.matchAnyWord || d.keywords.length > 0, {
    message: "Add at least one keyword, or set matchAnyWord",
    path: ["keywords"],
  })
  .refine((d) => Boolean(d.replyContext) || (d.publicReplies?.length ?? 0) > 0, {
    message: "Send replyContext, or publicReplies to rotate through",
    path: ["replyContext"],
  })
  // The link button strips {link} from the text, and the plain-text fallback
  // puts the link where {link} is. Without {link}, the fallback loses the link.
  .refine(
    (d) =>
      d.platform !== "instagram" ||
      /\{link\}/i.test(d.dmMessage) === Boolean(d.linkUrl),
    {
      message: "dmMessage must contain {link} exactly when linkUrl is set",
      path: ["dmMessage"],
    }
  )
  // Without its own prompt the gate uses the generic one in
  // lib/campaigns/follow-gate.ts; a prompt without the gate would never be sent.
  .refine(
    (d) => d.platform !== "instagram" || !d.followPrompt || d.requireFollow,
    {
      message: "followPrompt only applies with requireFollow: true",
      path: ["followPrompt"],
    }
  )
  // Without a label the worker falls back to the tracked link's label, which
  // is longer than Meta's 20-character button limit.
  .refine(
    (d) => d.platform !== "instagram" || !d.linkUrl || Boolean(d.linkLabel),
    { message: "linkLabel is required with linkUrl", path: ["linkLabel"] }
  );

export type V1CampaignInput = z.output<typeof v1CampaignSchema>;
export type V1InstagramCampaignInput = Extract<
  V1CampaignInput,
  { platform: "instagram" }
>;
export type V1YouTubeCampaignInput = Extract<
  V1CampaignInput,
  { platform: "youtube" }
>;

/** Turns zod issues into `[{path: "keywords", message}]` for API responses. */
export function formatIssues(
  error: z.ZodError
): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
