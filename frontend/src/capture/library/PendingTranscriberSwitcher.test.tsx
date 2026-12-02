import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { PlatformContext } from "@/lib/platform";
import { __resetCaptureEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { createFakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { __setVoiceNotesForTests, VoiceNotes, type VoiceNoteRecording, type VoiceNotesPlugin } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests, OnDeviceStt } from "@/lib/voiceNotes/onDeviceStt";
import { __resetOnDeviceSttStoreForTests } from "@/lib/voiceNotes/onDeviceSttStore";
import type { VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { installDom } from "@/test/dom";
import { PendingTranscriberSwitcher, type PendingTranscriberSwitcherProps } from "./PendingTranscriberSwitcher";

const originals = { voiceNotes: VoiceNotes, onDeviceStt: OnDeviceStt };
let cleanupDom: (() => void) | undefined;
let root: Root | null = null;
let notesMap: Map<string, VoiceNoteRecording>;

function makeTranscription(patch: Partial<VoiceNoteTranscriptionProps> = {}): VoiceNoteTranscriptionProps & {
  privately: string[];
  powerful: string[];
  cancelled: string[];
  consents: number;
  powerfulConsents: number;
} {
  const privately: string[] = [];
  const powerful: string[] = [];
  const cancelled: string[] = [];
  const state = {
    availability: "available" as const,
    consented: true,
    powerfulAvailable: true,
    powerfulConsented: true,
    maxSeconds: 7_777,
    maxBytes: 186_496_800,
    jobs: new Map(),
    onTranscribe: () => {},
    onTranscribePrivately: (id: string) => { privately.push(id); return null; },
    onTranscribePowerful: async (id: string) => { powerful.push(id); return null; },
    onCancelNote: async (id: string) => { cancelled.push(id); return null; },
    onConsent: () => { state.consents += 1; },
    onPowerfulConsent: () => { state.powerfulConsents += 1; },
    onTurnOff: () => {},
    onRecheck: () => {},
    ...patch,
    privately,
    powerful,
    cancelled,
    consents: 0,
    powerfulConsents: 0,
  };
  return state;
}

beforeEach(() => {
  __resetCaptureEngineForTests();
  __resetOnDeviceSttStoreForTests();
  notesMap = new Map([
    ["rec-1", {
      id: "rec-1",
      startedAt: Date.now(),
      durationMs: 42_000,
      mimeType: "audio/mp4",
      sizeBytes: 16_000,
      silencedMs: 0,
      silencedEvents: 0,
      noSignalMs: 0,
      version: 2,
      rev: 1,
      owner: "did:example:alice",
      source: "in_app",
      options: { transcriber: "on-device", identifySpeakers: false, uploadAudio: true },
      stt: { state: "queued", pack: "full", engine: "parakeet", segmentsDone: 0, windowsDone: 0, error: null, requested: true },
      ledger: {
        audio: { state: "saved", rowId: "row-1", at: Date.now() },
        transcript: { state: "pending", outcome: null, reason: null, attempts: 0, nextAttemptAt: null },
        transcriptSync: { state: "pending", rev: 0, at: null },
        landed: { state: "none", eventId: null },
        remote: [],
      },
    }],
  ]);
  __setVoiceNotesForTests({
    listPending: async () => ({ recordings: [...notesMap.values()].map((r) => structuredClone(r)) }),
    getTranscript: async () => ({ transcript: null }),
    setNoteOptions: async ({ id, transcriber }: { id: string; transcriber?: "off" | "on-device" | "private-cloud" | "assemblyai" }) => {
      const rec = notesMap.get(id)!;
      rec.options = { ...(rec.options ?? { transcriber: "on-device", identifySpeakers: false }), ...(transcriber ? { transcriber } : {}) };
      if (rec.options.transcriber !== "on-device" && rec.stt) rec.stt.requested = false;
      return { options: structuredClone(rec.options) };
    },
  } as unknown as VoiceNotesPlugin, { available: true });
  const stt = createFakeOnDeviceStt();
  stt.plugin.cancel = async ({ id }) => {
    const rec = notesMap.get(id);
    if (rec?.stt) rec.stt.state = "cancelled";
  };
  __setOnDeviceSttForTests(stt.plugin);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  cleanupDom?.();
  cleanupDom = undefined;
  __resetOnDeviceSttStoreForTests();
  __resetCaptureEngineForTests();
  __setVoiceNotesForTests(originals.voiceNotes, { available: null });
  __setOnDeviceSttForTests(originals.onDeviceStt);
});

async function mount(props: Partial<PendingTranscriberSwitcherProps> = {}) {
  cleanupDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          PlatformContext.Provider,
          { value: "ios" },
          createElement(PendingTranscriberSwitcher, {
            noteId: "rec-1",
            current: "on-device",
            onPhone: false,
            durationSecs: 42,
            ...props,
          }),
        ),
      ),
    );
  });
  return host;
}

const choose = (host: HTMLElement, value: string) =>
  act(async () => {
    const select = host.querySelector<HTMLSelectElement>('[data-testid="pending-transcriber-select"]')!;
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });

const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

describe("PendingTranscriberSwitcher", () => {
  test("lists Local, Private, Powerful, and Audio only when signed in and switches immediately", async () => {
    const t = makeTranscription();
    const switched: string[] = [];
    const host = await mount({ transcription: t, onSwitched: (m) => switched.push(m) });

    const options = [...host.querySelectorAll("option")].map((opt) => opt.value);
    expect(options).toEqual(["on-device", "private-cloud", "assemblyai", "off"]);

    await choose(host, "private-cloud");
    expect(t.privately).toEqual(["rec-1"]);
    expect(notesMap.get("rec-1")?.options?.transcriber).toBe("private-cloud");
    expect(switched).toEqual(["private-cloud"]);
  });

  test("asks for one-time consent before switching to unconsented Powerful", async () => {
    const t = makeTranscription({ powerfulConsented: false });
    const host = await mount({ transcription: t });

    await choose(host, "assemblyai");
    expect(host.querySelector('[data-testid="pending-transcriber-consent"]')).not.toBeNull();
    expect(t.powerful).toEqual([]);

    await click(host.querySelector('[data-testid="pending-transcriber-consent-enable"]')!);
    expect(t.powerfulConsents).toBe(1);
    expect(t.powerful).toEqual(["rec-1"]);
    expect(notesMap.get("rec-1")?.options?.transcriber).toBe("assemblyai");
  });

  test("signed-out pending recording offers Local and Audio only", async () => {
    const host = await mount({ transcription: undefined, onPhone: true });
    const options = [...host.querySelectorAll("option")].map((opt) => opt.value);
    expect(options).toEqual(["on-device", "off"]);

    await choose(host, "off");
    expect(notesMap.get("rec-1")?.options?.transcriber).toBe("off");
  });

  test("disables select while cloud transcript is saving", async () => {
    const t = makeTranscription({
      jobs: new Map([["rec-1", { kind: "active", status: { kind: "saving" } }]]),
    });
    const host = await mount({ current: "private-cloud", transcription: t });
    const select = host.querySelector<HTMLSelectElement>('[data-testid="pending-transcriber-select"]')!;
    expect(select.disabled).toBe(true);
  });
});
