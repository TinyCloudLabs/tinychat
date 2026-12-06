import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { createTauriDesktopCaptureExtras } from "@/lib/voiceNotes/desktop/tauriDesktopCaptureExtras";
import type { DesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import { readCallPromptState } from "@/lib/voiceNotes/callSettingsState";
import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { CaptureSettings } from "./CaptureSettings";

// "Stop when a call ends" in the ⚙︎ popover: under Automatic stop beside "Stop after a set time", shown only when the
// Mac answers a `stopOnEnd`, and independent of "Offer to record when a call starts".

const noInputs = {
  list: async () => ({ inputs: [], selectedId: null, activeId: null }),
  select: async () => {},
  subscribe: () => () => {},
};

let root: Root | null = null;
let restoreDom: (() => void) | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  restoreDom?.();
  restoreDom = null;
});

const settle = (ms = 20) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

async function mount(extras: DesktopCaptureExtras, variant: "app" | "microphone-only" = "app") {
  restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<CaptureSettings variant={variant} inputs={noInputs} extras={extras} defaultOpen />));
  await settle();
  const find = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  return { host, toggle: () => find("switch-call-end-stop"), offer: () => find("switch-call-prompt") };
}

async function open(options: FakeDesktopCaptureExtrasOptions) {
  const fake = createFakeDesktopCaptureExtras(options);
  return { fake, ...(await mount(fake.extras)) };
}

describe("readCallPromptState, stopOnEnd", () => {
  test("kept only when it is a boolean", () => {
    expect(readCallPromptState({ enabled: true, supported: true, stopOnEnd: false })).toEqual({ enabled: true, supported: true, stopOnEnd: false });
    expect(readCallPromptState({ enabled: true, supported: true })).toEqual({ enabled: true, supported: true });
    expect(readCallPromptState({ enabled: true, supported: true, stopOnEnd: "yes" })).toEqual({ enabled: true, supported: true });
  });
});

describe("CaptureSettings, stop when a call ends", () => {
  test("under Automatic stop, after Stop after a set time, with its label and description, on as the Mac says", async () => {
    const { toggle, host } = await open({ callPrompt: { stopOnEnd: true } });
    const row = toggle();
    expect(row?.getAttribute("role")).toBe("switch");
    expect(row?.getAttribute("aria-checked")).toBe("true");
    const doc = host.ownerDocument;
    expect(doc.getElementById(row!.getAttribute("aria-labelledby")!)?.textContent).toBe("Stop when a call ends");
    expect(doc.getElementById(row!.getAttribute("aria-describedby")!)?.textContent)
      .toBe("Stops recording shortly after your call ends, with a 20-second chance to keep going.");
    const section = host.querySelector('[data-testid="settings-stop-after"]')!;
    const switches = [...section.querySelectorAll('[role="switch"]')].map((s) => s.getAttribute("data-testid"));
    expect(switches).toEqual(["switch-auto-stop", "switch-call-end-stop"]);
    expect(section.querySelector("h3")?.textContent).toBe("Automatic stop");
  });

  test("independent of the offer: off offer, on stop; and the other way round", async () => {
    const first = await open({ callPrompt: { enabled: false, stopOnEnd: true } });
    expect(first.offer()?.getAttribute("aria-checked")).toBe("false");
    expect(first.toggle()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => first.toggle()!.click());
    await settle();
    expect(first.fake.calls).toContain("callPrompt.setStopOnEnd:false");
    expect(first.fake.calls.filter((call) => call.startsWith("callPrompt.set:"))).toEqual([]);
    expect(first.toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(first.offer()?.getAttribute("aria-checked")).toBe("false");
  });

  test("turning the offer off leaves it as it was", async () => {
    const { fake, toggle, offer } = await open({ callPrompt: { stopOnEnd: true } });
    await act(async () => offer()!.click());
    await settle();
    expect(fake.calls).toContain("callPrompt.set:false");
    expect(fake.calls.filter((call) => call.startsWith("callPrompt.setStopOnEnd"))).toEqual([]);
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  test("hidden when the Mac does not answer it (an older build)", async () => {
    expect((await open({ callPrompt: {} })).toggle()).toBeNull();
  });

  test("hidden off macOS", async () => {
    expect((await open({ callPrompt: { supported: false, stopOnEnd: true } })).toggle()).toBeNull();
  });

  test("hidden in the web layout", async () => {
    const fake = createFakeDesktopCaptureExtras({ callPrompt: { stopOnEnd: true } });
    const view = await mount(fake.extras, "microphone-only");
    expect(view.toggle()).toBeNull();
    expect(fake.calls.filter((call) => call.startsWith("callPrompt"))).toEqual([]);
  });

  test("a failed change shows an error, keeps the value and re-enables the switch", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { fake, toggle, host } = await open({ callPrompt: { stopOnEnd: true } });
      fake.failNext("callPrompt.setStopOnEnd", "watcher stopped");
      await act(async () => toggle()!.click());
      await settle();
      expect(toggle()?.getAttribute("aria-checked")).toBe("true");
      expect(toggle()?.hasAttribute("disabled")).toBe(false);
      expect(host.textContent).toContain("Could not change this setting");
    } finally {
      errors.mockRestore();
    }
  });

  test("the Tauri extras send stopOnEnd alone to call_prompt_set", async () => {
    const invoked: { command: string; args?: Record<string, unknown> }[] = [];
    const extras = createTauriDesktopCaptureExtras({
      invoke: async (command: string, args?: Record<string, unknown>) => { invoked.push({ command, args }); return undefined; },
      listen: async () => () => {},
    } as never);
    await extras.callPrompt!.setStopOnEnd!(false);
    expect(invoked).toEqual([{ command: "call_prompt_set", args: { stopOnEnd: false } }]);
  });
});
