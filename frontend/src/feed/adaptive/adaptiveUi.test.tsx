import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { createDefaultFeedPolicy } from "./parse";
import type { CourierPeersApi } from "@/bots/courier/courierPeersApi";
import type { CourierThreadsApi } from "@/bots/courier/courierThreadsApi";
import { LaterTodayDrawer } from "./LaterTodayDrawer";
import { SeenIndicator } from "./SeenIndicator";
import { compileFeedPromptLocal } from "./compiler";

// Radix portals do not attach in happy-dom: use an inline stand-in for ResponsiveSheet's chrome,
// keeping everything inside TuneFeedSheet real. Restore the real module after this file finishes.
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

const { TuneFeedSheet } = await import("./TuneFeedSheet");

let restore: (() => void) | undefined;
const roots = new Set<{ root: Root; host: HTMLElement }>();

afterEach(async () => {
  for (const { root, host } of roots) {
    await act(async () => root.unmount());
    host.remove();
  }
  roots.clear();
  restore?.();
  restore = undefined;
});

async function mount(node: React.ReactElement) {
  restore ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add({ root, host });
  await act(async () => root.render(node));
  return host;
}

const findButton = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim().includes(label));

test("LaterTodayDrawer expands to reveal held cards and opens one on tap", async () => {
  const onOpen = mock(() => {});
  const host = await mount(
    <LaterTodayDrawer
      urgentOverride={{ enabled: true, maxPriority: 0, minUrgency: 5, includeSev1: true }}
      items={[
        { key: "k1", title: "Evening wind-down", author: "Curator", reason: "Scheduled for Evening", onOpen },
        { key: "k2", title: "Weekly metrics", author: "Holden", reason: "Held for Workday", onOpen: () => {} },
      ]}
    />,
  );

  expect(host.textContent).toContain("Later today");
  expect(host.querySelector("[aria-label='(2)']")?.textContent).toBe("2");
  expect(host.textContent).toContain("Only P0 urgent alerts break through");
  expect(host.textContent).not.toContain("Evening wind-down");

  const trigger = host.querySelector<HTMLButtonElement>("button[aria-expanded='false']")!;
  await act(async () => { trigger.click(); });
  expect(host.textContent).toContain("Evening wind-down");
  expect(host.textContent).toContain("Scheduled for Evening");

  const itemBtn = findButton(host, "Evening wind-down")!;
  await act(async () => { itemBtn.click(); });
  expect(onOpen).toHaveBeenCalledTimes(1);
});

test("TuneFeedSheet previews compiled rules, shows source status, and applies policy", async () => {
  const onApply = mock(async () => {});
  const onReset = mock(async () => {});
  const host = await mount(
    <TuneFeedSheet
      open
      onOpenChange={() => {}}
      policy={null}
      connectedSources={["gene-keys", "feed-overnight", "meetings"]}
      onApply={onApply}
      onReset={onReset}
    />,
  );

  expect(host.textContent).toContain("Tune your feed");

  const starter = findButton(host, "Morning briefing & quiet evenings")!;
  await act(async () => { starter.click(); });

  const previewBtn = findButton(host, "Preview changes")!;
  await act(async () => { previewBtn.click(); });

  expect(host.textContent).toContain("Proposed changes");
  expect(host.textContent).toContain("Meetings & transcripts");
  expect(host.textContent).toContain("Connected");
  expect(host.textContent).toContain("Needs setup");

  const applyBtn = findButton(host, "Apply feed")!;
  await act(async () => { applyBtn.click(); });
  expect(onApply).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Feed preferences updated.");
});

test("TuneFeedSheet supports Reset to default when a policy is active", async () => {
  const onReset = mock(async () => {});
  const existing = compileFeedPromptLocal("Morning meetings and Gene Keys");
  const host = await mount(
    <TuneFeedSheet
      open
      onOpenChange={() => {}}
      policy={existing}
      onApply={async () => {}}
      onReset={onReset}
    />,
  );

  const resetBtn = findButton(host, "Reset to default")!;
  await act(async () => { resetBtn.click(); });
  expect(onReset).toHaveBeenCalledTimes(1);
});

test("SeenIndicator renders unseen, animated just-seen, keptByAlgo label, and toggles on click", async () => {
  const onToggle = mock(() => {});
  const host = await mount(<SeenIndicator seen={false} onToggle={onToggle} />);
  const unseenBtn = host.querySelector<HTMLButtonElement>("button[data-seen-indicator='unseen']")!;
  expect(unseenBtn).toBeTruthy();
  expect(unseenBtn.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { unseenBtn.click(); });
  expect(onToggle).toHaveBeenCalledTimes(1);

  const seenHost = await mount(<SeenIndicator seen justSeen keptByAlgo onToggle={onToggle} />);
  const seenBtn = seenHost.querySelector<HTMLButtonElement>("button[data-seen-indicator='just-seen']")!;
  expect(seenBtn).toBeTruthy();
  expect(seenBtn.getAttribute("aria-pressed")).toBe("true");
  expect(seenBtn.getAttribute("aria-label")).toContain("kept in this window by your feed");
  expect(seenHost.querySelector(".af-seen-ripple")).toBeTruthy();
  await act(async () => { seenBtn.click(); });
  expect(onToggle).toHaveBeenCalledTimes(2);
});

test("Seen earlier drawer expands and unmarks a previously seen card", async () => {
  const onOpen = mock(() => {});
  const onUnmark = mock(() => {});
  const host = await mount(
    <LaterTodayDrawer
      variant="seen-earlier"
      title="Seen earlier"
      subtitle="Hidden from your active feed once seen"
      items={[
        {
          key: "seen-1",
          title: "v2.14 deploy summary",
          author: "Release Bot",
          reason: "Seen earlier",
          onOpen,
          trailingControl: <SeenIndicator seen onToggle={onUnmark} />,
        },
      ]}
    />,
  );

  expect(host.querySelector("[data-seen-earlier-drawer]")).toBeTruthy();
  expect(host.textContent).toContain("Seen earlier");
  expect(host.querySelector("[aria-label='(1)']")?.textContent).toBe("1");
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-expanded='false']")!;
  await act(async () => { trigger.click(); });
  expect(host.textContent).toContain("v2.14 deploy summary");

  const unmarkBtn = host.querySelector<HTMLButtonElement>("button[data-seen-indicator='seen']")!;
  await act(async () => { unmarkBtn.click(); });
  expect(onUnmark).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledTimes(0);
});

test("TuneFeedSheet assigns an existing Courier peer as Curator or opens Private Agent tuning chat", async () => {
  const onApply = mock(async () => {});
  const onDiscuss = mock(() => {});
  const peersApi: CourierPeersApi = {
    async listPeers() {
      return {
        peers: [
          {
            handle: "luo-ji",
            peerDid: "did:key:z6MkLuoJi",
            status: "paired",
            pairedAt: Date.now() - 86_400_000,
            delegationExpiresAt: Date.now() + 20 * 86_400_000,
          },
        ],
      };
    },
    async pairPeer() {
      throw new Error("unused");
    },
    async unpairPeer() {},
  };
  const threadsApi: CourierThreadsApi = {
    async list() {
      return [
        {
          id: "a".repeat(64),
          peer: "luo-ji",
          title: "Feed Tuning & Curation",
          updatedAt: Date.now() - 3600_000,
        },
      ];
    },
    async read(id) {
      return { id, peer: "luo-ji", title: "Feed Tuning & Curation", messages: [] };
    },
    async remove() {},
    async unpair() {},
  };

  const host = await mount(
    <TuneFeedSheet
      open
      onOpenChange={() => {}}
      policy={compileFeedPromptLocal("Morning meetings and Gene Keys")}
      promptText="Morning meetings and Gene Keys"
      connectedSources={["gene-keys"]}
      courierPeersApi={peersApi}
      courierThreadsApi={threadsApi}
      onDiscussWithMain={onDiscuss}
      onApply={onApply}
    />,
  );

  // 1. Default mode is Private Agent with direct tuning chat trigger.
  expect(host.querySelector("[data-curator-mode='private_agent']")).toBeTruthy();
  const privateChatBtn = findButton(host, "Start tuning chat with Private Agent")!;
  await act(async () => { privateChatBtn.click(); });
  expect(onDiscuss).toHaveBeenCalledTimes(1);

  // 2. Switch to Your Agent (Courier), pick paired @luo-ji peer, see active tuning thread, and apply.
  const courierTab = findButton(host, "Your Agent (Courier)")!;
  await act(async () => { courierTab.click(); });
  await act(async () => { await Promise.resolve(); });

  expect(host.querySelector("[data-curator-mode='courier_peer']")).toBeTruthy();
  const peerBtn = findButton(host, "@luo-ji")!;
  await act(async () => { peerBtn.click(); });
  expect(host.textContent).toContain("Feed Tuning & Curation");

  const applyBtn = findButton(host, "Apply feed")!;
  await act(async () => { applyBtn.click(); });
  expect(onApply).toHaveBeenCalledTimes(1);
  const savedPolicy = (onApply.mock.calls[0] as unknown[])[0] as { curator?: { mode: string; peerHandle?: string } };
  expect(savedPolicy.curator?.mode).toBe("courier_peer");
  expect(savedPolicy.curator?.peerHandle).toBe("luo-ji");
});

test("TuneFeedSheet picks a manual view window and launches Preview feed", async () => {
  const onPreviewFeed = mock(() => {});
  const onOpenChange = mock(() => {});
  const host = await mount(
    <TuneFeedSheet
      open
      onOpenChange={onOpenChange}
      policy={compileFeedPromptLocal("Morning meetings and evening wind-down")}
      promptText="Morning meetings and evening wind-down"
      nowMs={Date.parse("2026-12-06T08:00:00Z")}
      onPreviewFeed={onPreviewFeed}
      onApply={async () => {}}
    />,
  );

  const eveningChip = host.querySelector<HTMLButtonElement>("[data-preview-window-chip='evening']")!;
  expect(eveningChip).toBeTruthy();
  await act(async () => { eveningChip.click(); });
  expect(eveningChip.getAttribute("aria-pressed")).toBe("true");

  const previewFeedBtn = host.querySelector<HTMLButtonElement>("[data-preview-feed-btn]")!;
  await act(async () => { previewFeedBtn.click(); });

  expect(onPreviewFeed).toHaveBeenCalledTimes(1);
  const arg = (onPreviewFeed.mock.calls[0] as unknown[])[0] as { windowId: string; isDraft: boolean };
  expect(arg.windowId).toBe("evening");
  expect(arg.isDraft).toBe(false);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("TuneFeedSheet shows copy-paste agent onboarding when no Courier agents are paired and supports role splitting", async () => {
  const copiedTexts: string[] = [];
  const emptyPeersApi: CourierPeersApi = {
    async listPeers() { return { peers: [] }; },
    async pairPeer() { throw new Error("unused"); },
    async unpairPeer() {},
  };
  const emptyThreadsApi: CourierThreadsApi = {
    async list() { return []; },
    async read() { throw new Error("unused"); },
    async remove() {},
    async unpair() {},
  };

  const host = await mount(
    <TuneFeedSheet
      open
      onOpenChange={() => {}}
      policy={compileFeedPromptLocal("Morning meetings and Gene Keys")}
      promptText="Morning meetings and Gene Keys"
      courierPeersApi={emptyPeersApi}
      courierThreadsApi={emptyThreadsApi}
      onApply={async () => {}}
    />,
  );

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
      },
    },
  });

  const courierTab = findButton(host, "Your Agent (Courier)")!;
  await act(async () => { courierTab.click(); });
  await act(async () => { await Promise.resolve(); });

  // Empty peers auto-opens the copy-paste onboarding panel with both roles checked by default.
  expect(host.querySelector("[data-agent-onboarding]")).toBeTruthy();
  expect(host.textContent).toContain("No agents paired yet");

  const tunerBox = host.querySelector<HTMLInputElement>("[data-role-checkbox='tuner']")!;
  const curatorBox = host.querySelector<HTMLInputElement>("[data-role-checkbox='curator']")!;
  expect(tunerBox.checked).toBe(true);
  expect(curatorBox.checked).toBe(true);

  const copyBtn = host.querySelector<HTMLButtonElement>("[data-copy-onboarding-btn]")!;
  await act(async () => { copyBtn.click(); });
  expect(copiedTexts[0]).toContain("Algorithm & Tuning + Daily Context Curation");
  expect(copiedTexts[0]).toContain("https://agents.tinycloud.xyz/feed");

  // Unchecking Daily context curation switches to split mode (algorithm agent + more private context agent).
  await act(async () => { curatorBox.click(); });
  expect(tunerBox.checked).toBe(true);
  expect(curatorBox.checked).toBe(false);
  expect(host.querySelector("[data-split-role-panel]")).toBeTruthy();

  await act(async () => { copyBtn.click(); });
  expect(copiedTexts[1]).toContain("Feed Tuner (Algorithm & Tuning only)");
  expect(copiedTexts[1]).toContain("TinyCloud One's Private Agent");

  // Switching the second role to Another Courier agent exposes separate onboarding targets.
  const anotherCourierBtn = findButton(host, "Another Courier agent")!;
  await act(async () => { anotherCourierBtn.click(); });
  const curatorTargetBtn = findButton(host, "Context curation agent")!;
  await act(async () => { curatorTargetBtn.click(); });
  await act(async () => { copyBtn.click(); });
  expect(copiedTexts[2]).toContain("Context Curator (Daily Context Curation only)");
});

test("Learn my order is off until the owner turns it on, says what it uses, and saves at once", async () => {
  const policy = createDefaultFeedPolicy("Sample");
  const onApply = mock(async () => {});
  let saves = async (_on: boolean) => {};
  function Sheet({ saved = true, offered = true }: { saved?: boolean; offered?: boolean }) {
    const [on, setOn] = useState(false);
    const learnOrder = { on, set: async (next: boolean) => { await saves(next); setOn(next); } };
    return <TuneFeedSheet open onOpenChange={() => {}} policy={saved ? policy : null} onApply={onApply} learnOrder={offered ? learnOrder : null} />;
  }
  const host = await mount(<Sheet />);
  const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!;
  expect(document.getElementById(toggle().getAttribute("aria-labelledby")!)!.textContent).toBe("Learn my order");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.getElementById(toggle().getAttribute("aria-describedby")!)!.textContent).toBe("Uses your chat allowance to read each new card once. What it learns stays in your space.");

  saves = async () => { throw new Error("offline"); };
  await act(async () => { toggle().click(); });
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(host.querySelector("[data-learn-order] [role=alert]")!.textContent).toBe("Could not save that. Try again.");

  saves = async () => {};
  await act(async () => { toggle().click(); });
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-learn-order] [role=alert]")).toBeNull();
  expect(onApply).not.toHaveBeenCalled();
  await act(async () => { toggle().click(); });
  expect(toggle().getAttribute("aria-checked")).toBe("false");

  // Nothing to learn from without saved rules, and no switch where the device cannot use the order.
  expect((await mount(<Sheet saved={false} />)).querySelector("[data-learn-order]")).toBeNull();
  expect((await mount(<Sheet offered={false} />)).querySelector("[data-learn-order]")).toBeNull();
});
