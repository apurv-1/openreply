/**
 * Public reply rotation.
 *
 * For each comment, the campaign posts the reply text it has used least, with
 * ties broken at random. So no reply repeats until every other reply has been
 * used as often.
 *
 * Usage is counted from the text recorded on each comment's log row, so editing
 * the list later is safe: removed texts are ignored and new ones start at 0.
 */

import { prisma } from "@/lib/db/client";
import { lockForTransaction } from "@/lib/db/advisory-lock";

/** Picks the least-used reply. Pure, so tests can inject `random`. */
export function chooseLeastUsed(
  replies: string[],
  usage: ReadonlyMap<string, number>,
  random: () => number = Math.random
): string {
  const unique = [...new Set(replies)];
  if (unique.length === 0) {
    throw new Error("chooseLeastUsed needs at least one reply");
  }

  let fewest = Infinity;
  let candidates: string[] = [];
  for (const reply of unique) {
    const count = usage.get(reply) ?? 0;
    if (count < fewest) {
      fewest = count;
      candidates = [reply];
    } else if (count === fewest) {
      candidates.push(reply);
    }
  }

  const index = Math.min(
    Math.floor(random() * candidates.length),
    candidates.length - 1
  );
  return candidates[index];
}

/**
 * Chooses the public reply text for one Instagram comment and records it on
 * the comment's DmLog row before anything is sent. The row must already exist.
 *
 * A per-campaign advisory lock makes count, choose and record one step. The
 * worker runs several jobs at once, so without it two comments could read the
 * same counts and post the same text. A reserved text counts as used even if
 * the send later fails, because the retry posts that same text.
 */
export async function reserveInstagramPublicReply(args: {
  automationId: string;
  commentId: string;
  replies: string[];
}): Promise<string> {
  const { automationId, commentId, replies } = args;

  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, `reply:${automationId}`);

    const where = { automationId_commentId: { automationId, commentId } };
    const row = await tx.dmLog.findUnique({
      where,
      select: { publicReplyText: true },
    });
    // A retry whose earlier run already reserved a text posts that text again.
    if (row?.publicReplyText) return row.publicReplyText;

    const counts = await tx.dmLog.groupBy({
      by: ["publicReplyText"],
      where: { automationId, publicReplyText: { not: null } },
      _count: { _all: true },
    });
    const usage = new Map<string, number>();
    for (const entry of counts) {
      if (entry.publicReplyText !== null) {
        usage.set(entry.publicReplyText, entry._count._all);
      }
    }

    const chosen = chooseLeastUsed(replies, usage);
    await tx.dmLog.update({ where, data: { publicReplyText: chosen } });
    return chosen;
  });
}

/**
 * Chooses the reply text for one YouTube comment, or takes the one the reply
 * writer wrote, and records it on the comment's YouTubeReplyLog row, with
 * status PENDING, before anything is sent.
 *
 * A row that already exists (a retry after a failure or a lost write) keeps
 * its text and goes back to PENDING. Usage counts PENDING and SENT rows, so a
 * reply that failed for good stops counting.
 */
export async function reserveYouTubeReply(args: {
  automationId: string;
  comment: {
    commentId: string;
    authorChannelId: string | null;
    authorName: string | null;
    text: string;
  };
  matchedKeyword: string | null;
  /** The reply written for this comment. Without it, rotation picks one. */
  text?: string;
  replies: string[];
}): Promise<{ logId: string; replyText: string }> {
  const { automationId, comment, matchedKeyword, replies, text } = args;

  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, `reply:${automationId}`);

    const where = {
      automationId_commentId: { automationId, commentId: comment.commentId },
    };
    const existing = await tx.youTubeReplyLog.findUnique({
      where,
      select: { id: true, replyText: true, status: true },
    });
    if (existing) {
      if (existing.status !== "PENDING") {
        await tx.youTubeReplyLog.update({
          where: { id: existing.id },
          data: { status: "PENDING" },
        });
      }
      return { logId: existing.id, replyText: existing.replyText };
    }

    let replyText = text;
    if (replyText === undefined) {
      const counts = await tx.youTubeReplyLog.groupBy({
        by: ["replyText"],
        where: { automationId, status: { in: ["PENDING", "SENT"] } },
        _count: { _all: true },
      });
      const usage = new Map<string, number>();
      for (const entry of counts) usage.set(entry.replyText, entry._count._all);
      replyText = chooseLeastUsed(replies, usage);
    }
    const created = await tx.youTubeReplyLog.create({
      data: {
        automationId,
        commentId: comment.commentId,
        authorChannelId: comment.authorChannelId,
        authorName: comment.authorName,
        commentText: comment.text,
        matchedKeyword,
        replyText,
        status: "PENDING",
      },
      select: { id: true },
    });
    return { logId: created.id, replyText };
  });
}
