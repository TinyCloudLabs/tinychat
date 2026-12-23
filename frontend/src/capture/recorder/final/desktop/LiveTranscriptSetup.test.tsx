import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { registerDesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  createFakeDesktopCaptureExtras,
  type FakeDesktopCaptureExtrasOptions,
} from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import {
  APPLE_SPEECH_MODEL_ID,
  COHERE_2B_MODEL_ID,
  COHERE_NANO_MODEL_ID,
  PARAKEET_110M_MODEL_ID,
} from "@/lib/localTranscriber";
import { installDom } from "@/test/dom";
import { LiveTranscriptSetup, type LiveTranscriptSetupProps } from "./LiveTranscriptSetup";

const REASON = "Live transcripts are unavailable on this device.";

let restore: () => void;
let host: HTMLElement;
let root: Root | null = null;
let errors: ReturnType<typeof spyOn>;

beforeEach(() => {
  restore = installDom();
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await leave();
  registerDesktopCaptureExtras(null);
  errors.mockRestore();
  restore();
});

const mac = (options: FakeDesktopCaptureExtrasOptions = {}) => {
  const fake = createFakeDesktopCaptureExtras({ appleSpeech: true, ...options });
  registerDesktopCaptureExtras(fake.extras);
  return fake;
};
async function open(props: Partial<LiveTranscriptSetupProps> = {}) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(<LiveTranscriptSetup reason={REASON} paused={false} stage={null} {...props} />));
}
async function leave() {
  if (root) await act(async () => root!.unmount());
  root = null;
}
const text = () => host.textContent ?? "";
const state = () => host.querySelector("[data-state]")!.getAttribute("data-state");
const button = () => host.querySelector("button");
const press = () => act(async () => button()!.click());
const bar = () => host.querySelector('[role="progressbar"]');
const count = (calls: string[], call: string) => calls.filter((c) => c === call).length;
const DOWNLOAD = `models.download:${COHERE_NANO_MODEL_ID}`;
const MODEL = COHERE_NANO_MODEL_ID;

describe("LiveTranscriptSetup", () => {
  test("not downloaded: one big button, no model names, and the recording goes on", async () => {
    mac();
    await open();
    expect(button()!.textContent).toBe("Download live transcript");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    expect(text()).toContain("Your recording continues while it downloads.");
    expect(text()).not.toMatch(/model|Apple|settings/i);
    await open({ paused: true });
    expect(text()).toContain("You can resume your recording while it downloads.");
  });

  test("downloading: the bar follows progress, then the live transcript is ready", async () => {
    const fake = mac();
    await open({ onStart: () => {} });
    button()!.focus();
    await press();
    expect(count(fake.calls, DOWNLOAD)).toBe(1);
    expect(bar()!.getAttribute("aria-valuenow")).toBe("0");
    expect(document.activeElement).toBe(bar());
    await act(async () => fake.emitProgress(MODEL, 0.42));
    expect(bar()!.getAttribute("aria-valuenow")).toBe("42");
    expect(bar()!.getAttribute("aria-valuemin")).toBe("0");
    expect(bar()!.getAttribute("aria-valuemax")).toBe("100");
    expect(bar()!.getAttribute("aria-label")).toBe("Downloading live transcript");
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Downloading live transcript");
    await act(async () => fake.finishDownload(MODEL));
    expect(state()).toBe("ready");
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Live transcript is ready");
    expect(document.activeElement).toBe(button());
  });

  test("two clicks before the view redraws start one download", async () => {
    const fake = mac();
    await open();
    await act(async () => {
      const big = button()!;
      big.click();
      big.click();
    });
    expect(count(fake.calls, DOWNLOAD)).toBe(1);
  });

  test("a download started elsewhere shows its progress, and its end", async () => {
    const fake = mac({ downloading: { [MODEL]: 0.3 } });
    await open();
    expect(bar()!.getAttribute("aria-valuenow")).toBe("30");
    await act(async () => fake.finishDownload(MODEL));
    expect(state()).toBe("ready");
    expect(count(fake.calls, DOWNLOAD)).toBe(0);
  });

  test("a download that starts elsewhere while the button is offered takes over the page", async () => {
    const fake = mac();
    await open();
    await act(async () => {
      fake.startExternalDownload(MODEL);
      fake.emitProgress(MODEL, 0.1);
    });
    expect(bar()!.getAttribute("aria-valuenow")).toBe("10");
  });

  test("another download's progress is not this one's", async () => {
    const fake = mac({ downloading: { [PARAKEET_110M_MODEL_ID]: 0.1 } });
    await open();
    await act(async () => fake.emitProgress(PARAKEET_110M_MODEL_ID, 0.5));
    expect(state()).toBe("available");
  });

  test("leaving and coming back during a download keeps it, with no second one", async () => {
    const fake = mac();
    await open();
    await press();
    await act(async () => fake.emitProgress(MODEL, 0.5));
    await leave();
    await open();
    expect(bar()!.getAttribute("aria-valuenow")).toBe("50");
    await act(async () => fake.finishDownload(MODEL));
    expect(state()).toBe("ready");
    expect(count(fake.calls, DOWNLOAD)).toBe(1);
  });

  test("a download that ended while away is known on return", async () => {
    const fake = mac();
    await open();
    await press();
    await leave();
    fake.finishDownload(MODEL);
    await open();
    expect(state()).toBe("ready");
  });

  test("the end of a download is seen without any event", async () => {
    const fake = mac();
    registerDesktopCaptureExtras({ ...fake.extras, models: { ...fake.extras.models, onProgress: () => () => {} } });
    await open();
    await press();
    await act(async () => fake.finishDownload(MODEL));
    expect(state()).toBe("ready");
  });

  test("failed: a plain alert and Try again, which downloads once more", async () => {
    const fake = mac();
    await open();
    await press();
    await act(async () => fake.failDownload(MODEL, "model_download_cancelled"));
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("The download did not finish. Check your connection and try again.");
    expect(text()).not.toContain("model_download_cancelled");
    expect(button()!.textContent).toBe("Try again");
    expect(document.activeElement).toBe(button());
    await press();
    expect(count(fake.calls, DOWNLOAD)).toBe(2);
    expect(state()).toBe("downloading");
    await act(async () => fake.finishDownload(MODEL));
    expect(state()).toBe("ready");
  });

  test("a failure while away is still told on return", async () => {
    const fake = mac();
    await open();
    await press();
    await leave();
    await act(async () => fake.failDownload(MODEL, "offline"));
    await open();
    expect(state()).toBe("failed");
  });

  test("ready and recording: Start, with what will happen, and a busy state that cannot be pressed twice", async () => {
    mac({ downloaded: [MODEL] });
    let starts = 0;
    const onStart = () => void starts++;
    await open({ onStart });
    expect(button()!.textContent).toBe("Start live transcript");
    expect(text()).toContain("Your recording pauses for a moment, then continues with the live transcript.");
    await press();
    expect(starts).toBe(1);
    // The recording is paused in the middle of a start; the page does not turn into the paused one.
    await open({ onStart, stage: "resuming", paused: true });
    expect(button()!.textContent).toBe("Starting live transcript…");
    expect(button()!.getAttribute("aria-disabled")).toBe("true");
    await press();
    expect(starts).toBe(1);
    await open({ onStart, stage: "failed" });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Live transcript did not start.");
    await press();
    expect(starts).toBe(2);
  });

  test("ready and paused: it starts on resume, and the button resumes", async () => {
    mac({ downloaded: [MODEL] });
    let starts = 0;
    await open({ paused: true, onStart: () => void starts++ });
    expect(text()).toContain("It starts when you resume your recording.");
    expect(button()!.textContent).toBe("Resume recording");
    await press();
    expect(starts).toBe(1);
  });

  test("ready, but the recorder can neither pause nor resume: the button waits", async () => {
    mac({ downloaded: [MODEL] });
    await open();
    expect(button()!.disabled).toBe(true);
  });

  test("a Mac that cannot do it, and the web, keep the plain reason with nothing to press", async () => {
    mac({ appleSpeech: false, cohere2B: false, cohereNano: false, parakeet: false });
    await open();
    expect(state()).toBe("unsupported");
    expect(text()).toContain(REASON);
    expect(button()).toBeNull();
    await leave();
    registerDesktopCaptureExtras(null);
    await open();
    expect(text()).toContain(REASON);
    expect(button()).toBeNull();
  });

  test("prefers Nano, falls back through Parakeet and 2B, and uses Apple Speech only when no tstt model is listed", async () => {
    const parakeetFake = mac({ cohereNano: false, parakeet: true, cohere2B: true, appleSpeech: true });
    await open();
    await press();
    expect(count(parakeetFake.calls, `models.download:${PARAKEET_110M_MODEL_ID}`)).toBe(1);
    await act(async () => parakeetFake.finishDownload(PARAKEET_110M_MODEL_ID));
    expect(state()).toBe("ready");
    await leave();

    const twoBFake = mac({ cohereNano: false, parakeet: false, cohere2B: true, appleSpeech: true });
    await open();
    await press();
    expect(count(twoBFake.calls, `models.download:${COHERE_2B_MODEL_ID}`)).toBe(1);
    await act(async () => twoBFake.finishDownload(COHERE_2B_MODEL_ID));
    expect(state()).toBe("ready");
    await leave();

    const appleFake = mac({ cohereNano: false, parakeet: false, cohere2B: false, appleSpeech: true });
    await open();
    await press();
    expect(count(appleFake.calls, `models.download:${APPLE_SPEECH_MODEL_ID}`)).toBe(1);
    await act(async () => appleFake.finishDownload(APPLE_SPEECH_MODEL_ID));
    expect(state()).toBe("ready");
  });

  test("any downloaded eligible tstt model marks live transcript ready", async () => {
    mac({ downloaded: [PARAKEET_110M_MODEL_ID], appleSpeech: false });
    await open({ onStart: () => {} });
    expect(state()).toBe("ready");
    expect(button()!.textContent).toBe("Start live transcript");
  });

  test("a list that cannot be read says so, and Try again reads it", async () => {
    const fake = mac();
    fake.failNext("models.list", "bridge down");
    await open();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Could not check live transcript.");
    expect(text()).not.toContain("bridge down");
    await press();
    expect(state()).toBe("available");
  });

  test("while the list is read there is nothing to press", async () => {
    const fake = mac();
    registerDesktopCaptureExtras({ ...fake.extras, models: { ...fake.extras.models, list: () => new Promise(() => {}) } });
    await open();
    expect(state()).toBe("loading");
    expect(button()).toBeNull();
  });

  test("the model used after stopping is never chosen or changed", async () => {
    const fake = mac();
    await open({ onStart: () => {} });
    await press();
    await act(async () => fake.finishDownload(MODEL));
    await press();
    expect(fake.calls.some((call) => call.startsWith("models.select"))).toBe(false);
  });
});
