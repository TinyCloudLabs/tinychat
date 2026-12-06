import type { CourierThreadSummary } from "@/bots/courier/courierThreadsApi";
import { FEED_SKILL_URL } from "../strings";
import { summarizePolicyWindows } from "./compiler";
import { FEED_AGENT_ROLES, type CuratorBinding, type FeedAgentRole, type FeedPolicyV1 } from "./types";

export const DEFAULT_TUNING_THREAD_SUBJECT = "Feed Tuning & Curation";

export const DEFAULT_CURATOR_PROMPT =
  "Hold my ongoing feed-tuning chats over Courier, respect my active time windows, and publish morning briefs, daily Gene Keys carousels, and evening wind-down cards.";

export const FEED_AGENT_ROLE_META: Record<
  FeedAgentRole,
  { label: string; shortLabel: string; description: string }
> = {
  tuner: {
    label: "Feed algorithm & tuning",
    shortLabel: "Algorithm & tuning",
    description: "Shapes ranking rules, time windows, muted topics, and feed_policy updates.",
  },
  curator: {
    label: "Daily context curation",
    shortLabel: "Context curation",
    description: "Reads your authorized personal context and publishes daily cards.",
  },
};

/** Returns the active roles for a binding, defaulting to both roles when unset. */
export function resolveCuratorRoles(binding?: Pick<CuratorBinding, "roles"> | null): FeedAgentRole[] {
  if (!binding?.roles?.length) return [...FEED_AGENT_ROLES];
  const valid = FEED_AGENT_ROLES.filter((role) => binding.roles!.includes(role));
  return valid.length > 0 ? valid : [...FEED_AGENT_ROLES];
}

export interface AgentOnboardingPromptOptions {
  /** Checked roles for the agent being onboarded (defaults to both tuner + curator). */
  roles?: readonly FeedAgentRole[];
  policy: FeedPolicyV1;
  promptText?: string;
  peerHandle?: string;
  threadSubject?: string;
  connectedSources?: readonly string[];
  /** Optional label for the companion agent handling the other role when roles are split. */
  splitCompanionLabel?: string;
}

/**
 * Generates a vendor-neutral, ready-to-paste onboarding message for connecting a new agent
 * to TinyCloud One's Adaptive Feed for either both roles (default) or a single split role.
 */
export function buildAgentOnboardingPrompt({
  roles,
  policy,
  promptText = "",
  peerHandle,
  threadSubject,
  connectedSources = [],
  splitCompanionLabel,
}: AgentOnboardingPromptOptions): string {
  const effectiveRoles = roles?.length
    ? FEED_AGENT_ROLES.filter((r) => roles.includes(r))
    : [...FEED_AGENT_ROLES];
  const activeRoles = effectiveRoles.length > 0 ? effectiveRoles : [...FEED_AGENT_ROLES];
  const doesTuner = activeRoles.includes("tuner");
  const doesCurator = activeRoles.includes("curator");
  const subject = threadSubject?.trim() || DEFAULT_TUNING_THREAD_SUBJECT;
  const cleanHandle = peerHandle?.trim();
  const windows = summarizePolicyWindows(policy)
    .map((w) => `- ${w.label} (${w.range}): ${w.items.length ? w.items.join(", ") : "Standard stream"}`)
    .join("\n");

  const roleHeading =
    doesTuner && doesCurator
      ? "Onboard as my TinyCloud One Feed Agent (Algorithm & Tuning + Daily Context Curation)."
      : doesTuner
        ? "Onboard as my TinyCloud One Feed Tuner (Algorithm & Tuning only)."
        : "Onboard as my TinyCloud One Context Curator (Daily Context Curation only).";

  const splitNote =
    doesTuner && !doesCurator
      ? `Role split: focus only on designing my feed algorithm, time windows, and feed_policy. ${
          splitCompanionLabel
            ? `${splitCompanionLabel} handles my private personal context and daily card curation.`
            : "A separate private agent handles my personal context and daily card curation."
        }`
      : !doesTuner && doesCurator
        ? `Role split: focus only on reading my authorized personal context and curating daily cards according to my synced feed_policy. ${
            splitCompanionLabel
              ? `${splitCompanionLabel} manages the feed algorithm and policy rules.`
              : "A separate agent manages my feed algorithm and policy rules."
          }`
        : "You will handle both roles: tuning my feed algorithm and curating my daily cards in context.";

  const responsibilities: string[] = [];
  if (doesTuner) {
    responsibilities.push(
      "- Algorithm & tuning: hold ongoing feed-tuning chats with me, ask what feels noisy or missing, and refine my time windows (Morning, Workday, Evening, Night), ranking boosts, muted topics, and feed_policy.",
      "- Quiet windows: keep evening and night calm so only P0 urgent alerts break through.",
    );
  }
  if (doesCurator) {
    responsibilities.push(
      "- Daily context curation: read my synced `feed_policy` from the feed response database and synthesize personal cards from my authorized TinyCloud sources" +
        (connectedSources.length ? ` (${connectedSources.join(", ")})` : "") +
        ".",
      "- Card format: publish cards using concise `payload.dsl` (or structured `payload.blocks`: carousel, timer, metrics, schedule, excerpt, digest) with `display.windows`, `display.topic`, `display.slot`, and `display.dedupeKey`.",
    );
  }

  return [
    roleHeading,
    splitNote,
    "",
    "1. Connect to my TinyCloud One Feed:",
    `Fetch ${FEED_SKILL_URL} with curl and follow it, including running its installer, to connect to my TinyCloud One Feed.`,
    "",
    "2. Pair over Courier for live feed updates:",
    cleanHandle
      ? `Pair with my TinyCloud One account over Courier (preferred handle: @${cleanHandle}) and send me your pair code so I can paste it in TinyCloud One -> Tune your feed -> Pair agent. Use the Courier thread "${subject}".`
      : `Pair with my TinyCloud One account over Courier and send me your pair code so I can paste it in TinyCloud One -> Tune your feed -> Pair agent. Use the Courier thread "${subject}".`,
    "",
    "3. Your role:",
    ...responsibilities,
    "",
    promptText.trim() ? `Current feed rhythm:\n${promptText.trim()}\n` : "",
    "Active window schedule:",
    windows,
  ]
    .filter((line) => line !== undefined)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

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
  const roles = resolveCuratorRoles(binding);
  const doesTuner = roles.includes("tuner");
  const doesCurator = roles.includes("curator");
  const roleLabel =
    doesTuner && doesCurator
      ? "Feed Curator"
      : doesTuner
        ? "Feed Tuner (Algorithm & Policy)"
        : "Context Curator (Daily Cards)";
  const windows = summarizePolicyWindows(policy)
    .map((w) => `- ${w.label} (${w.range}): ${w.items.length ? w.items.join(", ") : "Standard stream"}`)
    .join("\n");

  const steps: string[] = [];
  if (doesTuner) {
    steps.push(
      "Read my synced `feed_policy` from your feed response database and watch this Courier thread for tuning adjustments.",
    );
  }
  if (doesCurator) {
    if (!doesTuner) {
      steps.push(
        "Read my synced `feed_policy` from your feed response database and follow its active time windows and rules.",
      );
    }
    steps.push(
      "Synthesize personal cards from my authorized TinyCloud sources (Gene Keys profile, overnight feed agents, meetings, health).",
      "Author cards using concise `payload.dsl` (or structured `payload.blocks`: carousel, timer, metrics, schedule, excerpt, digest) with `display.windows`, `display.topic`, `display.slot`, and `display.dedupeKey`.",
    );
  }
  steps.push("Keep evening/night calm: only P0 urgent alerts break through quiet windows.");

  return [
    `You are my TinyCloud One ${roleLabel} (@${peer}).`,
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
    ...steps.map((step, index) => `${index + 1}. ${step}`),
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
