"use client";

import { useSearchParams } from "next/navigation";
import { Notice, type Tone } from "@/components/instagram-connect-notice";

const MESSAGES: Record<string, { tone: Tone; title: string; detail: string }> = {
  connected: {
    tone: "success",
    title: "YouTube channel connected",
    detail:
      "Reply campaigns created for this channel's videos will start replying to comments within a few minutes.",
  },
  denied: {
    tone: "warning",
    title: "YouTube connection cancelled",
    detail:
      "You declined the permission prompt on Google. Start again and allow access to manage your YouTube comments.",
  },
  invalid: {
    tone: "error",
    title: "YouTube connection expired",
    detail:
      "The sign-in link was missing, already used, or older than 10 minutes. Click Connect YouTube to start a fresh attempt.",
  },
  forbidden: {
    tone: "error",
    title: "Not permitted",
    detail: "Only workspace owners and admins can connect a YouTube channel.",
  },
  already_connected: {
    tone: "warning",
    title: "Channel already connected",
    detail:
      "That YouTube channel is connected to another workspace. Disconnect it there first, or connect a different channel.",
  },
};

/** Shows the ?youtube= result that the YouTube OAuth routes redirect back with. */
export function YouTubeConnectNotice() {
  const searchParams = useSearchParams();
  const status = searchParams.get("youtube");

  if (!status) return null;

  if (status === "misconfigured") {
    const missing = (searchParams.get("missing") ?? "")
      .split(",")
      .filter(Boolean);
    return (
      <Notice tone="error" title="YouTube connection not configured">
        <p>Set these environment variables and restart the server:</p>
        <ul className="mt-2 space-y-1">
          {missing.map((name) => (
            <li key={name} className="font-mono text-xs">
              {name}
            </li>
          ))}
        </ul>
        <p className="mt-2">
          See <span className="font-mono text-xs">docs/setup.md</span> for how to
          obtain each value.
        </p>
      </Notice>
    );
  }

  if (status === "failed") {
    const reason = searchParams.get("reason");
    return (
      <Notice tone="error" title="YouTube connection failed">
        <p>Google accepted the sign-in but the channel could not be connected.</p>
        {reason && (
          <p className="mt-2 font-mono text-xs break-words opacity-80">
            {reason}
          </p>
        )}
      </Notice>
    );
  }

  const known = MESSAGES[status];
  if (!known) return null;

  return (
    <Notice tone={known.tone} title={known.title}>
      <p>{known.detail}</p>
    </Notice>
  );
}
