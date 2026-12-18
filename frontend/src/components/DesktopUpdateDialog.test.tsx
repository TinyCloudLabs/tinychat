import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { __setUpdateCheckForTests, type UpdateCheckOutcome } from "@/lib/updateCheck";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";

// Radix portals do not attach in happy-dom: the dialog's chrome is an inline stand-in; the dialog's own content is
// real. bun's mock.module is process-wide: the stand-in keeps every other export, and the real module is put back after.
let actualUpdater: typeof import("@/lib/desktopUpdate") | undefined;
let offer: { version: string } | null = null;
const updateListeners = new Set<() => void>();
const restart = mock(async () => {});
async function notifyOffer(next: typeof offer) {
  await act(async () => {
    offer = next;
    for (const listener of updateListeners) listener();
  });
}

let actualDialog: typeof import("./ui/dialog") | undefined;
let CHECK_TIMEOUT_MS!: typeof import("./DesktopUpdateDialog").CHECK_TIMEOUT_MS;
let DesktopUpdateDialog!: typeof import("./DesktopUpdateDialog").DesktopUpdateDialog;

type Kids = { children?: ReactNode };

beforeAll(async () => {
  actualUpdater = { ...(await import("@/lib/desktopUpdate")) };
  mock.module("@/lib/desktopUpdate", () => ({
    ...actualUpdater,
    getDesktopUpdate: () => offer,
    subscribeDesktopUpdate: (listener: () => void) => {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    restartToUpdate: restart,
  }));
  actualDialog = { ...(await import("./ui/dialog")) };
  mock.module("./ui/dialog", () => ({
    ...actualDialog,
    // The stand-in's "dismiss" button is Radix's Escape or outside click: it asks the dialog to close.
    Dialog: (props: { open: boolean; onOpenChange?: (open: boolean) => void } & Kids) => (props.open
      ? <div role="dialog">{props.children}<button type="button" onClick={() => props.onOpenChange?.(false)}>dismiss</button></div>
      : null),
    DialogContent: (props: { "data-testid"?: string } & Kids) => <div data-testid={props["data-testid"]}>{props.children}</div>,
    DialogHeader: (props: Kids) => <div>{props.children}</div>,
    DialogTitle: (props: Kids) => <h2>{props.children}</h2>,
    DialogDescription: (props: Kids) => <p>{props.children}</p>,
    DialogFooter: (props: Kids) => <div>{props.children}</div>,
  }));
  ({ CHECK_TIMEOUT_MS, DesktopUpdateDialog } = await import("./DesktopUpdateDialog"));
});

afterAll(() => {
  if (actualUpdater) mock.module("@/lib/desktopUpdate", () => actualUpdater);
  if (actualDialog) mock.module("./ui/dialog", () => actualDialog);
});

let restoreDom: (() => void) | undefined;
let clock: FakeClock | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  offer = null;
  restart.mockClear();
  __setUpdateCheckForTests(null);
  clock?.restore();
  clock = undefined;
  restoreDom?.();
  restoreDom = undefined;
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The update check and the download page, each answered by the test. */
function fakeUpdates() {
  const checks: Deferred<UpdateCheckOutcome>[] = [];
  const opens: { tag: string; answer: Deferred<void> }[] = [];
  __setUpdateCheckForTests({
    check: () => {
      const answer = deferred<UpdateCheckOutcome>();
      checks.push(answer);
      return answer.promise;
    },
    openRelease: (tag) => {
      const answer = deferred<void>();
      opens.push({ tag, answer });
      return answer.promise;
    },
  });
  return { checks, opens };
}

async function mount() {
  restoreDom ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const closes: boolean[] = [];
  let props = { open: true, checkSeq: 1 };
  const render = async (next: Partial<typeof props> = {}) => {
    props = { ...props, ...next };
    await act(async () => {
      root!.render(<DesktopUpdateDialog open={props.open} checkSeq={props.checkSeq}
        onOpenChange={(open) => { closes.push(open); void render({ open }); }} />);
    });
  };
  await render();
  return { closes, render };
}

const settle = () => act(async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
});

function dialogs(): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>('[data-testid="desktop-update-dialog"]')];
}

function dialogText(): string {
  const shown = dialogs();
  expect(shown).toHaveLength(1);
  return shown[0]!.textContent ?? "";
}

function title(): string {
  return dialogs()[0]?.querySelector("h2")?.textContent ?? "";
}

function button(label: string): HTMLButtonElement {
  const found = [...dialogs()[0]!.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`No ${label} button in: ${dialogText()}`);
  return found;
}

function buttonLabels(): string[] {
  return [...dialogs()[0]!.querySelectorAll("button")].map((b) => b.textContent ?? "");
}

async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}

describe("DesktopUpdateDialog", () => {
  test("a verified download remains available from the menu after Later, even offline", async () => {
    const { checks, opens } = fakeUpdates();
    offer = { version: "0.31.0" };
    const { render } = await mount();
    expect(title()).toBe("Ready to update");
    expect(dialogText()).toContain("v0.31.0");
    await click("Later");
    expect(restart).not.toHaveBeenCalled();
    await render({ open: true, checkSeq: 2 });
    await click("Restart to update");
    expect(restart).toHaveBeenCalledTimes(1);
    expect(checks).toHaveLength(0);
    expect(opens).toHaveLength(0);
    expect(dialogs()).toHaveLength(0);
  });

  test("a download supersedes a pending check and withdrawing the offer removes restart", async () => {
    const { checks } = fakeUpdates();
    await mount();
    await notifyOffer({ version: "0.31.0" });
    checks[0]!.resolve({ status: "up-to-date" });
    await settle();
    expect(buttonLabels()).toContain("Restart to update");
    await notifyOffer(null);
    expect(buttonLabels()).not.toContain("Restart to update");
    expect(checks).toHaveLength(2);
    expect(restart).not.toHaveBeenCalled();
  });

  test("checking: a title, a quiet spinner and the line, with Close", async () => {
    const { checks } = fakeUpdates();
    const { closes } = await mount();
    expect(checks).toHaveLength(1);
    expect(title()).toBe("Checking for updates…");
    expect(dialogText()).toContain("Checking for a newer version of TinyCloud One.");
    const spinner = dialogs()[0]!.querySelector('[aria-hidden="true"].animate-spin');
    expect(spinner).not.toBeNull();
    expect(spinner!.className).toContain("motion-reduce:animate-none");
    expect(buttonLabels()).toEqual(["Close"]);
    await click("Close");
    expect(closes).toEqual([false]);
    expect(dialogs()).toHaveLength(0);
  });

  test("up to date: the running version, or none when it is unknown", async () => {
    const { checks } = fakeUpdates();
    const { closes, render } = await mount();
    checks[0]!.resolve({ status: "up-to-date", currentVersion: "0.29.0" });
    await settle();
    expect(title()).toBe("You're up to date");
    expect(dialogText()).toContain("TinyCloud One v0.29.0 is up to date on the stable channel. This check excludes beta releases.");
    expect(buttonLabels()).toEqual(["OK"]);
    await click("OK");
    expect(closes).toEqual([false]);

    await render({ open: true, checkSeq: 2 });
    checks[1]!.resolve({ status: "up-to-date" });
    await settle();
    expect(dialogText()).toContain("No newer Mac release was found.");
    expect(dialogText()).not.toMatch(/ v\d/);
  });

  test("the installed beta is identified separately from the stable channel", async () => {
    const { checks } = fakeUpdates();
    await mount();
    checks[0]!.resolve({ status: "up-to-date", currentVersion: "0.30.0-beta.22" });
    await settle();
    expect(dialogText()).toContain("v0.30.0-beta.22 is up to date on the beta channel");
    expect(dialogText()).not.toContain("excludes beta");
  });

  test("update available: both versions, and Open download page opens the page and closes", async () => {
    const { checks, opens } = fakeUpdates();
    const { closes } = await mount();
    checks[0]!.resolve({ status: "available", source: "desktop", version: "0.30.0", tag: "desktop-v0.30.0", currentVersion: "0.29.0" });
    await settle();
    expect(title()).toBe("Update available");
    expect(dialogText()).toContain(
      "TinyCloud One v0.30.0 is available (you're on v0.29.0). Opens the download page in your browser.");
    expect(buttonLabels()).toEqual(["Not Now", "Open download page"]);
    expect(button("Not Now").className).toContain("border");

    await click("Open download page");
    expect(opens.map((open) => open.tag)).toEqual(["desktop-v0.30.0"]);
    expect(button("Open download page").disabled).toBe(true);
    opens[0]!.answer.resolve();
    await settle();
    expect(closes).toEqual([false]);
    expect(dialogs()).toHaveLength(0);
  });

  test("update available without the running version leaves it out", async () => {
    const { checks } = fakeUpdates();
    await mount();
    checks[0]!.resolve({ status: "available", source: "desktop", version: "0.30.0", tag: "desktop-v0.30.0" });
    await settle();
    expect(dialogText()).toContain("TinyCloud One v0.30.0 is available. Opens the download page in your browser.");
  });

  test("Not Now closes without opening anything", async () => {
    const { checks, opens } = fakeUpdates();
    const { closes } = await mount();
    checks[0]!.resolve({ status: "available", source: "desktop", version: "0.30.0", tag: "desktop-v0.30.0" });
    await settle();
    await click("Not Now");
    expect(closes).toEqual([false]);
    expect(opens).toHaveLength(0);
  });

  test("check error: Try Again checks again", async () => {
    const { checks } = fakeUpdates();
    await mount();
    checks[0]!.resolve({ status: "error" });
    await settle();
    expect(title()).toBe("Couldn't check for updates");
    expect(dialogText()).toContain("Check your internet connection and try again.");
    expect(buttonLabels()).toEqual(["Close", "Try Again"]);
    await click("Try Again");
    expect(checks).toHaveLength(2);
    expect(title()).toBe("Checking for updates…");
    checks[1]!.resolve({ status: "up-to-date", currentVersion: "0.29.0" });
    await settle();
    expect(title()).toBe("You're up to date");
  });

  test("a failed check (thrown) is the check error", async () => {
    const { checks } = fakeUpdates();
    await mount();
    checks[0]!.reject(new Error("offline"));
    await settle();
    expect(title()).toBe("Couldn't check for updates");
  });

  test("open-release error: Try Again opens the same release again", async () => {
    const { checks, opens } = fakeUpdates();
    const { closes } = await mount();
    checks[0]!.resolve({ status: "available", source: "desktop", version: "0.30.0", tag: "desktop-v0.30.0", currentVersion: "0.29.0" });
    await settle();
    await click("Open download page");
    opens[0]!.answer.reject(new Error("no browser"));
    await settle();
    expect(title()).toBe("Couldn't open the download page");
    expect(dialogText()).toContain("Check your internet connection and try again.");
    expect(buttonLabels()).toEqual(["Close", "Try Again"]);
    expect(closes).toEqual([]);

    await click("Try Again");
    expect(opens.map((open) => open.tag)).toEqual(["desktop-v0.30.0", "desktop-v0.30.0"]);
    expect(checks).toHaveLength(1);
    opens[1]!.answer.resolve();
    await settle();
    expect(closes).toEqual([false]);
  });

  test("a check with no answer in 10 seconds shows the check error", async () => {
    restoreDom = installDom();
    clock = installFakeClock();
    const { checks } = fakeUpdates();
    await mount();
    expect(CHECK_TIMEOUT_MS).toBe(10_000);
    await clock.advance(CHECK_TIMEOUT_MS - 1);
    await settle();
    expect(title()).toBe("Checking for updates…");
    await clock.advance(1);
    await settle();
    expect(title()).toBe("Couldn't check for updates");
    // The late answer changes nothing.
    checks[0]!.resolve({ status: "up-to-date", currentVersion: "0.29.0" });
    await settle();
    expect(title()).toBe("Couldn't check for updates");
  });

  test("Check for Updates… again while open: one dialog, a fresh check, the old answer dropped", async () => {
    const { checks } = fakeUpdates();
    const { render } = await mount();
    checks[0]!.resolve({ status: "error" });
    await settle();
    expect(title()).toBe("Couldn't check for updates");

    await render({ checkSeq: 2 });
    expect(dialogs()).toHaveLength(1);
    expect(title()).toBe("Checking for updates…");
    await render({ checkSeq: 3 });
    expect(dialogs()).toHaveLength(1);
    expect(checks).toHaveLength(3);

    checks[1]!.resolve({ status: "available", source: "desktop", version: "0.30.0", tag: "desktop-v0.30.0" });
    await settle();
    expect(title()).toBe("Checking for updates…");
    checks[2]!.resolve({ status: "up-to-date", currentVersion: "0.29.0" });
    await settle();
    expect(dialogs()).toHaveLength(1);
    expect(title()).toBe("You're up to date");
  });

  test("Escape or a click outside closes it", async () => {
    fakeUpdates();
    const { closes } = await mount();
    await act(async () => {
      [...document.body.querySelectorAll("button")].find((b) => b.textContent === "dismiss")!.click();
    });
    expect(closes).toEqual([false]);
    expect(dialogs()).toHaveLength(0);
  });

  test("closed: nothing on screen and no check", async () => {
    const { checks } = fakeUpdates();
    const { render } = await mount();
    await render({ open: false });
    expect(dialogs()).toHaveLength(0);
    checks[0]!.resolve({ status: "up-to-date" });
    await settle();
    expect(dialogs()).toHaveLength(0);
    expect(checks).toHaveLength(1);
  });

  test("closing or unmounting mid-check cancels the pending timeout cleanly", async () => {
    restoreDom = installDom();
    clock = installFakeClock();
    const { checks } = fakeUpdates();
    const { render } = await mount();
    expect(title()).toBe("Checking for updates…");

    await render({ open: false });
    expect(dialogs()).toHaveLength(0);
    await clock.advance(CHECK_TIMEOUT_MS + 100);
    await settle();
    expect(dialogs()).toHaveLength(0);

    await render({ open: true, checkSeq: 2 });
    expect(checks).toHaveLength(2);
    await act(async () => root!.unmount());
    root = undefined;
  offer = null;
  restart.mockClear();
    await clock.advance(CHECK_TIMEOUT_MS + 100);
    await settle();
    checks[1]!.resolve({ status: "up-to-date", currentVersion: "0.29.0" });
    await settle();
    expect(dialogs()).toHaveLength(0);
  });
});
