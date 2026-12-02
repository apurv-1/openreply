"use client";

/**
 * Campaign Detail
 *
 * Clicking a campaign opens this read-only view: a summary of the automation
 * on the left, and Insights / Preview tabs on the right. Edit and Stop/Resume
 * live in the top bar. A YouTube campaign has no DM and is created by the
 * publisher, so it gets its own read-only panel with only the pause toggle.
 */

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import CampaignPreview, { type PreviewTab } from "@/components/campaign-preview";
import { DEFAULT_FOLLOW_BUTTON, DEFAULT_FOLLOW_PROMPT } from "@/lib/campaigns/follow-gate";

interface Campaign {
  id: string;
  platform: "INSTAGRAM" | "YOUTUBE";
  name: string;
  postId: string | null;
  postUrl: string | null;
  pendingNextReel: boolean;
  matchAnyPost: boolean;
  keywords: string[];
  matchAnyWord: boolean;
  dmMessage: string | null;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  linkButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  publicReplyEnabled: boolean;
  publicReplyMessage: string | null;
  publicReplyMessages: string[];
  replyContext: string | null;
  isActive: boolean;
  instagramAccountId: string | null;
  instagramAccount: { username: string } | null;
  youtubeChannel: { title: string; channelId: string } | null;
  lastReplyError: string | null;
  trackedLinks?: { destinationUrl: string; label?: string | null }[];
  analytics: {
    sent: number;
    skipped: number;
    failed: number;
    clicks: number;
    ctr: number;
  };
}

type Tab = "insights" | "preview";

export default function CampaignDetailPage() {
  const router = useRouter();
  const { id } = useParams<{ id: string }>();

  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [postThumb, setPostThumb] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("insights");
  const [previewTab, setPreviewTab] = useState<PreviewTab>("dm");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return setNotFound(true);
        const found = (payload.data as Campaign[]).find((c) => c.id === id);
        if (!found) return setNotFound(true);
        setCampaign(found);
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    // YouTube campaigns have no Instagram profile or posts to fetch.
    if (!campaign || campaign.platform !== "INSTAGRAM") return;
    const acct = campaign.instagramAccountId;
    fetch(`/api/instagram/profile?instagramAccountId=${acct}`)
      .then((r) => r.json())
      .then((d) =>
        setAvatarUrl(d.success ? d.data.profilePictureUrl ?? null : null)
      )
      .catch(() => setAvatarUrl(null));

    if (campaign.postId) {
      fetch(`/api/instagram/posts?instagramAccountId=${acct}&limit=50`)
        .then((r) => r.json())
        .then((payload) => {
          if (!payload.success) return;
          const hit = (
            payload.data as {
              id: string;
              thumbnail_url?: string;
              media_url?: string;
            }[]
          ).find((p) => p.id === campaign.postId);
          setPostThumb(hit?.thumbnail_url ?? hit?.media_url ?? null);
        })
        .catch(() => setPostThumb(null));
    }
  }, [campaign]);

  async function toggleActive() {
    if (!campaign) return;
    setBusy(true);
    try {
      await fetch(`/api/automations?id=${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !campaign.isActive }),
      });
      setCampaign({ ...campaign, isActive: !campaign.isActive });
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <div className="panel h-64 rounded" />;
  }
  if (notFound || !campaign) {
    return (
      <div className="panel rounded p-8 text-center">
        <p className="text-sm text-muted">Campaign not found.</p>
        <button
          onClick={() => router.push("/campaigns")}
          className="mt-4 rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
        >
          Back to campaigns
        </button>
      </div>
    );
  }

  if (campaign.platform === "YOUTUBE") {
    return (
      <YouTubeCampaignDetail
        campaign={campaign}
        busy={busy}
        onToggle={toggleActive}
      />
    );
  }

  const publicReplies =
    campaign.publicReplyMessages && campaign.publicReplyMessages.length > 0
      ? campaign.publicReplyMessages
      : campaign.publicReplyMessage
        ? [campaign.publicReplyMessage]
        : [];
  const hasLink = Boolean(campaign.trackedLinks?.[0]?.destinationUrl);
  const hasSecondLink = Boolean(campaign.trackedLinks?.[1]?.destinationUrl);

  const trigger = campaign.matchAnyPost
    ? "Any post or reel"
    : campaign.pendingNextReel
      ? "Your next reel"
      : "A specific post or reel";
  const matchText = campaign.matchAnyWord
    ? "Any comment"
    : campaign.keywords.join(", ") || "No keywords";

  const metrics = [
    { label: "Sends", value: campaign.analytics.sent },
    { label: "Clicks", value: campaign.analytics.clicks },
    { label: "CTR", value: `${campaign.analytics.ctr}%` },
    { label: "Failed", value: campaign.analytics.failed },
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,340px)_1fr]">
      {/* Left: config summary */}
      <div className="space-y-6">
        <div className="flex items-center gap-2">
          <Link
            href="/campaigns"
            className="text-sm text-muted hover:text-foreground"
          >
            &larr; Campaigns
          </Link>
        </div>
        <div className="flex items-center gap-2">
          <h1 className="truncate text-lg font-semibold">{campaign.name}</h1>
          <span
            className={`shrink-0 rounded px-2 py-0.5 text-xs font-semibold ${
              campaign.isActive
                ? "bg-success/10 text-success"
                : "bg-zinc-500/10 text-zinc-400"
            }`}
          >
            {campaign.isActive ? "LIVE" : "Paused"}
          </span>
        </div>

        <Summary title="When someone comments on">
          <div className="flex items-center gap-3">
            {postThumb ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={postThumb}
                alt="Post"
                className="h-14 w-14 rounded object-cover"
              />
            ) : (
              <div className="grid h-14 w-14 place-items-center rounded bg-surface-hover text-[10px] text-muted">
                {campaign.matchAnyPost || campaign.pendingNextReel ? "Any" : "Post"}
              </div>
            )}
            <span className="text-sm text-foreground">{trigger}</span>
          </div>
        </Summary>

        <Summary title="And this comment has">
          <FieldBox>{matchText}</FieldBox>
          {publicReplies.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted">Public reply under the post</p>
              {publicReplies.map((m, i) => (
                <FieldBox key={i}>{m}</FieldBox>
              ))}
            </div>
          )}
        </Summary>

        {campaign.replyContext && (
          <Summary title="Other comments get a reply written for them">
            <p className="text-xs text-muted">
              A comment without the trigger word gets no DM. The model reads
              what the video says and the comment, then writes a short public
              reply or leaves the comment alone.
            </p>
            <FieldBox>
              <span className="whitespace-pre-wrap">{campaign.replyContext}</span>
            </FieldBox>
          </Summary>
        )}

        {campaign.openingDmEnabled && (
          <Summary title="They will get an opening DM">
            <FieldBox>{campaign.openingDmMessage || "Opening message"}</FieldBox>
            <FieldBox>{campaign.openingDmButtonLabel || "Button"}</FieldBox>
          </Summary>
        )}

        {campaign.requireFollow && (
          <Summary title="They must follow first">
            <FieldBox>
              {campaign.followPromptMessage ||
                DEFAULT_FOLLOW_PROMPT}
            </FieldBox>
            <FieldBox>
              {campaign.followPromptButtonLabel || DEFAULT_FOLLOW_BUTTON}
            </FieldBox>
          </Summary>
        )}

        <Summary title="And then, they will get a DM">
          <FieldBox>{campaign.dmMessage ?? ""}</FieldBox>
          {hasLink && (
            <FieldBox>{campaign.linkButtonLabel || "Open link"}</FieldBox>
          )}
          {hasSecondLink && (
            <FieldBox>
              {campaign.trackedLinks?.[1]?.label || "Open link"}
            </FieldBox>
          )}
        </Summary>
      </div>

      {/* Right: top bar + tabs */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-3 border-b border-border pb-3">
          <div className="flex gap-4">
            <TabButton active={tab === "insights"} onClick={() => setTab("insights")}>
              Insights
            </TabButton>
            <TabButton active={tab === "preview"} onClick={() => setTab("preview")}>
              Preview
            </TabButton>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href={`/campaigns/${campaign.id}/edit`}
              className="rounded border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
            >
              Edit
            </Link>
            <button
              onClick={toggleActive}
              disabled={busy}
              className={`rounded border px-3 py-1.5 text-sm disabled:opacity-50 ${
                campaign.isActive
                  ? "border-error/30 text-error hover:bg-error/10"
                  : "border-success/30 text-success hover:bg-success/10"
              }`}
            >
              {campaign.isActive ? "Stop" : "Resume"}
            </button>
          </div>
        </div>

        {tab === "insights" && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {metrics.map((m) => (
              <div key={m.label} className="panel rounded p-4">
                <p className="text-sm text-muted">{m.label}</p>
                <p className="mt-1 text-2xl font-semibold text-foreground">
                  {m.value}
                </p>
              </div>
            ))}
          </div>
        )}

        {tab === "preview" && (
          <div className="flex justify-center sm:justify-start">
          <CampaignPreview
            tab={previewTab}
            onTabChange={setPreviewTab}
            username={campaign.instagramAccount?.username ?? ""}
            avatarUrl={avatarUrl}
            postThumb={postThumb}
            caption=""
            sampleComment={campaign.matchAnyWord ? "nice!" : campaign.keywords[0] ?? "LINK"}
            publicReplyEnabled={campaign.publicReplyEnabled}
            publicReplyMessage={publicReplies[0] ?? ""}
            openingDmEnabled={campaign.openingDmEnabled}
            openingDmMessage={campaign.openingDmMessage ?? ""}
            openingDmButtonLabel={campaign.openingDmButtonLabel ?? ""}
            revealMessage={campaign.dmMessage ?? ""}
            hasLink={hasLink}
            linkButtonLabel={campaign.linkButtonLabel ?? "Open link"}
            hasSecondLink={hasSecondLink}
            secondLinkButtonLabel={
              campaign.trackedLinks?.[1]?.label ?? "Open link"
            }
            requireFollow={campaign.requireFollow}
            followPromptMessage={campaign.followPromptMessage ?? ""}
            followPromptButtonLabel={
              campaign.followPromptButtonLabel ?? DEFAULT_FOLLOW_BUTTON
            }
            followUpEnabled={campaign.followUpEnabled ?? false}
            followUpMessage={campaign.followUpMessage ?? ""}
          />
          </div>
        )}
      </div>
    </div>
  );
}

function YouTubeCampaignDetail({
  campaign,
  busy,
  onToggle,
}: {
  campaign: Campaign;
  busy: boolean;
  onToggle: () => void;
}) {
  const videoUrl =
    campaign.postUrl ??
    (campaign.postId ? `https://www.youtube.com/watch?v=${campaign.postId}` : null);

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <Link href="/campaigns" className="text-sm text-muted hover:text-foreground">
        &larr; Campaigns
      </Link>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-lg font-semibold">{campaign.name}</h1>
          <span
            className={`shrink-0 rounded px-2 py-0.5 text-xs font-semibold ${
              campaign.isActive
                ? "bg-success/10 text-success"
                : "bg-zinc-500/10 text-zinc-400"
            }`}
          >
            {campaign.isActive ? "LIVE" : "Paused"}
          </span>
        </div>
        <button
          onClick={onToggle}
          disabled={busy}
          className={`rounded border px-3 py-1.5 text-sm disabled:opacity-50 ${
            campaign.isActive
              ? "border-error/30 text-error hover:bg-error/10"
              : "border-success/30 text-success hover:bg-success/10"
          }`}
        >
          {campaign.isActive ? "Stop" : "Resume"}
        </button>
      </div>

      <Summary title="When someone comments on">
        <div className="flex items-center gap-3">
          {campaign.postId && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`https://i.ytimg.com/vi/${campaign.postId}/mqdefault.jpg`}
              alt="Video"
              className="h-14 w-24 rounded object-cover"
            />
          )}
          <div className="min-w-0 text-sm">
            <p className="text-foreground">
              YouTube · {campaign.youtubeChannel?.title ?? "Channel"}
            </p>
            {videoUrl && (
              <a
                href={videoUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-accent hover:underline"
              >
                Open video
              </a>
            )}
          </div>
        </div>
      </Summary>

      <Summary title="And this comment has">
        <FieldBox>
          {campaign.matchAnyWord
            ? "Any comment"
            : campaign.keywords.join(", ") || "No keywords"}
        </FieldBox>
      </Summary>

      {campaign.replyContext ? (
        <Summary title="They get a reply written for their comment">
          <p className="text-xs text-muted">
            The model reads what the video says and the comment, then writes a
            short reply or leaves the comment alone.
          </p>
          <FieldBox>
            <span className="whitespace-pre-wrap">{campaign.replyContext}</span>
          </FieldBox>
        </Summary>
      ) : (
        <Summary
          title={`They get one of these public replies (${campaign.publicReplyMessages.length})`}
        >
          <p className="text-xs text-muted">
            Each comment gets the reply used least so far, so no reply repeats
            until every other one has been used as often.
          </p>
          <ol className="space-y-1.5">
            {campaign.publicReplyMessages.map((m, i) => (
              <li key={i}>
                <FieldBox>{m}</FieldBox>
              </li>
            ))}
          </ol>
        </Summary>
      )}

      <div className="grid grid-cols-2 gap-4">
        <div className="panel rounded p-4">
          <p className="text-sm text-muted">Replied</p>
          <p className="mt-1 text-2xl font-semibold text-foreground">
            {campaign.analytics.sent}
          </p>
        </div>
        <div className="panel rounded p-4">
          <p className="text-sm text-muted">Failed</p>
          <p className="mt-1 text-2xl font-semibold text-foreground">
            {campaign.analytics.failed}
          </p>
        </div>
      </div>

      {campaign.lastReplyError && (
        <div className="rounded border border-error/20 bg-error/10 p-4 text-sm text-error">
          <p className="font-semibold">Last failed reply</p>
          <p className="mt-1 break-words font-mono text-xs opacity-90">
            {campaign.lastReplyError}
          </p>
        </div>
      )}
    </div>
  );
}

function Summary({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </div>
  );
}

function FieldBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded border border-border bg-surface px-3 py-2 text-sm text-foreground">
      {children}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`border-b-2 pb-2 text-sm font-medium ${
        active
          ? "border-accent text-foreground"
          : "border-transparent text-muted hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
