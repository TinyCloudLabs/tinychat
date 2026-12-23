import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PwaPrompts } from "@/components/pwa-prompts";
import { __resetDesktopUpdateForTests, __setDesktopUpdateForTests } from "@/lib/desktopUpdate";
import { PlatformContext, type Platform } from "@/lib/platform";
import { __resetPwaForTests, __setPwaStateForTests } from "@/lib/pwa";
import { __resetPwaPromptVisibilityForTests, getPwaPromptVisibility } from "@/lib/pwaPromptVisibility";
import { setSignedIn } from "@/lib/signedIn";
import { installDom } from "@/test/dom";
import { FloatingPill, FloatingPillHost } from "./FloatingPill";

let root: Root | null = null;
let host: HTMLDivElement;
let restoreDom: () => void;

function reset() {
  __resetDesktopUpdateForTests();
  __resetPwaForTests();
  __resetPwaPromptVisibilityForTests();
  setSignedIn(false);
}

beforeEach(() => {
  restoreDom = installDom();
  reset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  reset();
  restoreDom();
});

async function show(platform: Platform = "web") {
  await act(async () => {
    root!.render(<PlatformContext.Provider value={platform}><PwaPrompts /></PlatformContext.Provider>);
  });
}

const PROMPTS: { name: string; platform: Platform; open: () => void; text: string; action: string; dismiss: string }[] = [
  {
    name: "desktop update",
    platform: "tauri",
    open: () => __setDesktopUpdateForTests({ phase: "ready", version: "0.37.0", recordingBlocked: false }),
    text: "0.37.0 is ready.",
    action: "Restart to update",
    dismiss: "Later",
  },
  {
    name: "web update",
    platform: "web",
    open: () => __setPwaStateForTests({ updateReady: true }),
    text: "New version of TinyCloud One available.",
    action: "Reload",
    dismiss: "Later",
  },
  {
    name: "install",
    platform: "web",
    open: () => {
      setSignedIn(true);
      __setPwaStateForTests({ canInstall: true });
    },
    text: "Install TinyCloud One as an app.",
    action: "Install",
    dismiss: "Not now",
  },
];

/** The classes a shared pill gets, read from the component so this never drifts from it. */
async function sharedClasses() {
  const probe = document.createElement("div");
  const probeRoot = createRoot(probe);
  await act(async () => {
    probeRoot.render(<FloatingPillHost zIndex={50}><FloatingPill variant="action" /></FloatingPillHost>);
  });
  const outer = [...probe.firstElementChild!.classList];
  const inner = [...probe.firstElementChild!.firstElementChild!.classList];
  await act(async () => probeRoot.unmount());
  return { outer, inner };
}

describe("PwaPrompts use the shared floating pill", () => {
  for (const prompt of PROMPTS) {
    test(`${prompt.name}: pill, buttons with names, and gone once dismissed`, async () => {
      await show(prompt.platform);
      expect(host.childElementCount).toBe(0);
      expect(getPwaPromptVisibility()).toBe(false);

      await act(async () => prompt.open());
      expect(getPwaPromptVisibility()).toBe(true);
      const status = host.querySelector('[role="status"]')!;
      expect(status.textContent).toContain(prompt.text);

      const { outer, inner } = await sharedClasses();
      expect([...status.classList]).toEqual(expect.arrayContaining(outer));
      expect([...status.firstElementChild!.classList]).toEqual(expect.arrayContaining(inner));

      const buttons = [...status.querySelectorAll("button")];
      expect(buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual([prompt.action, prompt.dismiss]);
      expect(buttons.every((button) => button.type === "button")).toBe(true);

      await act(async () => buttons[1]!.click());
      expect(host.childElementCount).toBe(0);
      expect(getPwaPromptVisibility()).toBe(false);
    });
  }

  test("one prompt at a time: the desktop update first, then the web update, then the install offer", async () => {
    await show("tauri");
    await act(async () => PROMPTS.forEach((prompt) => prompt.open()));
    for (const prompt of PROMPTS) {
      expect(host.querySelectorAll('[role="status"]').length).toBe(1);
      expect(host.textContent).toContain(prompt.text);
      await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${prompt.dismiss}"]`)!.click());
    }
    expect(host.childElementCount).toBe(0);
  });

  test("nobody knows once the prompts are gone from the page", async () => {
    await show();
    expect(getPwaPromptVisibility()).toBe(false);
    await act(async () => root!.unmount());
    root = null;
    expect(getPwaPromptVisibility()).toBeNull();
  });
});

test("page content makes room for an open pill, and takes the room back when it closes", async () => {
  const measured: { element: Element; run: () => void }[] = [];
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      measured.push({ element, run: () => this.callback([], this as unknown as ResizeObserver) });
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  const page = document.documentElement;
  const measure = (height: number) => {
    const { element, run } = measured.at(-1)!;
    Object.defineProperty(element, "offsetHeight", { configurable: true, value: height });
    run();
  };
  try {
    await act(async () => { root!.render(<FloatingPillHost><FloatingPill>Notice</FloatingPill></FloatingPillHost>); });
    expect(measured).toHaveLength(0);

    await act(async () => { root!.render(<FloatingPillHost clearsContent><FloatingPill>Offer</FloatingPill></FloatingPillHost>); });
    measure(48);
    expect(page.style.getPropertyValue("--tc-prompt-clearance")).toBe("calc(48px + 0.875rem)");
    expect(page.hasAttribute("data-floating-pill")).toBe(true);

    // The keyboard hides the pill.
    measure(0);
    expect(page.style.getPropertyValue("--tc-prompt-clearance")).toBe("0px");
    expect(page.hasAttribute("data-floating-pill")).toBe(false);

    measure(48);
    await act(async () => { root!.render(null); });
    expect(page.style.getPropertyValue("--tc-prompt-clearance")).toBe("");
    expect(page.hasAttribute("data-floating-pill")).toBe(false);
  } finally {
    globalThis.ResizeObserver = original;
  }
});
