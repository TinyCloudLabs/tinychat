import type { CourierThreadSummary } from "@/bots/courier/courierThreadsApi";
import { summarizePolicyWindows } from "./compiler";
import type { CuratorBinding, FeedPolicyV1 } from "./types";

export const DEFAULT_TUNING_THREAD_SUBJECT = "Feed Tuning & Curation";

export const DEFAULT_CURATOR_PROMPT =
  "Hold my ongoing feed-tuning chats over Courier, respect my active time windows, and publish morning briefs, daily Gene Keys carousels, and evening wind-down cards.";

/**
 * Builds a structured starter message for TinyCloud One's built-in Private Agent (Main / TrustBot)
 * when the owner uses the Private Agent to hold their feed-tuning chats.
 */
export function buildPrivateAgentTuningPrompt(
  policy: FeedPolicyV1,
  promptText: string,
  connectedSources: readonly string[] = [],
): string {
  const windows = summarizePolicyWindows(policy)
    .map((w) => `- ${w.label} (${w.range}): ${w.items.length ? w.items.join(", ") : "Standard stream"}`)
    .join("\n");
  const standing = policy.curator?.curatorPrompt?.trim();
  const sourcesLine = connectedSources.length ? connectedSources.join(", ") : "connected feed agents";

  return [
    "Let's tune my TinyCloud One Adaptive Feed.",
    promptText.trim() ? `Current rhythm brief: "${promptText.trim()}"` : "",
    standing ? `Curator instructions: ${standing}` : "",
    `Active schedule:\n${windows}`,
    `Connected sources: ${sourcesLine}.`,
    "Ask me what feels noisy or missing, then help refine my morning, workday, and evening feed rules.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Generates a self-contained handoff brief for an existing agent paired over Courier so its
 * dedicated Courier thread holds feed-tuning chats and drives live Adaptive Card publication.
 */
export function buildCourierCuratorPrompt(
  binding: CuratorBinding,
  policy: FeedPolicyV1,
  promptText: string,
): string {
  const subject = binding.threadSubject?.trim() || DEFAULT_TUNING_THREAD_SUBJECT;
  const peer = binding.peerHandle || "your-agent";
  const standing = binding.curatorPrompt?.trim() || DEFAULT_CURATOR_PROMPT;
  const windows = summarizePolicyWindows(policy)
    .map((w) => `- ${w.label} (${w.range}): ${w.items.length ? w.items.join(", ") : "Standard stream"}`)
    .join("\n");

  return [
    `You are my TinyCloud One Feed Curator (@${peer}).`,
    `Dedicated Courier thread: "${subject}" — use this Courier connection specifically for my feed-tuning chats and curation updates.`,
    "",
    "Standing job:",
    standing,
    "",
    promptText.trim() ? `Current feed rhythm:\n${promptText.trim()}\n` : "",
    "Active window schedule:",
    windows,
    "",
    "How to curate:",
    "1. Read my synced `feed_policy` from your feed response database and watch this Courier thread for tuning adjustments.",
    "2. Synthesize personal cards from my authorized TinyCloud sources (Gene Keys profile, overnight feed agents, meetings, health).",
    "3. Author cards using concise `payload.dsl` (or structured `payload.blocks`: carousel, timer, metrics, schedule, excerpt, digest) with `display.windows`, `display.topic`, `display.slot`, and `display.dedupeKey`.",
    "4. Keep evening/night calm: only P0 urgent alerts break through quiet windows.",
  ]
    .filter((line) => line !== undefined)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Filters live Courier threads to surface conversations belonging to the assigned Curator peer
 * (preferring threads whose title references feed tuning or curation).
 */
export function matchCourierTuningThreads(
  threads: readonly CourierThreadSummary[],
  peerHandle?: string,
  threadSubject?: string,
): CourierThreadSummary[] {
  const normalizedPeer = peerHandle?.trim().toLowerCase();
  if (!normalizedPeer) return [];
  const subjectNeedle = (threadSubject?.trim() || DEFAULT_TUNING_THREAD_SUBJECT).toLowerCase();
  const peerThreads = threads.filter((t) => t.peer.toLowerCase() === normalizedPeer);
  return [...peerThreads].sort((a, b) => {
    const aMatch = isTuningTitle(a.title, subjectNeedle) ? 1 : 0;
    const bMatch = isTuningTitle(b.title, subjectNeedle) ? 1 : 0;
    if (bMatch !== aMatch) return bMatch - aMatch;
    return b.updatedAt - a.updatedAt;
  });
}

function isTuningTitle(title: string, subjectNeedle: string): boolean {
  const lower = title.toLowerCase();
  return lower.includes(subjectNeedle) || /\b(feed|tuning|curat)/i.test(lower);
}
