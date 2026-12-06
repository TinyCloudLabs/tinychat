// Local-First Phase 1 (TC-2766): the device copy against a failed first read, and the
// desktop engine's files read only once that engine has installed (CaptureEngineGate paints first).
import { afterEach, describe, expect, test } from "bun:test";

import { __resetCaptureEngineForTests, __setInstalledEngineForTests, registerCaptureEngine, type CaptureCapabilities } from "@/lib/voiceNotes/captureEngine";
import { VoiceNotes, __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";
import type { LibraryItem } from "./LibraryRow";
import { deviceRecordingsAvailable, localCopyOver } from "./useLibrary";

const item = (id: string) => ({ id, source: "exo-voice-note", sourceId: id }) as unknown as LibraryItem;
type List = { scope: string; status: "loading" | "ready" | "failed"; items: LibraryItem[]; previews: ReadonlyMap<string, string> };
const list = (status: List["status"], items: LibraryItem[] = [], scope = "a"): List => ({ scope, status, items, previews: new Map() });
const cached = [item("one"), item("two")];
const previews = new Map([["one", "hello"]]);

describe("localCopyOver", () => {
  test("shows the device copy while the first read is out", () => {
    expect(localCopyOver(list("loading"), "a", cached, previews)).toEqual({ scope: "a", status: "ready", items: cached, previews });
  });

  test("a read that already failed with nothing on screen still shows the copy, keeping the failure (and Try again)", () => {
    expect(localCopyOver(list("failed"), "a", cached, previews)).toEqual({ scope: "a", status: "failed", items: cached, previews });
  });

  test("never replaces what the network answered, rows already shown, or another account's list", () => {
    const ready = list("ready", [item("fresh")]);
    expect(localCopyOver(ready, "a", cached, previews)).toBe(ready);
    const failedWithRows = list("failed", [item("kept")]);
    expect(localCopyOver(failedWithRows, "a", cached, previews)).toBe(failedWithRows);
    const other = list("loading", [], "b");
    expect(localCopyOver(other, "a", cached, previews)).toBe(other);
  });

  test("an empty device copy leaves a failed read as it is", () => {
    const failed = list("failed");
    expect(localCopyOver(failed, "a", [], previews)).toBe(failed);
  });
});

describe("deviceRecordingsAvailable", () => {
  const saved = { window: (globalThis as Record<string, unknown>).window, voiceNotes: VoiceNotes };
  const CAPS = { nativeShortcuts: false, presentRecorder: false, openSettings: false, micDeniedPresentation: false, background: true,
    localTranscription: false, desktopWhisper: true, offlineRecorder: true, nativeFileUpload: true } satisfies CaptureCapabilities;
  afterEach(() => {
    __resetCaptureEngineForTests();
    (globalThis as Record<string, unknown>).window = saved.window;
    __setVoiceNotesForTests(saved.voiceNotes, { available: false });
  });

  test("the Mac app reads its own files only after the desktop engine has installed", () => {
    __setVoiceNotesForTests(saved.voiceNotes, { available: false });
    (globalThis as Record<string, unknown>).window = { __TAURI_INTERNALS__: {} };
    registerCaptureEngine("tauri", () => new Promise(() => {}));
    expect(deviceRecordingsAvailable()).toBe(false);
    __setInstalledEngineForTests("tauri", CAPS);
    expect(deviceRecordingsAvailable()).toBe(true);
  });

  test("a browser never reads device files", () => {
    __setVoiceNotesForTests(saved.voiceNotes, { available: false });
    __setInstalledEngineForTests("web", CAPS);
    expect(deviceRecordingsAvailable()).toBe(false);
  });
});
