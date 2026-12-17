import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { requestDesktopUpdateCheck, type DesktopMenuActionSource, type DesktopMenuState } from "@/lib/desktopMenu";
import { __setUpdateCheckForTests, type UpdateCheckOutcome } from "@/lib/updateCheck";
import { installDom } from "@/test/dom";

// Radix portals do not attach in happy-dom: the dialog's chrome is an inline stand-in. bun's mock.module is
// process-wide: the stand-in keeps every other export, and the real module is put back after.
let actualDialog: typeof import("./ui/dialog") | undefined;
let DesktopMenuHost!: typeof import("./DesktopMenuHost").DesktopMenuHost;

type Kids = { children?: ReactNode };

beforeAll(async () => {
  actualDialog = { ...(await import("./ui/dialog")) };
  mock.module("./ui/dialog", () => ({
    ...actualDialog,
    Dialog: (props: { open: boolean } & Kids) => (props.open ? <div role="dialog">{props.children}</div> : null),
    DialogContent: (props: { "data-testid"?: string } & Kids) => <div data-testid={props["data-testid"]}>{props.children}</div>,
    DialogHeader: (props: Kids) => <div>{props.children}</div>,
    DialogTitle: (props: Kids) => <h2>{props.children}</h2>,
    DialogDescription: (props: Kids) => <p>{props.children}</p>,
    DialogFooter: (props: Kids) => <div>{props.children}</div>,
  }));
  ({ DesktopMenuHost } = await import("./DesktopMenuHost"));
});

afterAll(() => {
  if (actualDialog) mock.module("./ui/dialog", () => actualDialog);
});

let restoreDom: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  __setUpdateCheckForTests(null);
  restoreDom?.();
  restoreDom = undefined;
});

const ALL: DesktopMenuState = { settings: true, newChat: true, newRecording: true, helpInApp: true };
const NONE: DesktopMenuState = { settings: false, newChat: false, newRecording: false, helpInApp: false };

const settle = () => act(async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
});

async function mountHost(menuState: DesktopMenuState) {
  restoreDom = installDom();
  let listener: ((payload: unknown) => void) | null = null;
  let nextId = 0;
  const source: DesktopMenuActionSource = {
    async listen(handler) {
      listener = handler;
      return () => { listener = null; };
    },
    async take() { return null; },
  };
  const calls: string[] = [];
  const synced: DesktopMenuState[] = [];
  const sync = async (next: DesktopMenuState) => { synced.push(next); };
  const checks: ((outcome: UpdateCheckOutcome) => void)[] = [];
  __setUpdateCheckForTests({ check: () => new Promise((resolve) => { checks.push(resolve); }) });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = async (state: DesktopMenuState) => {
    await act(async () => {
      root!.render(<DesktopMenuHost menuState={state} actionSource={source}
        sync={sync}
        onOpenSettings={() => calls.push("settings")} onOpenNewChat={() => calls.push("new-chat")}
        onOpenHelpInApp={() => calls.push("help")} />);
    });
    await settle();
  };
  await render(menuState);
  const click = async (action: string) => {
    nextId += 1;
    await act(async () => { listener?.({ id: nextId, action }); });
    await settle();
  };
  return { calls, synced, checks, click, render };
}

const dialogCount = () => document.body.querySelectorAll('[data-testid="desktop-update-dialog"]').length;

describe("DesktopMenuHost", () => {
  test("sends the menu state, and again only when it changes", async () => {
    const { synced, render } = await mountHost(NONE);
    expect(synced).toEqual([NONE]);
    await render({ ...NONE });
    expect(synced).toEqual([NONE]);
    await render(ALL);
    expect(synced).toEqual([NONE, ALL]);
  });

  test("routes Settings, New Chat and Help while they lead somewhere", async () => {
    const { calls, click } = await mountHost(ALL);
    await click("settings");
    await click("new-chat");
    await click("help");
    expect(calls).toEqual(["settings", "new-chat", "help"]);
  });

  test("ignores Settings, New Chat and Help that no longer lead anywhere", async () => {
    const { calls, click } = await mountHost(NONE);
    await click("settings");
    await click("new-chat");
    await click("help");
    expect(calls).toEqual([]);
  });

  test("Settings and the menu share one dialog even when Settings opens before the host loads", async () => {
    requestDesktopUpdateCheck();
    const { checks, click } = await mountHost(ALL);
    expect(dialogCount()).toBe(1);
    expect(checks).toHaveLength(1);
    await click("check-updates");
    await act(async () => requestDesktopUpdateCheck());
    expect(dialogCount()).toBe(1);
    expect(checks).toHaveLength(3);
  });

  test("Check for Updates… opens one dialog and checks again each time", async () => {
    const { checks, click } = await mountHost(NONE);
    expect(dialogCount()).toBe(0);
    await click("check-updates");
    expect(dialogCount()).toBe(1);
    expect(checks).toHaveLength(1);
    await click("check-updates");
    expect(dialogCount()).toBe(1);
    expect(checks).toHaveLength(2);
  });
});
