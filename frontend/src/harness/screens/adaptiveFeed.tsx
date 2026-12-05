// Interactive harness screen for Adaptive Feed: shows all 5 Juice-designed Adaptive Card Blocks
// (Gene Keys excerpt, Today's meetings schedule, Sleep & readiness metrics, Overnight agent digest,
// and Evening wind-down meditation timer), deterministic "For you" time-window ranking, the collapsed
// "Later today" drawer, and the "Tune feed" compiler sheet. All data is fixture-only.
import { useState } from "react";
import { FeedViewEntries } from "@/feed/FeedView";
import { compileFeedPromptLocal, STARTER_FEED_PROMPTS } from "@/feed/adaptive/compiler";
import { saveFeedViewMode } from "@/feed/feedViewMode";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import type { HarnessScreen } from "../screen";

const INITIAL_POLICY = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);

function fixtureEntry(
  id: string,
  agentId: string,
  agentName: string,
  title: string,
  body: string,
  minutesAgo: number,
  payload: Record<string, unknown>,
  options?: { kind?: string; needsResponse?: boolean; urgency?: number },
): HomeFeedEntry {
  const createdAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    source: {
      sourceId: agentId,
      agentDid: `did:key:adaptive-${agentId}`,
      label: agentName,
      output: { spaceId: "lab", database: `xyz.tinycloud.tinychat/feed/feed_output_${agentId}` },
      responses: { spaceId: "lab", database: `xyz.tinycloud.tinychat/feed/feed_responses_${agentId}` },
    },
    state: {
      card: {
        cardId: id,
        revision: 1,
        issuanceId: `${id}-r1`,
        kind: options?.kind ?? "update",
        needsResponse: options?.needsResponse ?? false,
        title,
        body,
        urgency: options?.urgency ?? 1,
        createdAt,
        payload,
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: agentId, cardId: id, revision: 1, issuanceId: `${id}-r1` },
  } as HomeFeedEntry;
}

const ADAPTIVE_FIXTURE_CARDS: HomeFeedEntry[] = [
  fixtureEntry(
    "gk-key-22",
    "curator",
    "Curator",
    "Gene Keys · Key 22 (Life's Work)",
    "",
    18,
    {
      priority: 3,
      display: { topic: "gene-keys", slot: "reflection", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "excerpt",
          source: "Gene Keys · Key 22 (Life's Work)",
          spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" },
          heading: "Gene Keys · Key 22 (Life’s Work)",
          quote:
            "You carry the capacity to offer something genuinely valuable to the world. When that gift is withheld or diminished, you feel small, invisible, or as though your presence does not matter. The path forward is to offer what is yours to give, without keeping score, and to trust that the exchange will be fair.",
          relevance:
            "Three client calls today all ask for the same thing: your judgement, given freely. You do not owe any of them more than honest work.",
          expandableBody:
            "Graciousness is not politeness; it is the willingness to meet emotional friction without closing down. In Key 22, every tense room is an invitation to stay open and let clarity arrive on its own timing.",
          chatPrompt: "Let's reflect on Gene Key 22 (Dishonour → Graciousness → Grace) in light of today's meetings.",
        },
      ],
    },
  ),
  fixtureEntry(
    "meetings-today",
    "curator",
    "Curator",
    "Today's meetings",
    "",
    25,
    {
      priority: 2,
      display: { topic: "meetings", slot: "meetings", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "schedule",
          title: "Today’s meetings",
          items: [
            { start: "11:30", title: "Deep Dive · Morning", meta: "Daily · 30m · Meet", status: "past" },
            { start: "13:00", title: "Acme Contract Review", meta: "Calendar · 45m · Meet", joinUrl: "https://meet.google.com/acme-review", status: "next" },
            { start: "14:30", title: "1:1 with Sam", meta: "Calendar · 30m", status: "upcoming" },
            { start: "16:00", title: "Standup", meta: "Slack · 15m", joinUrl: "https://app.slack.com/huddle/standup", status: "upcoming" },
          ],
        },
      ],
    },
  ),
  fixtureEntry(
    "sleep-readiness",
    "curator",
    "Curator",
    "Sleep & readiness",
    "",
    32,
    {
      priority: 3,
      display: { topic: "health", slot: "health", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "metrics",
          title: "Sleep & readiness",
          items: [
            { label: "Sleep", value: "7h 42m", delta: "+34m vs 7d", tone: "good", sparkline: [6.4, 7.2, 6.7, 7.6, 6.9, 7.5, 6.6, 7.8, 7.1, 7.7] },
            { label: "Resting HR", value: "54 bpm", sparkline: [56, 56, 54, 57, 55, 53, 55, 54] },
            { label: "HRV", value: "68 ms", sparkline: [52, 61, 69, 68, 60, 64, 68] },
            { label: "Readiness", value: "86", tone: "good" },
            { label: "Recovery", value: "Good", tone: "good" },
          ],
        },
      ],
    },
  ),
  fixtureEntry(
    "overnight-digest",
    "curator",
    "Curator",
    "Overnight from your agents",
    "",
    40,
    {
      priority: 3,
      display: { topic: "overnight", slot: "overnight", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "digest",
          title: "Overnight from your agents",
          items: [
            { agent: "Holden", summary: "2 threads need your reply (Acme contract, onboarding call). 14 archived.", status: "needs_you", detail: "Acme legal redline waiting since 02:14; onboarding checklist ready to confirm." },
            { agent: "Mike Ops", summary: "9 tasks closed, 2 escalated. Fleet at 71%, 3 hosts near threshold.", status: "ok" },
            { agent: "Security Check", summary: "1 open finding (stale API key, low severity). 47 checks clean.", status: "warn", detail: "Staging webhook key hasn't rotated in 92 days." },
            { agent: "TinyCloud Finances", summary: "€12.40 in subscriptions renewed overnight. Nothing unusual.", status: "ok" },
          ],
        },
      ],
    },
  ),
  fixtureEntry(
    "evening-meditation",
    "curator",
    "Curator",
    "Evening wind-down & meditation",
    "",
    50,
    {
      priority: 4,
      display: { topic: "meditation", slot: "meditation", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "timer",
          id: "winddown-10m",
          label: "Evening wind-down & meditation",
          durationSec: 600,
          presetsSec: [300, 600, 900, 1200, 1800],
          style: "meditation",
          chime: true,
          logCompletion: true,
        },
      ],
    },
  ),
  // Cards held in "Later today" via window mismatch (always held no matter what clock says)
  fixtureEntry(
    "later-metrics",
    "holden",
    "Holden",
    "Weekly product metrics brief",
    "Full conversion funnel and retention table for this week.",
    65,
    { priority: 4, display: { topic: "finances", windows: ["night"] } },
  ),
  fixtureEntry(
    "later-reading",
    "curator",
    "Curator",
    "Reading queue · 2 essays saved",
    "Long-form essays held until evening wind-down.",
    75,
    { priority: 5, display: { topic: "reading", windows: ["night"] } },
  ),
  fixtureEntry(
    "later-tomorrow",
    "curator",
    "Curator",
    "Tomorrow's calendar prep",
    "Pre-reads and open threads for tomorrow's schedule.",
    85,
    { priority: 4, display: { topic: "prep", windows: ["night"] } },
  ),
];

function createAdaptiveHarnessSource(): HomeFeedSource {
  const snapshot = {
    entries: ADAPTIVE_FIXTURE_CARDS,
    settings: { defaultSelector: "both" },
  } as HomeFeedSnapshot;
  const quiet = async () => {};
  return {
    async load() { return structuredClone(snapshot); },
    async saveResponse(_entry: unknown, response: Record<string, unknown>) { return { ...response, sequence: 1 }; },
    async sendMessage(_entry: unknown, message: Record<string, unknown>) { return { ...message, sequence: 2 }; },
    markSeen: quiet,
    snooze: quiet,
    setDefaultSelector: quiet,
    subscribe() { return () => {}; },
  } as unknown as HomeFeedSource;
}

function AdaptiveFeedHarnessView() {
  const [source] = useState(() => {
    saveFeedViewMode("expanded");
    return createAdaptiveHarnessSource();
  });
  const [policy, setPolicy] = useState(INITIAL_POLICY);
  const [promptText, setPromptText] = useState(STARTER_FEED_PROMPTS[0]!.prompt);

  return (
    <FeedViewEntries
      realEntries={[]}
      source={source}
      adaptive={{
        enabled: true,
        policy,
        promptText,
        defaultSort: "adaptive",
        connectedSources: ["gene-keys", "feed-overnight", "meetings", "healthlog"],
        onSavePolicy: (next, prompt) => {
          setPolicy(next);
          setPromptText(prompt);
        },
        onClearPolicy: () => {
          setPolicy(INITIAL_POLICY);
          setPromptText("");
        },
        onDiscussWithMain: () => {},
      }}
    />
  );
}

export const adaptiveFeedScreens: HarnessScreen[] = [
  {
    id: "adaptive-feed",
    group: "adaptiveFeed",
    layout: "document",
    interactive: true,
    render: () => <AdaptiveFeedHarnessView />,
  },
];
