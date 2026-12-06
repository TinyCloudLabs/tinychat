import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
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

  const starter = findButton(host, "Daily rhythm & Gene Keys")!;
  await act(async () => { starter.click(); });

  const previewBtn = findButton(host, "Preview changes")!;
  await act(async () => { previewBtn.click(); });

  expect(host.textContent).toContain("Proposed changes");
  expect(host.textContent).toContain("Gene Keys");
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
