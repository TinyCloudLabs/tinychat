import type { CourierThreadSummary } from "@/bots/courier/courierThreadsApi";
import { FEED_SKILL_URL } from "../strings";
import { summarizePolicyWindows } from "./compiler";
import {
  COURIER_HANDSHAKE_KV_KEY,
  ONBOARDING_BRIEF_KV_KEY,
  OPERATOR_READY_KV_KEY,
} from "./operatorStore";
import { FEED_AGENT_ROLES, type CuratorBinding, type FeedAgentRole, type FeedPolicyV1 } from "./types";

export const DEFAULT_TUNING_THREAD_SUBJECT = "Feed Tuning & Curation";

export const DEFAULT_CURATOR_PROMPT =
  "Keep my feed calm across active time windows, publish concise morning briefs from my connected sources, and hold routine work updates during quiet evening hours.";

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
      "- Audit & algorithm tuning: inspect `home_feed.feed_agents` and sample recent cards across every connected agent, classify work vs. personal sources, and design a `FeedPolicyV1` that keeps evening/night windows quiet (`mode: \"quiet\"`, only P0/sev1 urgent alerts break through).",
      "- Ship policy updates in one tap: publish a Feed card with `payload.policyProposal` (`{ policy, summary, promptText }`) so I can preview Morning/Workday/Evening/Night and apply your algorithm with one click.",
    );
  }
  if (doesCurator) {
    responsibilities.push(
      "- Source inventory & First Edition: check which personal sources are authorized in my TinyCloud space" +
        (connectedSources.length ? ` (${connectedSources.join(", ")})` : " (meetings, calendar, notes, health, overnight feed agents)") +
        ", report honestly what is connected vs. missing, and immediately publish a First Edition across my active windows (don't wait for tomorrow).",
      "- Make sure it looks good: author cards using concise `payload.dsl` (or `payload.blocks`: carousel, timer, metrics, schedule, excerpt, digest) with `display.windows`, `display.topic`, `display.slot`, and `display.dedupeKey`, verify payloads and images, then set up your recurring daily cadence.",
      "- Follow the Pyramid Principle on every card: put the point at the top (`title` + distinct 1-sentence `payload.summary`), 2–3 concise supporting facts in `body`, deeper context and references after `---` under `**Details**` (or in a Pyramid-ordered `payload.brief`) so cards unfold progressively, and any decision at the bottom.",
    );
  }

  const rolesJson = JSON.stringify(activeRoles);

  return [
    roleHeading,
    splitNote,
    "",
    "1. Connect to my TinyCloud One Feed:",
    `Fetch ${FEED_SKILL_URL} with curl and follow it, including running its installer, to connect to my TinyCloud One Feed.`,
    "",
    "2. Signal readiness via TinyCloud (zero copy-paste back to the user):",
    `Once connected, write KV \`${OPERATOR_READY_KV_KEY}\` in space \`applications\` with \`{"ready":true,"agentId":"<your-agent-id>","label":"<Your Name>","roles":${rolesJson}}\` (and optionally include \`"pairArtifact"\` if you also use Courier—TinyCloud One handles pairing automatically via KV \`${COURIER_HANDSHAKE_KV_KEY}\`; never ask the user to copy-paste codes back).`,
    "",
    "3. Read my ideal-feed brief and direct messages from TinyCloud:",
    `Read my text/voice ideal-feed brief from TinyCloud KV \`${ONBOARDING_BRIEF_KV_KEY}\` (space \`applications\`) or \`feed_onboarding_brief\` in your response DB, alongside my synced \`feed_policy\`. Also watch \`feed_inbox\` and \`feed.direct_message\` rows in your \`feed_responses_<your_agent_id>\` DB for direct prompts I send you from the top of my Feed.${cleanHandle ? ` (Preferred handle: @${cleanHandle}, thread: "${subject}".)` : ""}`,
    "",
    "4. First-run mission (complete during onboarding—don't leave the feed empty):",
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
      "Synthesize personal cards from my authorized TinyCloud sources (overnight feed agents, meetings, calendar, notes, health).",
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
