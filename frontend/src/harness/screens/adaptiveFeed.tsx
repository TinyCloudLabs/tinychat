// Interactive harness screen for Adaptive Feed: shows the InstaXiv-inspired swipeable Gene Keys
// visual carousel (authored via concise `payload.dsl`), image-led Sleep & morning brief, Evening
// wind-down meditation timer with twilight photography, Today's meetings, Overnight digest,
// deterministic "For you" time-window ranking, "Later today" drawer, and "Tune feed" sheet.
import { useState } from "react";
import type { CourierPeer, CourierPeersApi } from "@/bots/courier/courierPeersApi";
import type { CourierThreadsApi } from "@/bots/courier/courierThreadsApi";
import { FeedViewEntries } from "@/feed/FeedView";
import { compileFeedPromptLocal, STARTER_FEED_PROMPTS, type FeedPolicyV1 } from "@/feed/adaptive";
import { saveFeedViewMode } from "@/feed/feedViewMode";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import type { HarnessScreen } from "../screen";

const INITIAL_POLICY: FeedPolicyV1 = {
  ...compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt),
  curator: {
    mode: "courier_peer" as const,
    peerHandle: "luo-ji",
    threadSubject: "Feed Tuning & Curation",
    curatorPrompt:
      "Hold my ongoing feed-tuning chats over Courier, pull one daily Gene Keys sphere from my chart, roll up overnight agents, and keep evenings quiet.",
  },
};

const HARNESS_COURIER_PEERS: CourierPeer[] = [
  {
    handle: "luo-ji",
    peerDid: "did:key:z6MknLuoJiFeedCuratorDemo",
    status: "paired",
    pairedAt: Date.now() - 6 * 86_400_000,
    delegationExpiresAt: Date.now() + 24 * 86_400_000,
  },
  {
    handle: "holden",
    peerDid: "did:key:z6Mkhw892B7trVknToKQnvWHkTQ3vGxQWXAWPLdB3UU7tUPN",
    status: "paired",
    pairedAt: Date.now() - 12 * 86_400_000,
    delegationExpiresAt: Date.now() + 18 * 86_400_000,
  },
];

const HARNESS_COURIER_PEERS_API: CourierPeersApi = {
  async listPeers() {
    return { peers: HARNESS_COURIER_PEERS };
  },
  async pairPeer() {
    return {
      peer: {
        handle: "new-agent",
        peerDid: "did:key:z6MkNewPairedAgentDemo",
        status: "paired",
        pairedAt: Date.now(),
        delegationExpiresAt: Date.now() + 30 * 86_400_000,
      },
    };
  },
  async unpairPeer() {},
};

const HARNESS_COURIER_THREADS_API: CourierThreadsApi = {
  async list() {
    return [
      {
        id: "a".repeat(64),
        peer: "luo-ji",
        title: "Feed Tuning & Curation",
        updatedAt: Date.now() - 2 * 3_600_000,
      },
    ];
  },
  async read(id) {
    return { id, peer: "luo-ji", title: "Feed Tuning & Curation", messages: [] };
  },
  async remove() {},
  async unpair() {},
};

function fixtureEntry(
  id: string,
  agentId: string,
  agentName: string,
  title: string,
  body: string,
  minutesAgo: number,
  payload: Record<string, unknown>,
  options?: { kind?: string; needsResponse?: boolean; urgency?: number; seenAt?: string },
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
    view: {
      sourceId: agentId,
      cardId: id,
      revision: 1,
      issuanceId: `${id}-r1`,
      ...(options?.seenAt ? { seenAt: options.seenAt } : {}),
    },
  } as HomeFeedEntry;
}

const GENE_KEYS_CAROUSEL_DSL = `
@window morning workday evening night
@topic gene-keys
@slot reflection

carousel "Gene Keys · Key 22" read="2 min" aspect=4:5
  cover "What happens when you give without keeping score?" image="https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/0.jpg" alt="Misty twilight indigo horizon with soft violet light" spectrum="Dishonour -> Graciousness -> Grace" subtitle="Gene Keys · Key 22 (Life's Work)"
  figure "Grace meets tension without closing down" image="https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg" alt="Soft morning light across pale limestone arches and a quiet courtyard" source="Study 22.2 · Architectural Light Archive, Kyoto" badge="Figure 1"
  points "How to bring Key 22 into the room" kicker="Applied to today's three meetings"
    1. "13:00 · Acme Contract Review" | Offer your clearest judgement upfront without defending it. Let the terms stand on merit.
    2. "14:30 · 1:1 with Sam" | Stay open when friction surfaces. Graciousness is listening past the first reaction.
    3. "16:00 · Standup" | Give credit cleanly and move on—no ledger, no quiet resentment over unseen work.
  quote "You carry the capacity to offer something genuinely valuable to the world. The path forward is to offer what is yours to give, without keeping score." note="When that gift is withheld, you feel small or invisible. Opening your hand restores proportion." footer="Key 22 · Contemplation"
  quote "Three client calls today all ask for the same thing: your judgement, given freely." note="Want to unpack a specific tension before 13:00?" discuss="Help me reflect on Gene Key 22 (Dishonour -> Graciousness -> Grace) ahead of today's meetings."
`;

const ADAPTIVE_FIXTURE_CARDS: HomeFeedEntry[] = [
  fixtureEntry(
    "gk-key-22-carousel",
    "curator",
    "Curator",
    "Gene Keys · Key 22 (Life's Work)",
    "",
    12,
    {
      priority: 3,
      dsl: GENE_KEYS_CAROUSEL_DSL,
    },
  ),
  fixtureEntry(
    "sleep-readiness",
    "curator",
    "Curator",
    "Sleep & morning brief",
    "",
    25,
    {
      priority: 3,
      display: { topic: "health", slot: "health", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "metrics",
          title: "Sleep & morning brief",
          summary:
            "Restorative deep sleep rose 18% overnight with a steady resting baseline. You have clean headroom for today's three client calls.",
          image: {
            url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/3.jpg",
            alt: "Calm sunrise over misty hills with pale gold and soft lavender light",
            caption: "Morning Brief · Recovery Good",
          },
          items: [
            { label: "Sleep", value: "7h 42m", delta: "+34m vs 7d", tone: "good", sparkline: [6.4, 7.2, 6.7, 7.6, 6.9, 7.5, 6.6, 7.8, 7.1, 7.7] },
            { label: "HRV", value: "68 ms", sparkline: [52, 61, 69, 68, 60, 64, 68] },
            { label: "Readiness", value: "86", tone: "good", sparkline: [74, 78, 76, 82, 84, 85, 86] },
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
    35,
    {
      priority: 4,
      display: { topic: "meditation", slot: "meditation", windows: ["morning", "workday", "evening", "night"] },
      blocks: [
        {
          type: "timer",
          id: "winddown-10m",
          label: "Evening wind-down & meditation",
          durationSec: 600,
          presetsSec: [300, 600, 900],
          style: "meditation",
          chime: true,
          logCompletion: true,
          image: {
            url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/4.jpg",
            alt: "Serene twilight photograph of still indigo water reflecting a soft violet dusk sky",
          },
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
    45,
    {
      priority: 2,
      display: { topic: "meetings", slot: "meetings", windows: ["morning"] },
      blocks: [
        {
          type: "schedule",
          title: "Today's meetings",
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
    "overnight-digest",
    "curator",
    "Curator",
    "Overnight from your agents",
    "",
    55,
    {
      priority: 3,
      display: { topic: "overnight", slot: "overnight", windows: ["morning"] },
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
    "later-reading",
    "curator",
    "Curator",
    "Reading queue · 2 essays saved",
    "Long-form essays held until evening wind-down.",
    75,
    { priority: 5, display: { topic: "reading", windows: ["workday"] } },
  ),
  fixtureEntry(
    "seen-release-notes",
    "release-bot",
    "Release Bot",
    "v2.14 deploy summary · all checks green",
    "Routine release notes already reviewed earlier today. Hidden on return unless unmarked.",
    190,
    { priority: 4, display: { topic: "ops", windows: ["morning", "workday", "evening", "night"] } },
    { seenAt: new Date(Date.now() - 120 * 60_000).toISOString() },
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
        courierPeersApi: HARNESS_COURIER_PEERS_API,
        courierThreadsApi: HARNESS_COURIER_THREADS_API,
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
