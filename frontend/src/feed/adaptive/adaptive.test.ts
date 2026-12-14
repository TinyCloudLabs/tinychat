import { describe, expect, test } from "bun:test";
import {
  activeTimeWindow,
  adaptiveFeedEnabled,
  buildAgentOnboardingPrompt,
  buildCourierCuratorPrompt,
  buildPrivateAgentTuningPrompt,
  compileFeedPromptLocal,
  createDefaultFeedPolicy,
  diffPolicies,
  evaluateAdaptiveFeed,
  matchCourierTuningThreads,
  MAX_ADAPTIVE_BLOCKS,
  nextWindowBoundaryMs,
  parseAdaptiveBlocks,
  parseCardDisplay,
  parseCuratorBinding,
  parseFeedPolicy,
  quietWindowInstanceKey,
  resolveCuratorRoles,
  type AdaptiveCardInput,
  type FeedPolicyV1,
} from "./index";

function sampleDailyPolicy(): FeedPolicyV1 {
  const base = createDefaultFeedPolicy("Sam's Daily Rhythm");
  base.timezone = "UTC";
  base.windowRules.morning = [
    {
      id: "morning-brief",
      label: "Morning brief",
      match: { topics: ["meetings", "health", "overnight"] },
      boost: 60,
      hideOutsideWindow: true,
    },
    {
      id: "gene-keys-daily",
      label: "Gene Keys",
      match: { topics: ["gene-keys"] },
      boost: 40,
      maxVisible: 1,
    },
  ];
  base.windowRules.evening = [
    {
      id: "evening-wellness",
      label: "Wind down",
      match: { topics: ["wellness", "meditation"] },
      boost: 70,
      hideOutsideWindow: true,
    },
  ];
  base.sourceWeights = { curator: 15, noisy: -20 };
  base.mutedTopics = ["crypto-noise"];
  return base;
}

function card(overrides: Partial<AdaptiveCardInput<string>> & { key: string }): AdaptiveCardInput<string> {
  return {
    sourceId: "curator",
    kind: "update",
    createdAt: "2026-12-06T07:00:00.000Z",
    urgency: 1,
    needsResponse: false,
    seen: false,
    item: overrides.key,
    ...overrides,
  };
}

describe("adaptiveFeedEnabled", () => {
  test("off by default, on only for exact 'true'", () => {
    expect(adaptiveFeedEnabled({})).toBe(false);
    expect(adaptiveFeedEnabled({ VITE_ADAPTIVE_FEED: "false" })).toBe(false);
    expect(adaptiveFeedEnabled({ VITE_ADAPTIVE_FEED: "true" })).toBe(true);
  });
});

describe("time window resolution", () => {
  const policy = sampleDailyPolicy();

  test("resolves morning, workday, evening, and midnight-wrapping night deterministically in policy timezone", () => {
    expect(activeTimeWindow(policy, Date.parse("2026-12-06T07:15:00Z")).id).toBe("morning");
    expect(activeTimeWindow(policy, Date.parse("2026-12-06T14:00:00Z")).id).toBe("workday");
    expect(activeTimeWindow(policy, Date.parse("2026-12-06T20:45:00Z")).id).toBe("evening");
    expect(activeTimeWindow(policy, Date.parse("2026-12-06T23:45:00Z")).id).toBe("night");
    expect(activeTimeWindow(policy, Date.parse("2026-12-07T03:00:00Z")).id).toBe("night");
  });

  test("honors explicit windowOverride regardless of wall-clock time", () => {
    const morningClock = Date.parse("2026-12-06T07:15:00Z");
    expect(activeTimeWindow(policy, morningClock, "evening").id).toBe("evening");
    expect(activeTimeWindow(policy, morningClock, "workday").id).toBe("workday");
    expect(activeTimeWindow(policy, morningClock, null).id).toBe("morning");
  });
});

describe("evaluateAdaptiveFeed", () => {
  const policy = sampleDailyPolicy();

  test("routes morning cards to active in the morning and evening meditation to Later today", () => {
    const now = Date.parse("2026-12-06T08:00:00Z");
    const res = evaluateAdaptiveFeed(
      [
        card({ key: "sleep", display: { windows: ["morning"], topic: "health" } }),
        card({ key: "meditate", display: { windows: ["evening"], topic: "meditation" } }),
        card({ key: "gk-1", display: { topic: "gene-keys" }, createdAt: "2026-12-06T06:00:00Z" }),
      ],
      policy,
      now,
    );
    expect(res.activeWindow.id).toBe("morning");
    expect(res.active.map((x) => x.key)).toEqual(["sleep", "gk-1"]);
    expect(res.active[0]!.reason).toBe("Morning · Morning brief");
    expect(res.laterToday.map((x) => x.key)).toEqual(["meditate"]);
    expect(res.laterToday[0]!.reason).toBe("Scheduled for Evening");
  });

  test("enforces P0-only override in Evening: P0 and sev1 break through, P1 holds for Morning", () => {
    const now = Date.parse("2026-12-06T21:00:00Z");
    const res = evaluateAdaptiveFeed(
      [
        card({ key: "meditate", display: { windows: ["evening"], topic: "meditation" } }),
        card({ key: "p1-work", priority: 1, urgency: 3, display: { windows: ["morning", "workday"], topic: "meetings" } }),
        card({ key: "p0-outage", priority: 0, urgency: 4, display: { windows: ["workday"], topic: "overnight" } }),
        card({ key: "sev1-inc", kind: "incident", severity: "sev1", display: { windows: ["workday"] } }),
      ],
      policy,
      now,
    );
    expect(res.activeWindow.id).toBe("evening");
    expect(res.active.map((x) => x.key)).toEqual(["p0-outage", "sev1-inc", "meditate"]);
    expect(res.active[0]!.urgent).toBe(true);
    expect(res.active[0]!.reason).toBe("Urgent · P0");
    expect(res.active[1]!.urgent).toBe(true);
    expect(res.active[1]!.reason).toBe("Urgent · sev1 incident");
    expect(res.laterToday.map((x) => x.key)).toEqual(["p1-work"]);
  });

  test("schedules future notBefore cards, collapses dedupeKey to newest, caps slot maxVisible, and hides muted topics", () => {
    const now = Date.parse("2026-12-06T08:00:00Z");
    const res = evaluateAdaptiveFeed(
      [
        card({ key: "future", display: { notBefore: "2026-12-06T12:00:00Z" } }),
        card({ key: "brief-old", createdAt: "2026-12-06T06:00:00Z", display: { topic: "overnight", dedupeKey: "overnight:2026-12-06" } }),
        card({ key: "brief-new", createdAt: "2026-12-06T07:30:00Z", display: { topic: "overnight", dedupeKey: "overnight:2026-12-06" } }),
        card({ key: "gk-old", createdAt: "2026-12-06T06:00:00Z", display: { topic: "gene-keys" } }),
        card({ key: "gk-new", createdAt: "2026-12-06T07:45:00Z", display: { topic: "gene-keys" } }),
        card({ key: "muted", display: { topic: "crypto-noise" } }),
      ],
      policy,
      now,
    );
    expect(res.scheduled.map((x) => x.key)).toEqual(["future"]);
    expect(res.active.map((x) => x.key)).toEqual(["brief-new", "gk-new"]);
    expect(res.laterToday.map((x) => x.key)).toEqual(["gk-old", "muted"]);
  });

  test("supports manual windowOverride to preview another time window on the live feed", () => {
    const morningClock = Date.parse("2026-12-06T08:00:00Z");
    const res = evaluateAdaptiveFeed(
      [
        card({ key: "sleep", display: { windows: ["morning"], topic: "health" } }),
        card({ key: "meditate", display: { windows: ["evening"], topic: "meditation" } }),
      ],
      policy,
      morningClock,
      { windowOverride: "evening" },
    );
    expect(res.activeWindow.id).toBe("evening");
    expect(res.active.map((x) => x.key)).toEqual(["meditate"]);
    expect(res.active[0]!.reason).toBe("Evening · Wind down");
    expect(res.laterToday.map((x) => x.key)).toEqual(["sleep"]);
    expect(res.laterToday[0]!.reason).toBe("Scheduled for Morning");
  });
});

describe("parseFeedPolicy & parseCardDisplay", () => {
  test("fills missing windows from defaults and enforces P0-only override default", () => {
    const parsed = parseFeedPolicy({ version: 1, name: "Minimal" });
    expect(parsed).not.toBeNull();
    expect(parsed!.windows).toHaveLength(4);
    expect(parsed!.urgentOverride).toEqual({ enabled: true, maxPriority: 0, minUrgency: 5, includeSev1: true });
    expect(parseFeedPolicy({ version: 2, name: "Future" })).toBeNull();
  });

  test("sanitizes card display metadata", () => {
    expect(parseCardDisplay({ display: { windows: ["morning", "bogus"], topic: "Gene-Keys", tags: ["Sleep", "bad tag!"], dedupeKey: "k1" } })).toEqual({
      windows: ["morning"],
      topic: "gene-keys",
      tags: ["sleep"],
      dedupeKey: "k1",
    });
  });
});

describe("parseAdaptiveBlocks", () => {
  test("parses all 5 v1 blocks, defaults timer logCompletion=true, strips unknown/unsafe fields, enforces count cap", () => {
    const blocks = parseAdaptiveBlocks({
      blocks: [
        { type: "timer", id: "med", label: "Evening breathwork", durationSec: 600, presetsSec: [300, 600], style: "meditation" },
        { type: "metrics", title: "Sleep", items: [{ label: "Sleep", value: "7h 42m", delta: "+30m", tone: "good", sparkline: [6.8, 7.1, 7.7] }] },
        {
          type: "schedule",
          title: "Today",
          items: [
            { start: "09:30", title: "Standup", joinUrl: "https://meet.google.com/abc-defg-hij" },
            { start: "11:00", title: "Bad link", joinUrl: "javascript:alert(1)" },
          ],
        },
        {
          type: "excerpt",
          source: "Gene Keys · Key 22",
          spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" },
          heading: "Listening without armor",
          quote: "Graciousness turns friction into openness.",
          relevance: "Matches your Life's Work sphere ahead of today's review.",
        },
        { type: "digest", title: "Overnight", items: [{ agent: "Holden", summary: "Merged PR #1225.", status: "ok" }] },
        { type: "unknown-future-widget", html: "<script>alert(1)</script>" },
        { type: "timer", id: "extra-1", label: "Extra 1", durationSec: 120 },
        { type: "timer", id: "extra-2", label: "Extra 2 (over cap)", durationSec: 120 },
      ],
    });
    expect(blocks).toHaveLength(MAX_ADAPTIVE_BLOCKS);
    expect(blocks[0]).toMatchObject({ type: "timer", id: "med", durationSec: 600, chime: true, logCompletion: true });
    expect(blocks[2]).toMatchObject({
      type: "schedule",
      items: [
        { start: "09:30", title: "Standup", joinUrl: "https://meet.google.com/abc-defg-hij" },
        { start: "11:00", title: "Bad link" },
      ],
    });
    expect((blocks[2] as { items: { joinUrl?: string }[] }).items[1]!.joinUrl).toBeUndefined();
  });

  test("rejects oversized blocks payload cleanly", () => {
    const huge = "x".repeat(40_000);
    expect(parseAdaptiveBlocks({ blocks: [{ type: "excerpt", source: "Book", heading: "H", quote: huge }] })).toEqual([]);
  });
});

describe("algorithm-aware seen filtering", () => {
  const MORNING_UTC = Date.parse("2026-06-15T08:00:00Z");

  function sampleSeenPolicy(seenBehavior: "hide_on_return" | "demote" | "keep" = "hide_on_return"): FeedPolicyV1 {
    const policy = createDefaultFeedPolicy("Seen test");
    policy.timezone = "UTC";
    policy.seenBehavior = seenBehavior;
    policy.windowRules.morning = [
      { id: "meetings", label: "Today's meetings", match: { topics: ["meetings"] }, boost: 45, keepWhenSeen: true },
      { id: "overnight", label: "Overnight digest", match: { topics: ["overnight"] }, boost: 40 },
    ];
    return policy;
  }

  test("hides previously seen routine cards into seenEarlier while keeping algo-pinned, session-seen, urgent, and needsResponse cards active", () => {
    const policy = sampleSeenPolicy("hide_on_return");
    const cards: AdaptiveCardInput<string>[] = [
      { key: "seen-routine", sourceId: "bot", kind: "update", createdAt: "2026-06-15T07:00:00Z", urgency: 1, needsResponse: false, seen: true, display: { topic: "overnight" }, item: "seen-routine" },
      { key: "seen-this-session", sourceId: "bot", kind: "update", createdAt: "2026-06-15T07:10:00Z", urgency: 1, needsResponse: false, seen: true, seenThisSession: true, display: { topic: "overnight" }, item: "seen-this-session" },
      { key: "seen-kept-by-algo", sourceId: "cal", kind: "update", createdAt: "2026-06-15T07:05:00Z", urgency: 1, needsResponse: false, seen: true, display: { topic: "meetings" }, item: "seen-kept-by-algo" },
      { key: "seen-needs-reply", sourceId: "holden", kind: "ask", createdAt: "2026-06-15T06:30:00Z", urgency: 2, needsResponse: true, seen: true, item: "seen-needs-reply" },
      { key: "seen-urgent", sourceId: "ops", kind: "incident", createdAt: "2026-06-15T07:50:00Z", urgency: 5, priority: 0, needsResponse: false, seen: true, item: "seen-urgent" },
    ];

    const res = evaluateAdaptiveFeed(cards, policy, MORNING_UTC);
    expect(res.seenEarlier.map((r) => r.key)).toEqual(["seen-routine"]);
    expect(res.seenEarlier[0]!.reason).toBe("Seen · Overnight digest");
    expect(res.active.map((r) => r.key)).toEqual([
      "seen-urgent",
      "seen-kept-by-algo",
      "seen-this-session",
      "seen-needs-reply",
    ]);
    expect(res.active.find((r) => r.key === "seen-kept-by-algo")?.keptByAlgo).toBe(true);
    expect(res.active.find((r) => r.key === "seen-this-session")?.keptByAlgo).toBeUndefined();
  });

  test("reading a card cannot push it out of a capped slot until the next visit", () => {
    const policy = sampleSeenPolicy("demote");
    policy.windowRules.morning = [{ id: "digest", label: "Digest", match: { kinds: ["update"] }, boost: 40, maxVisible: 1 }];
    const newer = { key: "newer", sourceId: "bot", kind: "update", createdAt: "2026-06-15T07:30:00Z", urgency: 1, needsResponse: false, seen: false, item: "newer" };
    const older = { ...newer, key: "older", item: "older", createdAt: "2026-06-15T07:00:00Z" };
    const rank = (card: AdaptiveCardInput<string>) => evaluateAdaptiveFeed([card, older], policy, MORNING_UTC);
    const before = rank(newer);
    expect(before.active.map((r) => r.key)).toEqual(["newer"]);
    expect(rank({ ...newer, seen: true, seenThisSession: true })).toEqual(before);
    expect(rank({ ...newer, seen: true }).active.map((r) => r.key)).toEqual(["older"]);
  });

  test("respects seenBehavior='keep' and seenBehavior='demote'", () => {
    const cards: AdaptiveCardInput<string>[] = [
      { key: "unseen", sourceId: "bot", kind: "update", createdAt: "2026-06-15T07:00:00Z", urgency: 1, needsResponse: false, seen: false, item: "unseen" },
      { key: "seen", sourceId: "bot", kind: "update", createdAt: "2026-06-15T07:30:00Z", urgency: 1, needsResponse: false, seen: true, item: "seen" },
    ];

    const keepRes = evaluateAdaptiveFeed(cards, sampleSeenPolicy("keep"), MORNING_UTC);
    expect(keepRes.seenEarlier).toHaveLength(0);
    expect(keepRes.active.map((r) => r.key)).toEqual(["seen", "unseen"]);
    expect(keepRes.active[0]!.keptByAlgo).toBe(true);

    const demoteRes = evaluateAdaptiveFeed(cards, sampleSeenPolicy("demote"), MORNING_UTC);
    expect(demoteRes.seenEarlier).toHaveLength(0);
    expect(demoteRes.active.map((r) => r.key)).toEqual(["unseen", "seen"]);
  });

  test("parseFeedPolicy preserves keepWhenSeen and seenBehavior", () => {
    const raw = sampleSeenPolicy("demote");
    const parsed = parseFeedPolicy(raw);
    expect(parsed?.seenBehavior).toBe("demote");
    expect(parsed?.windowRules.morning[0]?.keepWhenSeen).toBe(true);
    expect(parsed?.windowRules.morning[1]?.keepWhenSeen).toBeUndefined();
  });
});

describe("Curator binding & Courier tuning handoff", () => {
  test("parses valid private_agent and courier_peer bindings and rejects courier_peer without handle", () => {
    expect(parseCuratorBinding({ mode: "private_agent", curatorPrompt: "Keep evenings calm." })).toEqual({
      mode: "private_agent",
      curatorPrompt: "Keep evenings calm.",
    });
    expect(parseCuratorBinding({ mode: "courier_peer" })).toBeUndefined();
    expect(parseCuratorBinding({ mode: "courier_peer", peerHandle: "bad handle!" })).toBeUndefined();
    expect(
      parseCuratorBinding({
        mode: "courier_peer",
        peerHandle: "luo-ji",
        threadSubject: "Feed Tuning & Curation",
        curatorPrompt: "Curate my morning and evening rhythm.",
      }),
    ).toEqual({
      mode: "courier_peer",
      peerHandle: "luo-ji",
      threadSubject: "Feed Tuning & Curation",
      curatorPrompt: "Curate my morning and evening rhythm.",
    });
  });

  test("preserves existing curator binding when recompiling a prompt and includes it in diffPolicies", () => {
    const existing = createDefaultFeedPolicy("My Feed");
    existing.curator = {
      mode: "courier_peer",
      peerHandle: "luo-ji",
      threadSubject: "Feed Tuning & Curation",
    };
    const recompiled = compileFeedPromptLocal("Morning meetings and Gene Keys", existing);
    expect(recompiled.curator).toEqual(existing.curator);
    const diff = diffPolicies(recompiled, null);
    expect(diff.some((line) => line.includes("@luo-ji via Courier"))).toBe(true);
  });

  test("builds Private Agent and Courier Curator prompts and prioritizes tuning threads", () => {
    const policy = compileFeedPromptLocal("Morning meetings and Gene Keys");
    policy.curator = {
      mode: "courier_peer",
      peerHandle: "luo-ji",
      threadSubject: "Feed Tuning & Curation",
      curatorPrompt: "Hold my tuning chats.",
    };
    const privatePrompt = buildPrivateAgentTuningPrompt(policy, "Keep mornings focused", ["gene-keys"]);
    expect(privatePrompt).toContain("Adaptive Feed");
    expect(privatePrompt).toContain("gene-keys");

    const courierPrompt = buildCourierCuratorPrompt(policy.curator, policy, "Keep mornings focused");
    expect(courierPrompt).toContain("@luo-ji");
    expect(courierPrompt).toContain("Feed Tuning & Curation");
    expect(courierPrompt).toContain("Hold my tuning chats.");

    const matched = matchCourierTuningThreads(
      [
        { id: "1".repeat(64), peer: "holden", title: "Feed Tuning & Curation", updatedAt: 500 },
        { id: "2".repeat(64), peer: "luo-ji", title: "Random code review", updatedAt: 900 },
        { id: "3".repeat(64), peer: "luo-ji", title: "Feed Tuning & Curation", updatedAt: 200 },
      ],
      "luo-ji",
    );
    expect(matched.map((t) => t.id)).toEqual(["3".repeat(64), "2".repeat(64)]);
  });

  test("parses split-role curator bindings and builds role-scoped vendor-neutral onboarding prompts", () => {
    expect(resolveCuratorRoles(undefined)).toEqual(["tuner", "curator"]);

    const split = parseCuratorBinding({
      mode: "courier_peer",
      peerHandle: "strategist",
      roles: ["tuner"],
      companion: { mode: "private_agent" },
    });
    expect(split).toEqual({
      mode: "courier_peer",
      peerHandle: "strategist",
      roles: ["tuner"],
      companion: { mode: "private_agent" },
    });

    const policy = compileFeedPromptLocal("Morning meetings and evening meditation");
    policy.curator = split;
    const diff = diffPolicies(policy, null);
    expect(diff.some((line) => line.includes("algorithm & tuning") && line.includes("Private Agent"))).toBe(true);

    const bothPrompt = buildAgentOnboardingPrompt({ policy, promptText: "Morning meetings" });
    expect(bothPrompt).toContain("Algorithm & Tuning + Daily Context Curation");
    expect(bothPrompt).toContain("https://agents.tinycloud.xyz/feed");
    expect(bothPrompt).toContain("both roles");

    const tunerOnlyPrompt = buildAgentOnboardingPrompt({
      roles: ["tuner"],
      policy,
      peerHandle: "strategist",
      splitCompanionLabel: "TinyCloud One's Private Agent",
    });
    expect(tunerOnlyPrompt).toContain("Feed Tuner (Algorithm & Tuning only)");
    expect(tunerOnlyPrompt).toContain("TinyCloud One's Private Agent handles my private personal context");
    expect(tunerOnlyPrompt).not.toContain("Daily context curation:");

    const curatorOnlyPrompt = buildAgentOnboardingPrompt({
      roles: ["curator"],
      policy,
      connectedSources: ["meetings", "health"],
      splitCompanionLabel: "@strategist",
    });
    expect(curatorOnlyPrompt).toContain("Context Curator (Daily Context Curation only)");
    expect(curatorOnlyPrompt).toContain("@strategist manages the feed algorithm");
    expect(curatorOnlyPrompt).toContain("meetings, health");
  });
});

describe("quiet-window bypass, window boundaries, and session pause keys", () => {
  test("bypassQuiet reveals window-held cards while keeping muted and future notBefore cards out", () => {
    const policy = sampleDailyPolicy();
    policy.windows = policy.windows.map((w) =>
      w.id === "night" ? { ...w, mode: "quiet" } : w,
    );
    policy.mutedTopics = ["finance"];

    const nightMs = Date.parse("2026-12-07T01:00:00Z");
    const cards: AdaptiveCardInput<string>[] = [
      { key: "work-p1", sourceId: "roci", kind: "decision", createdAt: "2026-12-06T22:00:00Z", urgency: 3, priority: 1, needsResponse: true, item: "work-p1" },
      { key: "morning-brief", sourceId: "bot", kind: "update", createdAt: "2026-12-06T22:00:00Z", urgency: 2, needsResponse: false, display: { topic: "meetings" }, item: "morning-brief" },
      { key: "muted-card", sourceId: "bot", kind: "update", createdAt: "2026-12-06T22:00:00Z", urgency: 2, needsResponse: false, display: { topic: "finance" }, item: "muted-card" },
      { key: "future-card", sourceId: "bot", kind: "update", createdAt: "2026-12-06T22:00:00Z", urgency: 2, needsResponse: false, display: { notBefore: "2026-12-07T08:00:00Z" }, item: "future-card" },
    ];

    const quietRes = evaluateAdaptiveFeed(cards, policy, nightMs);
    expect(quietRes.active).toHaveLength(0);
    expect(quietRes.laterToday.map((r) => r.key).sort()).toEqual(["morning-brief", "muted-card", "work-p1"]);
    expect(quietRes.scheduled.map((r) => r.key)).toEqual(["future-card"]);

    const fullRes = evaluateAdaptiveFeed(cards, policy, nightMs, { bypassQuiet: true });
    expect(fullRes.active.map((r) => r.key)).toEqual(["work-p1", "morning-brief"]);
    expect(fullRes.laterToday.map((r) => r.key)).toEqual(["muted-card"]);
    expect(fullRes.scheduled.map((r) => r.key)).toEqual(["future-card"]);
  });

  test("nextWindowBoundaryMs resolves the next window transition including midnight wrap", () => {
    const policy = sampleDailyPolicy();
    expect(nextWindowBoundaryMs(policy, Date.parse("2026-12-07T05:29:15Z"))).toBe(Date.parse("2026-12-07T05:30:00.500Z"));
    expect(nextWindowBoundaryMs(policy, Date.parse("2026-12-06T23:29:00Z"))).toBe(Date.parse("2026-12-06T23:30:00.500Z"));
    expect(nextWindowBoundaryMs(policy, Date.parse("2026-12-06T23:45:00Z"))).toBe(Date.parse("2026-12-07T05:30:00.500Z"));
  });

  test("quietWindowInstanceKey stays identical across midnight and clears in Morning", () => {
    const policy = sampleDailyPolicy();
    policy.windows = policy.windows.map((w) =>
      w.id === "evening" || w.id === "night" ? { ...w, mode: "quiet" } : w,
    );

    const beforeMidnight = quietWindowInstanceKey(policy, Date.parse("2026-12-06T23:45:00Z"), "acc-1");
    const afterMidnight = quietWindowInstanceKey(policy, Date.parse("2026-12-07T02:15:00Z"), "acc-1");
    const morning = quietWindowInstanceKey(policy, Date.parse("2026-12-07T05:30:00Z"), "acc-1");
    const nextNight = quietWindowInstanceKey(policy, Date.parse("2026-12-07T23:45:00Z"), "acc-1");

    expect(beforeMidnight).toBe("acc-1:night:2026-12-06:23:30-05:30");
    expect(afterMidnight).toBe(beforeMidnight);
    expect(morning).toBeNull();
    expect(nextNight).toBe("acc-1:night:2026-12-07:23:30-05:30");
  });
});
