import { useState } from "react";
import { FileTextIcon } from "lucide-react";
import { VaultFileSizeError } from "@/lib/vaultFiles/extractFileText";
import type { VaultUploadedFileRecord } from "@/lib/vaultFiles/vaultFileStore";
import { createDefaultFeedPolicy, MAX_WINDOW_RULES } from "./parse";
import type { CardMatchRule, FeedPolicyV1 } from "./types";

export const FEED_PRIORITIES: { id: string; title: string; desc: string; match: CardMatchRule }[] = [
  {
    id: "decisions",
    title: "Open decisions",
    desc: "Questions and approvals that need my input.",
    match: { kinds: ["decision", "ask", "approval"] },
  },
  {
    id: "prep",
    title: "Meeting prep",
    desc: "Background and questions for a conversation.",
    match: { topics: ["meeting-prep", "meetings", "prep"] },
  },
  {
    id: "recaps",
    title: "Meeting recaps",
    desc: "What changed and what people agreed to.",
    match: { topics: ["meeting-recap", "recap", "recaps", "meeting-notes"] },
  },
  {
    id: "follow-ups",
    title: "Follow-ups",
    desc: "Tasks and next steps to track.",
    match: { kinds: ["task"] },
  },
];

export function savedPriorities(policy?: FeedPolicyV1 | null) {
  const rules = Object.values(policy?.windowRules ?? {}).flat();
  return FEED_PRIORITIES.filter(item => rules.some(rule => rule.id === `welcome-${item.id}`)).map(item => item.id);
}

export class PriorityLimitError extends Error {}

// These choices rank cards. The free-text compiler would turn "meeting" into a calendar recipe.
export function withFeedPriorities(existing: FeedPolicyV1 | null, ids: string[]): FeedPolicyV1 {
  const policy = existing ?? createDefaultFeedPolicy();
  const windowRules = { ...policy.windowRules };
  const boosts = FEED_PRIORITIES.filter(item => ids.includes(item.id)).map(item => ({
    id: `welcome-${item.id}`, label: item.title, match: item.match, boost: 30,
  }));
  if (boosts.length && policy.windows.every(window => window.mode === "quiet")) {
    throw new PriorityLimitError("All time windows are quiet. Change a window in Tune feed before adding priorities.");
  }
  for (const window of policy.windows) {
    const otherRules = windowRules[window.id].filter(rule => !FEED_PRIORITIES.some(item => rule.id === `welcome-${item.id}`));
    windowRules[window.id] = window.mode === "quiet" ? otherRules : [...otherRules, ...boosts];
    if (windowRules[window.id].length > MAX_WINDOW_RULES) {
      throw new PriorityLimitError("That would exceed the limit for this time window. Choose fewer priorities or edit your rules in Tune feed.");
    }
  }
  return { ...policy, windowRules };
}

export function uploadFailure(reason: unknown) {
  return reason instanceof VaultFileSizeError ? reason.message : "Couldn’t save the file to your vault. Check your connection and try again.";
}

/** Choosing a file only saves it. The separate Ask button sends the displayed excerpt. */
export function FeedFileForChat({ upload }: { upload: (file: File) => Promise<VaultUploadedFileRecord> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const save = async (file: File) => {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await upload(file);
      setNotice(saved.excerpt
        ? "Saved to your vault. Choose Ask TrustBot below to send the excerpt."
        : "Saved to your vault. No readable text was found to send to Chat.");
    } catch (reason) {
      setError(uploadFailure(reason));
    } finally {
      setSaving(false);
    }
  };
  return <>
    <label className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-full bg-foreground px-4 text-xs font-semibold text-background transition-opacity hover:opacity-90 focus-within:ring-2 focus-within:ring-ring">
      <FileTextIcon aria-hidden className="size-3.5" />
      Choose a file for Chat
      <input type="file" className="sr-only" disabled={saving}
        accept=".txt,.md,.markdown,.csv,.tsv,.json,.yaml,.yml,.log,.pdf,.xlsx,.docx"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void save(file);
        }} />
    </label>
    {(saving || notice) && <p role="status" className="order-last w-full text-sm text-muted-foreground">
      {saving ? "Saving to your TinyCloud vault…" : notice}
    </p>}
    {error && <p role="alert" className="order-last w-full text-sm text-destructive">{error}</p>}
  </>;
}
