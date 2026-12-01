// Optional recording timer: off by default across desktop, web, and phone, with opt-in duration choices.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { VOICE_NOTE_MAX_DURATION_MS, VOICE_NOTE_SAFETY_CAP_MS } from "@/lib/voiceNotes/nativeVoiceNotes";
import {
  DEFAULT_STOP_AFTER,
  autoStopEnabled,
  readAutoStopChoice,
  recordingLimitMs,
  setAutoStopPreference,
  setStopAfterPreference,
  stopAfterMs,
} from "@/lib/voiceNotes/transcriberPreference";
import { installDom } from "@/test/dom";
import {
  AUTO_STOP_OFF_HINT,
  AUTO_STOP_SECTION_HEADING,
  AUTO_STOP_SWITCH_LABEL,
  STOP_AFTER_HINT,
  STOP_AFTER_OPTIONS,
} from "./recorderCopy";
import { initialRecorderState } from "./recorderReducer";
import { StaticRecorderProvider, useRecorder, type RecorderValue } from "./RecorderProvider";
import { SettingsPanel, type SettingsPanelProps } from "./final/desktop/CaptureSettings";
import { PhoneRecorder } from "./final/PhoneRecorder";
import { selectRecorderView } from "./final/recorderView";
import { RibbonView } from "./final/Ribbon";
import { SidebarDockView } from "./final/SidebarDock";

const HOUR = 60 * 60_000;

let restoreDom: () => void;
let root: Root;
let host: HTMLElement;
let values: Map<string, string>;
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
  restoreDom = installDom();
  values = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
  });
  setAutoStopPreference(null);
  setStopAfterPreference(DEFAULT_STOP_AFTER);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setAutoStopPreference(null);
  setStopAfterPreference(DEFAULT_STOP_AFTER);
  values.clear();
  if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  restoreDom();
});

const panel = (variant: SettingsPanelProps["variant"]): SettingsPanelProps => ({
  variant,
  extrasAvailable: true,
  load: { status: "loading" },
  downloads: {},
  microphone: {
    name: null,
    inputs: [],
    currentId: null,
    selectedMissing: null,
    select: () => {},
    unavailable: true,
    error: null,
    retry: null,
  },
  modelError: null,
  switches: { systemAudio: { pending: false, error: null }, uploadAudio: { pending: false, error: null } },
  onRetryLoad: () => {},
  onSelectModel: () => {},
  onGetModel: () => {},
  onToggle: () => {},
});

function recorderWith(patch: Partial<RecorderValue>): RecorderValue {
  let seen: RecorderValue | null = null;
  const Grab = () => { seen = useRecorder(); return null; };
  renderToStaticMarkup(<StaticRecorderProvider value={patch}><Grab /></StaticRecorderProvider>);
  return seen!;
}

describe("optional recording timer preference", () => {
  test("defaults to off everywhere when unset, and preserves explicit opt-in", () => {
    expect(readAutoStopChoice()).toBeNull();
    expect(autoStopEnabled()).toBe(false);
    expect(recordingLimitMs(autoStopEnabled(), VOICE_NOTE_MAX_DURATION_MS)).toBe(VOICE_NOTE_SAFETY_CAP_MS);

    values.set("exo.voiceNotes.autoStop", "1");
    expect(readAutoStopChoice()).toBe(true);
    expect(autoStopEnabled()).toBe(true);
    expect(recordingLimitMs(autoStopEnabled(), VOICE_NOTE_MAX_DURATION_MS)).toBe(HOUR);

    values.set("exo.voiceNotes.autoStop", "0");
    expect(readAutoStopChoice()).toBe(false);
    expect(autoStopEnabled()).toBe(false);
    expect(recordingLimitMs(autoStopEnabled(), VOICE_NOTE_MAX_DURATION_MS)).toBe(VOICE_NOTE_SAFETY_CAP_MS);
  });

  test("duration options are monotonic and keep stored key 'off' mapped to 3 hours", () => {
    expect(STOP_AFTER_OPTIONS.map((o) => o.label)).toEqual(["15 min", "30 min", "1 h", "2 h", "3 h"]);
    expect(STOP_AFTER_OPTIONS.map((o) => o.value)).toEqual(["15", "30", "60", "120", "off"]);
    expect(stopAfterMs("off")).toBe(3 * HOUR);
  });
});

describe("CaptureSettings Automatic stop section", () => {
  for (const variant of ["app", "microphone-only"] as const) {
    test(`${variant}: starts off with updated copy and reveals monotonic durations on opt-in`, async () => {
      await act(async () => root.render(<SettingsPanel {...panel(variant)} />));
      const section = host.querySelector('[data-testid="settings-stop-after"]')!;
      expect(section.querySelector("h3")?.textContent).toBe(AUTO_STOP_SECTION_HEADING);
      expect(AUTO_STOP_SECTION_HEADING).toBe("Automatic stop");
      expect(section.textContent).toContain(AUTO_STOP_SWITCH_LABEL);
      expect(AUTO_STOP_SWITCH_LABEL).toBe("Stop after a set time");
      expect(section.textContent).toContain(AUTO_STOP_OFF_HINT);
      expect(AUTO_STOP_OFF_HINT).toBe("Recordings run until you stop them, for up to 8 hours.");
      const toggle = section.querySelector<HTMLButtonElement>('[data-testid="switch-auto-stop"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(host.querySelector('[data-testid="settings-stop-after-options"]')).toBeNull();

      await act(async () => { toggle.click(); });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(values.get("exo.voiceNotes.autoStop")).toBe("1");
      const options = host.querySelector('[data-testid="settings-stop-after-options"]')!;
      expect([...options.querySelectorAll(".cs-name")].map((el) => el.textContent))
        .toEqual(["15 min", "30 min", "1 h", "2 h", "3 h"]);
      expect(options.textContent).toContain(STOP_AFTER_HINT);
      expect(STOP_AFTER_HINT).toBe("New recordings stop after this time. You can extend a running recording up to 8 hours.");
    });
  }
});

describe("default idle and live states omit Stops at countdown", () => {
  test("initialRecorderState and StaticRecorderProvider default to autoStop false with safety cap", () => {
    expect(initialRecorderState.autoStop).toBe(false);
    expect(initialRecorderState.maxDurationMs).toBe(VOICE_NOTE_SAFETY_CAP_MS);
    const live = { ...initialRecorderState, phase: "recording" as const, mic: { state: "recording" as const, reason: null } };
    const view = selectRecorderView(live, { nowMs: 100_000, elapsedMs: 60_000, inputName: null, silencedSinceMs: null, isDevelopmentOrTest: true });
    expect(view.timer.countdown).toBeUndefined();

    const recorder = recorderWith({ phase: "recording", mic: { state: "recording", reason: null }, startedAt: 0, elapsedMs: 60_000, audioMs: 60_000 });
    expect(recorder.autoStop).toBe(false);
    expect(recorder.maxDurationMs).toBe(VOICE_NOTE_SAFETY_CAP_MS);
    expect(renderToStaticMarkup(<RibbonView recorder={recorder} elapsedMs={60_000} theme="night" />)).not.toMatch(/Stops at|Stops in/);
    expect(renderToStaticMarkup(<SidebarDockView recorder={recorder} elapsedMs={60_000} silencedSinceMs={null} theme="night" />)).not.toMatch(/Stops at|Stops in/);
  });

  test("PhoneRecorder permissionDenied omits countdown placeholder when autoStop is false and renders it when true", () => {
    const denied = (autoStop: boolean) =>
      renderToStaticMarkup(
        <StaticRecorderProvider
          value={{
            phase: "idle",
            mic: { state: "idle", reason: null },
            permissionDenied: true,
            autoStop,
            maxDurationMs: autoStop ? HOUR : VOICE_NOTE_SAFETY_CAP_MS,
          }}
        >
          <PhoneRecorder />
        </StaticRecorderProvider>,
      );

    expect(denied(false)).not.toContain('data-placeholder="true"');
    expect(denied(false)).not.toContain("pr-countdown");
    expect(denied(true)).toMatch(/class="pr-countdown" data-placeholder="true" aria-hidden="true"/);
  });
});
