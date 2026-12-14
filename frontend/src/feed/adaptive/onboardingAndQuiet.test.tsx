import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { BotsRouteMissing } from "@/bots/botsApi";
import type { CourierPeersApi } from "@/bots/courier/courierPeersApi";
import { normalizeCourierPairArtifact } from "@/bots/courier/pairArtifact";
import {
  buildAgentOnboardingPrompt,
  buildCalmFloorCard,
  buildPreviewSampleCards,
  compileFeedPromptLocal,
  COURIER_HANDSHAKE_KV_KEY,
  evaluateAdaptiveFeed,
  FeedOnboardingCard,
  ONBOARDING_BRIEF_KV_KEY,
  OPERATOR_READY_KV_KEY,
  parseAdaptiveBlocks,
  parseCardDisplay,
  parseCuratorBinding,
  parsePolicyProposal,
  PolicyProposalBlockView,
  STARTER_FEED_PROMPTS,
  unwrapKvRecord,
  type AdaptiveCardInput,
  type CourierHandshakeRecord,
  type FeedOnboardingBrief,
  type FeedOperatorStatus,
  type FeedPolicyV1,
} from "./index";

const actualSheet = { ...(await import("@/components/ui/responsive-sheet")) };
afterAll(() => { mock.module("@/components/ui/responsive-sheet", () => actualSheet); });
mock.module("@/components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode }) =>
    props.open
      ? <div role="dialog"><h2>{props.title}</h2>{props.description && <p>{props.description}</p>}{props.children}<div>{props.footer}</div></div>
      : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));

const { FeedOnboardingSheet } = await import("./FeedOnboardingSheet");
const { TuneFeedSheet } = await import("./TuneFeedSheet");

let restoreDom: (() => void) | undefined;
const mounted: Array<{ root: Root; host: HTMLElement }> = [];

async function mount(element: ReactElement): Promise<HTMLElement> {
  restoreDom ??= installDom();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(element);
  });
  return host;
}

afterEach(async () => {
  while (mounted.length) {
    const { root, host } = mounted.pop()!;
    await act(async () => {
      root.unmount();
    });
    host.remove();
  }
  restoreDom?.();
  restoreDom = undefined;
});

describe("quiet-window allowlist semantics", () => {
  test("compileFeedPromptLocal marks evening and night as quiet for Sam's daily rhythm", () => {
    const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const byId = Object.fromEntries(policy.windows.map((w) => [w.id, w]));
    expect(byId.morning?.mode).toBeUndefined();
    expect(byId.workday?.mode).toBeUndefined();
    expect(byId.evening?.mode).toBe("quiet");
    expect(byId.night?.mode).toBe("quiet");
  });

  test("quiet night window holds untagged work approvals and updates in Later today, allowing only P0/sev1 and wind-down", () => {
    const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const nowMs = Date.parse("2026-12-06T21:00:00Z"); // evening/night UTC; override to night explicitly
    const cards: AdaptiveCardInput<string>[] = [
      {
        key: "work-approval",
        sourceId: "roci-approvals",
        kind: "decision",
        createdAt: "2026-12-06T20:00:00Z",
        urgency: 3,
        priority: 1,
        needsResponse: true,
        seen: false,
        item: "Router draft approval (P1)",
      },
      {
        key: "work-update",
        sourceId: "roci-board",
        kind: "update",
        createdAt: "2026-12-06T20:10:00Z",
        urgency: 2,
        needsResponse: false,
        seen: false,
        item: "Daily 24h eng report",
      },
      {
        key: "p0-outage",
        sourceId: "mike-ops",
        kind: "incident",
        createdAt: "2026-12-06T20:30:00Z",
        urgency: 5,
        priority: 0,
        severity: "sev1",
        needsResponse: true,
        seen: false,
        item: "Prod node outage (P0)",
      },
      {
        key: "winddown",
        sourceId: "curator",
        kind: "update",
        createdAt: "2026-12-06T18:00:00Z",
        urgency: 1,
        needsResponse: false,
        seen: false,
        display: { windows: ["evening", "night"], topic: "meditation", slot: "meditation" },
        item: "Evening wind-down & meditation",
      },
    ];

    const res = evaluateAdaptiveFeed(cards, policy, nowMs, { windowOverride: "night" });
    expect(res.active.map((r) => r.key)).toEqual(["p0-outage", "winddown"]);
    expect(res.active[1]?.curated).toBe(true);
    expect(res.laterToday.map((r) => r.key).sort()).toEqual(["work-approval", "work-update"]);
    expect(res.laterToday[0]?.reason).toContain("Quiet night");
  });

  test("negative-boost suppression rules (e.g. boost: -100) hold work cards in Later today instead of bypassing quiet mode", () => {
    const base = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const policy: FeedPolicyV1 = {
      ...base,
      windowRules: {
        ...base.windowRules,
        evening: [
          ...base.windowRules.evening,
          {
            id: "evening-work-quiet",
            label: "Work stays out (P0 breaks through)",
            match: { sourceIds: ["roci-approvals", "roci-board"] },
            boost: -100,
          },
        ],
      },
    };
    const cards: AdaptiveCardInput<string>[] = [
      { key: "work-p1", item: "work-p1", sourceId: "roci-approvals", kind: "ask", createdAt: "2026-12-06T20:00:00Z", needsResponse: true, priority: 1 },
      { key: "work-p0", item: "work-p0", sourceId: "roci-board", kind: "incident", createdAt: "2026-12-06T20:05:00Z", needsResponse: true, priority: 0, severity: "sev1" },
      { key: "med", item: "med", sourceId: "sugiyama", kind: "update", createdAt: "2026-12-06T20:10:00Z", needsResponse: false, display: { windows: ["evening", "night"], topic: "meditation", slot: "meditation" } },
    ];
    const result = evaluateAdaptiveFeed(cards, policy, Date.parse("2026-12-06T21:00:00Z"), { windowOverride: "evening" });
    expect(result.active.map((r) => r.key)).toEqual(["work-p0", "med"]);
    expect(result.laterToday.map((r) => r.key)).toEqual(["work-p1"]);
    expect(result.laterToday[0]?.reason).toContain("Work stays out");
  });
});

describe("preview sample slots and built-in calm floor", () => {
  test("buildPreviewSampleCards fills uncovered slots and omits already-covered ones", () => {
    const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const samplesEmpty = buildPreviewSampleCards(policy, "morning", []);
    expect(samplesEmpty.map((s) => s.slotId)).toContain("meetings");
    expect(samplesEmpty.map((s) => s.slotId)).toContain("health-morning");
    expect(samplesEmpty.map((s) => s.slotId)).toContain("overnight-agents");
    expect(samplesEmpty.map((s) => s.slotId)).toContain("book-reflection");
    expect(samplesEmpty.every((s) => s.badge === "Preview sample")).toBe(true);

    const samplesWithGeneKeys = buildPreviewSampleCards(policy, "morning", [
      { display: { slot: "reflection", topic: "gene-keys" }, blockTypes: ["carousel"] },
    ]);
    expect(samplesWithGeneKeys.some((s) => s.slotId === "book-reflection")).toBe(false);
    expect(samplesWithGeneKeys.some((s) => s.slotId === "meetings")).toBe(true);
  });

  test("buildCalmFloorCard returns a functional meditation timer in night when none exists, and null when Curator already published one", () => {
    const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const floor = buildCalmFloorCard(policy, "night", [], "2026-12-06");
    expect(floor).not.toBeNull();
    expect(floor!.blocks[0]?.type).toBe("timer");

    const suppressed = buildCalmFloorCard(
      policy,
      "night",
      [{ display: { slot: "meditation", topic: "meditation" }, blockTypes: ["timer"] }],
      "2026-12-06",
    );
    expect(suppressed).toBeNull();
  });
});

describe("policyProposal cards", () => {
  test("parsePolicyProposal validates payload.policyProposal and PolicyProposalBlockView previews & applies", async () => {
    const proposed = compileFeedPromptLocal("Keep evenings quiet with a 10m meditation timer and morning meetings");
    const parsed = parsePolicyProposal({
      policyProposal: {
        policy: proposed,
        summary: "Holds work approvals after 17:30 and adds morning meetings.",
        promptText: "Keep evenings quiet",
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.policy.name).toBe(proposed.name);
    expect(parsePolicyProposal({ policyProposal: { invalid: true } })).toBeNull();

    const onPreview = mock(() => {});
    const onApply = mock(async () => {});
    const host = await mount(
      <PolicyProposalBlockView
        proposal={parsed!}
        currentPolicy={null}
        onPreview={onPreview}
        onApply={onApply}
      />,
    );

    expect(host.textContent).toContain("Feed algorithm proposal");
    expect(host.textContent).toContain("Holds work approvals after 17:30");

    const previewBtn = host.querySelector<HTMLButtonElement>("[data-preview-policy-proposal-btn]")!;
    await act(async () => { previewBtn.click(); });
    expect(onPreview).toHaveBeenCalledTimes(1);

    const applyBtn = host.querySelector<HTMLButtonElement>("[data-apply-policy-proposal-btn]")!;
    await act(async () => { applyBtn.click(); });
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Applied");
  });
});

describe("guided agent onboarding flow", () => {
  test("buildAgentOnboardingPrompt includes TinyCloud readiness flag, brief read, policyProposal, and First Edition runbook", () => {
    const prompt = buildAgentOnboardingPrompt({
      roles: ["tuner", "curator"],
      policy: compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt),
    });
    expect(prompt).toContain(OPERATOR_READY_KV_KEY);
    expect(prompt).toContain(ONBOARDING_BRIEF_KV_KEY);
    expect(prompt).toContain("payload.policyProposal");
    expect(prompt).toContain("First Edition");
  });

  test("FeedOnboardingCard offers turnkey routines, Private Assistant, outside agent setup, and dismiss", async () => {
    const onStart = mock(() => {});
    const onPrivate = mock(() => {});
    const onDismiss = mock(() => {});
    const host = await mount(
      <FeedOnboardingCard
        cardCount={8}
        onStartAgentOnboarding={onStart}
        onUsePrivateAgent={onPrivate}
        onDismiss={onDismiss}
      />,
    );
    expect(host.textContent).toContain("Pick a few routines for your Private Assistant.");
    expect(host.textContent).toContain("8 waiting updates");

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-open-onboarding-btn]")!.click();
    });
    expect(onStart).toHaveBeenCalledTimes(1);

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-use-private-agent-btn]")!.click();
    });
    expect(onPrivate).toHaveBeenCalledTimes(1);
  });

  test("FeedOnboardingSheet lets user advance immediately, detects live agent readiness, and sends ideal-feed brief", async () => {
    let agentReady = false;
    const onCheckOperatorReady = mock(async (): Promise<FeedOperatorStatus | null> =>
      agentReady
        ? {
            agentId: "curator",
            ready: true,
            label: "Luo Ji",
            peerHandle: "luo-ji",
            roles: ["tuner", "curator"],
            updatedAt: "2026-12-06T20:20:00Z",
          }
        : null,
    );
    const savedPolicies: Array<{ policy: FeedPolicyV1; promptText: string }> = [];
    const sentBriefs: FeedOnboardingBrief[] = [];
    const emptyPeersApi: CourierPeersApi = {
      async listPeers() { return { peers: [] }; },
      async pairPeer() { throw new Error("unused"); },
      async unpairPeer() {},
    };

    const host = await mount(
      <FeedOnboardingSheet
        open
        onOpenChange={() => {}}
        initialMode="courier_peer"
        initialStep="connect"
        policy={null}
        courierPeersApi={emptyPeersApi}
        onCheckOperatorReady={onCheckOperatorReady}
        onSavePolicy={async (policy, promptText) => {
          savedPolicies.push({ policy, promptText });
        }}
        onSendOnboardingBrief={async (brief) => {
          sentBriefs.push(brief);
        }}
      />,
    );

    // Step 1 shows prompt + pending live status bar at bottom.
    expect(host.querySelector("[data-onboarding-step='connect']")).toBeTruthy();
    expect(host.querySelector("[data-operator-status-bar]")?.textContent).toContain("Waiting for your agent to connect");

    // Advance immediately without waiting for the agent.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-onboarding-next-btn]")!.click();
    });
    expect(host.querySelector("[data-onboarding-step='describe']")).toBeTruthy();

    // Pick a starter rhythm and send while agent is connecting.
    const starterBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Morning briefing & quiet evenings"),
    )!;
    await act(async () => { starterBtn.click(); });

    // Simulate agent setting its readiness flag before user hits Send.
    agentReady = true;

    const sendBtn = host.querySelector<HTMLButtonElement>("[data-onboarding-send-btn]")!;
    await act(async () => { sendBtn.click(); });

    expect(savedPolicies.length).toBe(1);
    expect(savedPolicies[0]!.policy.windows.find((w) => w.id === "night")?.mode).toBe("quiet");
    expect(sentBriefs.length).toBe(1);
    expect(sentBriefs[0]!.targetMode).toBe("courier_peer");
    expect(host.querySelector("[data-onboarding-step='done']")).toBeTruthy();
  });

  test("normalizeCourierPairArtifact accepts normal URLs, JSON, and base64/base64url-encoded pair codes", () => {
    const rawUrl = "https://courier.tinycloud.xyz/pair?token=abc123&peer=sugiyama";
    const b64 = Buffer.from(rawUrl, "utf8").toString("base64");
    const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(normalizeCourierPairArtifact(rawUrl)).toBe(rawUrl);
    expect(normalizeCourierPairArtifact(b64)).toBe(rawUrl);
    expect(normalizeCourierPairArtifact(`\`${b64url}\``)).toBe(rawUrl);

    const jsonArtifact = JSON.stringify({ v: 1, peer: "sugiyama", token: "xyz" });
    const b64Json = Buffer.from(jsonArtifact, "utf8").toString("base64");
    expect(normalizeCourierPairArtifact(b64Json)).toBe(jsonArtifact);

    // Native opaque tokens remain untouched.
    expect(normalizeCourierPairArtifact("opaque-native-token-123456")).toBe("opaque-native-token-123456");
  });

  test("unwrapKvRecord decodes nested SDK { data: jsonString, metadata } responses", () => {
    const nested = {
      data: '{"ready":true,"agentId":"sugiyama","label":"Sugiyama","roles":["tuner","curator"]}',
      metadata: { contentType: "text/plain;charset=UTF-8" },
    };
    const rec = unwrapKvRecord(nested);
    expect(rec?.ready).toBe(true);
    expect(rec?.label).toBe("Sugiyama");
  });

  test("FeedOnboardingSheet auto-pairs via TinyCloud pairArtifact and hides manual pair box when Courier is 404", async () => {
    const rawUrl = "https://courier.tinycloud.xyz/pair?token=sugiyama-1";
    const encodedPair = Buffer.from(rawUrl, "utf8").toString("base64");
    const handshakes: CourierHandshakeRecord[] = [];
    const synced = mock(async () => {});
    const pairPeer = mock(async (req: { artifact: string }) => ({
      pending: true as const,
      handle: "sugiyama",
      acceptArtifact: "accept-xyz",
      pendingExpiresAt: Date.now() + 60_000,
      seenArtifact: req.artifact,
    }));
    const peersApi: CourierPeersApi = {
      async listPeers() { return { peers: [] }; },
      pairPeer,
      async unpairPeer() {},
    };

    const host = await mount(
      <FeedOnboardingSheet
        open
        onOpenChange={() => {}}
        initialMode="courier_peer"
        initialStep="describe"
        policy={null}
        courierPeersApi={peersApi}
        onCheckOperatorReady={async () => ({
          agentId: "sugiyama",
          ready: true,
          label: "Sugiyama",
          pairArtifact: encodedPair,
          updatedAt: "2026-12-06T21:40:00Z",
        })}
        onSaveCourierHandshake={async (rec) => { handshakes.push(rec); }}
        onSyncBriefToAgents={synced}
        onSavePolicy={async () => {}}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(host.querySelector("[data-operator-status-bar]")?.textContent).toContain("Agent connected · Sugiyama");
    expect(pairPeer).toHaveBeenCalledTimes(1);
    expect(handshakes.length).toBe(1);
    expect(handshakes[0]?.phase).toBe("accept");
    expect(handshakes[0]?.acceptArtifact).toBe("accept-xyz");
    expect(synced).toHaveBeenCalledTimes(1);
    expect(buildAgentOnboardingPrompt({ roles: ["tuner", "curator"], policy: compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt) })).toContain(COURIER_HANDSHAKE_KV_KEY);

    // When Courier returns 404 (BotsRouteMissing), no broken/empty manual pair box is shown.
    const missingPeersApi: CourierPeersApi = {
      async listPeers() { throw new BotsRouteMissing(); },
      async pairPeer() { throw new BotsRouteMissing(); },
      async unpairPeer() { throw new BotsRouteMissing(); },
    };
    const host2 = await mount(
      <FeedOnboardingSheet
        open
        onOpenChange={() => {}}
        initialMode="courier_peer"
        initialStep="describe"
        policy={null}
        courierPeersApi={missingPeersApi}
        onCheckOperatorReady={async () => null}
        onSavePolicy={async () => {}}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(host2.textContent).not.toContain("Paste pair code");
    expect(host2.textContent).toContain("Listening in TinyCloud");
  });

  test("parseCardDisplay / parseAdaptiveBlocks / parsePolicyProposal memoize immutable payloads and preserve TinyCloud agentId curator bindings", () => {
    const proposalPolicy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    const payload = {
      display: { windows: ["evening"], topic: "meditation", slot: "meditation" },
      blocks: [
        { type: "timer", id: "winddown", label: "Wind down", durationSec: 600, style: "meditation" },
      ],
      policyProposal: { policy: proposalPolicy, summary: "Quiet evenings" },
    };

    expect(parseCardDisplay(payload)).toBe(parseCardDisplay(payload));
    expect(parseAdaptiveBlocks(payload)).toBe(parseAdaptiveBlocks(payload));
    expect(parsePolicyProposal(payload)).toBe(parsePolicyProposal(payload));

    const samples = buildPreviewSampleCards(proposalPolicy, "morning", []);
    expect(samples.length).toBeGreaterThan(0);
    expect(samples[0]!.payload.blocks).toBe(samples[0]!.blocks);

    const calm = buildCalmFloorCard(proposalPolicy, "evening", [], "2026-12-06");
    expect(calm?.payload.blocks).toBe(calm?.blocks);

    expect(parseCuratorBinding({ mode: "courier_peer", agentId: "curator", agentLabel: "Sugiyama", roles: ["tuner", "curator"] })).toEqual({
      mode: "courier_peer",
      agentId: "curator",
      agentLabel: "Sugiyama",
      roles: ["tuner", "curator"],
    });
    expect(parseCuratorBinding({ mode: "courier_peer" })).toBeUndefined();
    expect(parseCuratorBinding({ mode: "courier_peer", peerHandle: "bad handle!" })).toBeUndefined();
  });

  test("FeedOnboardingSheet hides raw onboarding prompt text by default behind Copy + Show message and saves agentId on policy", async () => {
    const savedPolicies: FeedPolicyV1[] = [];
    const copied: string[] = [];

    const host = await mount(
      <FeedOnboardingSheet
        open
        onOpenChange={() => {}}
        initialMode="courier_peer"
        initialStep="connect"
        policy={null}
        onCheckOperatorReady={async () => ({
          agentId: "curator",
          ready: true,
          label: "Sugiyama",
          roles: ["tuner", "curator"],
          updatedAt: "2026-12-06T21:40:00Z",
        })}
        onSavePolicy={async (nextPolicy) => { savedPolicies.push(nextPolicy); }}
      />,
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { copied.push(text); } },
    });
    await act(async () => { await Promise.resolve(); });

    // Prompt textarea is hidden by default; only Copy onboarding message + Show message are visible.
    expect(host.querySelector("textarea")).toBeNull();
    const copyBtn = host.querySelector<HTMLButtonElement>("[data-onboarding-copy-prompt]")!;
    expect(copyBtn.textContent).toContain("Copy onboarding message");
    await act(async () => { copyBtn.click(); });
    expect(copied[0]).toContain("TinyCloud One Feed Agent");

    const toggleBtn = host.querySelector<HTMLButtonElement>("[data-toggle-onboarding-text]")!;
    expect(toggleBtn.textContent).toBe("Show message");
    await act(async () => { toggleBtn.click(); });
    expect(host.querySelector("textarea")?.value).toContain("TinyCloud One Feed Agent");

    // Advance to step 2, pick a starter rhythm, and submit: saved policy retains TinyCloud agentId + agentLabel without needing a Courier handle.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-onboarding-next-btn]")!.click();
    });
    const starterBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Quiet evenings")!;
    await act(async () => { starterBtn.click(); });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-onboarding-send-btn]")!.click();
    });

    expect(savedPolicies).toHaveLength(1);
    expect(savedPolicies[0]?.curator?.mode).toBe("courier_peer");
    expect(savedPolicies[0]?.curator?.agentId).toBe("curator");
    expect(savedPolicies[0]?.curator?.agentLabel).toBe("Sugiyama");
  });

  test("TuneFeedSheet opens on Your Agent showing connected TinyCloud operator instead of Private Agent or No agents paired yet", async () => {
    const offlinePeersApi: CourierPeersApi = {
      async listPeers() { throw new BotsRouteMissing(); },
      async pairPeer() { throw new BotsRouteMissing(); },
      async unpairPeer() {},
    };
    const applied: FeedPolicyV1[] = [];

    const host = await mount(
      <TuneFeedSheet
        open
        onOpenChange={() => {}}
        policy={compileFeedPromptLocal("Quiet evenings with 10m meditation")}
        promptText="Quiet evenings with 10m meditation"
        courierPeersApi={offlinePeersApi}
        onCheckOperatorReady={async () => ({
          agentId: "curator",
          ready: true,
          label: "Sugiyama",
          roles: ["tuner", "curator"],
          updatedAt: "2026-12-06T21:40:00Z",
        })}
        onApply={async (nextPolicy) => { applied.push(nextPolicy); }}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Opens directly on Your Agent with Sugiyama connected, NOT Private Agent or "No agents paired yet".
    expect(host.querySelector("[data-curator-mode='courier_peer']")).toBeTruthy();
    expect(host.querySelector("[data-connected-operator]")?.textContent).toContain("Connected · Sugiyama");
    expect(host.textContent).not.toContain("No agents paired yet");
    expect(host.querySelector("[data-agent-onboarding]")).toBeNull();

    // Expanding "Onboard a new agent" hides the prompt textarea until "Show message" is toggled.
    const onboardBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Onboard a new agent")!;
    await act(async () => { onboardBtn.click(); });
    const onboardBox = host.querySelector("[data-agent-onboarding]")!;
    expect(onboardBox.querySelector("textarea")).toBeNull();
    expect(onboardBox.textContent).not.toContain("Paste pair code");
    const showBtn = onboardBox.querySelector<HTMLButtonElement>("[data-toggle-onboarding-text]")!;
    await act(async () => { showBtn.click(); });
    expect(onboardBox.querySelector("textarea")?.value).toContain("TinyCloud One Feed Agent");

    // Applying succeeds cleanly without requiring a Courier peer handle.
    const applyBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Apply feed")!;
    await act(async () => { applyBtn.click(); });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.curator?.agentId).toBe("curator");
    expect(applied[0]?.curator?.agentLabel).toBe("Sugiyama");
  });

  test("FeedOnboardingSheet backs off 3.5s -> 7s -> 15s, pauses when hidden, avoids cascade re-probes, and stops once settled", async () => {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const realNow = Date.now;
    let nowMs = 3_000_000;
    let nextId = 10_000;
    const pendingTimers = new Map<number, { delay: number; fn: () => void }>();
    const scheduledDelays: number[] = [];
    Date.now = () => nowMs;
    globalThis.setTimeout = ((fn: (...args: any[]) => void, delay = 0, ...args: any[]) => {
      if (delay < 500) return realSet(fn, delay, ...args);
      const id = nextId++;
      scheduledDelays.push(delay);
      pendingTimers.set(id, { delay, fn: () => fn(...args) });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    }) as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof globalThis.setTimeout>) => {
      if (typeof id === "number" && pendingTimers.delete(id)) return;
      realClear(id);
    }) as typeof globalThis.clearTimeout;

    let readyChecks = 0;
    let readyNow = false;
    let listPeersCalls = 0;
    let syncCalls = 0;
    const peersApi: CourierPeersApi = {
      listPeers: async () => {
        listPeersCalls++;
        throw new BotsRouteMissing();
      },
      pairPeer: async () => {
        throw new BotsRouteMissing();
      },
      unpairPeer: async () => {},
    };

    try {
      await mount(
        <FeedOnboardingSheet
          open
          onOpenChange={() => {}}
          policy={null}
          courierPeersApi={peersApi}
          onCheckOperatorReady={async () => {
            readyChecks++;
            return readyNow
              ? {
                  agentId: "curator",
                  ready: true,
                  label: "Curator",
                  roles: ["curator"],
                  updatedAt: "2026-12-11T10:00:00Z",
                }
              : null;
          }}
          onSyncBriefToAgents={async () => { syncCalls++; }}
          onSavePolicy={async () => {}}
        />,
      );
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      // Only 1 initial probe fired even though listPeers flipped courierAvailable from null -> false.
      expect(readyChecks).toBe(1);
      expect(listPeersCalls).toBe(1);
      expect(scheduledDelays).toEqual([3_500]);

      const fireNext = async () => {
        const next = pendingTimers.entries().next();
        if (next.done) return;
        const [id, entry] = next.value;
        pendingTimers.delete(id);
        nowMs += entry.delay;
        await act(async () => {
          entry.fn();
          await Promise.resolve();
          await Promise.resolve();
        });
      };

      // Idle probe 2 schedules 7s; Courier remains skipped once known 404.
      await fireNext();
      expect(readyChecks).toBe(2);
      expect(listPeersCalls).toBe(1);
      expect(scheduledDelays).toEqual([3_500, 7_000]);

      // Idle probe 3 schedules 15s cap.
      await fireNext();
      expect(readyChecks).toBe(3);
      expect(scheduledDelays).toEqual([3_500, 7_000, 15_000]);

      // Hiding tab clears pending 15s timer and blocks polling until visible again.
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(pendingTimers.size).toBe(0);

      // Returning visible while ready + synced + courier unavailable triggers catch-up and stops permanently.
      readyNow = true;
      nowMs += 3_500;
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readyChecks).toBe(4);
      expect(syncCalls).toBe(1);
      expect(pendingTimers.size).toBe(0);
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
      Date.now = realNow;
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });
});

describe("TuneFeedSheet quiet-hours and timezone controls", () => {
  test("toggling Quiet night off and clearing a mismatched timezone saves cleanly", async () => {
    const initial = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    initial.timezone = "Asia/Tokyo";
    const applied: Array<{ policy: FeedPolicyV1; promptText: string }> = [];

    const host = await mount(
      <TuneFeedSheet
        open
        onOpenChange={() => {}}
        policy={initial}
        promptText={STARTER_FEED_PROMPTS[0]!.prompt}
        nowMs={Date.parse("2026-12-07T15:00:00Z")}
        onApply={async (policy, promptText) => {
          applied.push({ policy, promptText });
        }}
      />,
    );

    const nightToggle = host.querySelector<HTMLButtonElement>('[data-quiet-toggle="night"]')!;
    expect(nightToggle.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { nightToggle.click(); });
    expect(nightToggle.getAttribute("aria-pressed")).toBe("false");

    const localBtn = host.querySelector<HTMLButtonElement>("[data-tune-use-local-time]");
    if (localBtn) {
      await act(async () => { localBtn.click(); });
    }

    const applyBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Apply feed"),
    )!;
    expect(applyBtn.disabled).toBe(false);
    await act(async () => { applyBtn.click(); });

    expect(applied).toHaveLength(1);
    expect(applied[0]!.policy.windows.find((w) => w.id === "night")?.mode).toBeUndefined();
    if (localBtn) {
      expect(applied[0]!.policy.timezone).toBeUndefined();
    }
  });
});
