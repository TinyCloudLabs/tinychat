import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createFakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import { __setVoiceNotesForTests, VoiceNotes, type VoiceNoteRecording, type VoiceNotesPlugin } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests, OnDeviceStt } from "@/lib/voiceNotes/onDeviceStt";
import { __resetOnDeviceSttStoreForTests } from "@/lib/voiceNotes/onDeviceSttStore";
import { __resetCaptureEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { createVoiceNoteTranscriber, type VoiceNoteCloud } from "@/lib/voiceNotes/voiceNoteTranscription";
import { memoryHoldStore } from "@/harness/memoryHoldStore";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { VoiceNoteTranscriptionProps } from "./transcriptionProps";
import { availablePendingMethods, pendingMethodNeedsConsent, switchPendingTranscription, type PendingSwitchContext } from "./switchPendingTranscription";

const originals = { voiceNotes: VoiceNotes, onDeviceStt: OnDeviceStt };
const wait = { intervalMs: 1, timeoutMs: 50, sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)) };

function makeTranscription(patch: Partial<VoiceNoteTranscriptionProps> = {}): VoiceNoteTranscriptionProps & {
  privately: string[];
  powerful: string[];
  cancelled: string[];
} {
  const privately: string[] = [];
  const powerful: string[] = [];
  const cancelled: string[] = [];
  return {
    availability: "available",
    consented: true,
    powerfulAvailable: true,
    powerfulConsented: true,
    maxSeconds: 7_777,
    maxBytes: 186_496_800,
    jobs: new Map(),
    onTranscribe: () => {},
    onTranscribePrivately: (id) => { privately.push(id); return null; },
    onTranscribePowerful: async (id) => { powerful.push(id); return null; },
    onCancelNote: async (id) => { cancelled.push(id); return null; },
    onConsent: () => {},
    onPowerfulConsent: () => {},
    onTurnOff: () => {},
    onRecheck: () => {},
    ...patch,
    privately,
    powerful,
    cancelled,
  };
}

let enqueued: string[];
let cancelledLocal: string[];

beforeEach(() => {
  enqueued = [];
  cancelledLocal = [];
  __resetCaptureEngineForTests();
  __resetOnDeviceSttStoreForTests();
  __setVoiceNotesForTests({
    listPending: async () => ({ recordings: [] }),
    getTranscript: async () => ({ transcript: null }),
  } as unknown as VoiceNotesPlugin, { available: true });
  const stt = createFakeOnDeviceStt();
  const origEnqueue = stt.plugin.enqueue.bind(stt.plugin);
  const origCancel = stt.plugin.cancel.bind(stt.plugin);
  stt.plugin.enqueue = async (input) => { enqueued.push(input.id); await origEnqueue(input); };
  stt.plugin.cancel = async (input) => { cancelledLocal.push(input.id); await origCancel(input); };
  __setOnDeviceSttForTests(stt.plugin);
});

afterEach(() => {
  __resetOnDeviceSttStoreForTests();
  __resetCaptureEngineForTests();
  __setVoiceNotesForTests(originals.voiceNotes, { available: null });
  __setOnDeviceSttForTests(originals.onDeviceStt);
});

function installNotes(recordings: VoiceNoteRecording[]) {
  const map = new Map(recordings.map((r) => [r.id, structuredClone(r)]));
  const plugin = {
    listPending: async () => ({ recordings: [...map.values()].map((r) => structuredClone(r)) }),
    getTranscript: async () => ({ transcript: null }),
    setNoteOptions: async ({ id, transcriber, identifySpeakers, uploadAudio }: { id: string; transcriber?: VoiceNoteRecording["options"] extends infer O ? O extends { transcriber: infer T } ? T : never : never; identifySpeakers?: boolean; uploadAudio?: boolean }) => {
      const rec = map.get(id);
      if (!rec) throw Object.assign(new Error("not_found"), { code: "not_found" });
      rec.options = {
        transcriber: transcriber ?? rec.options?.transcriber ?? "on-device",
        identifySpeakers: identifySpeakers ?? rec.options?.identifySpeakers ?? false,
        ...(uploadAudio !== undefined ? { uploadAudio } : rec.options?.uploadAudio !== undefined ? { uploadAudio: rec.options.uploadAudio } : {}),
      };
      if (rec.options.transcriber !== "on-device" && rec.stt) rec.stt.requested = false;
      return { options: structuredClone(rec.options) };
    },
  } as unknown as VoiceNotesPlugin;
  __setVoiceNotesForTests(plugin, { available: true });
  return map;
}

function note(id: string, patch: Partial<VoiceNoteRecording> = {}): VoiceNoteRecording {
  return {
    id,
    startedAt: Date.now(),
    durationMs: 30_000,
    mimeType: "audio/mp4",
    sizeBytes: 12_000,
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
    ...patch,
  };
}

describe("availablePendingMethods & consent", () => {
  test("signed-in with local audio and both cloud services offers all four methods", () => {
    const ctx: PendingSwitchContext = {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: makeTranscription(),
    };
    expect(availablePendingMethods(ctx)).toEqual(["on-device", "private-cloud", "assemblyai", "off"]);
  });

  test("signed-out only offers Local and Audio only", () => {
    const ctx: PendingSwitchContext = {
      noteId: "n1",
      onPhone: true,
      hasLocalAudio: true,
      signedIn: false,
      durationSecs: 30,
    };
    expect(availablePendingMethods(ctx)).toEqual(["on-device", "off"]);
  });

  test("over-limit Private recording drops Private but keeps Local, Powerful, and Audio only", () => {
    const ctx: PendingSwitchContext = {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 10_000,
      transcription: makeTranscription({ maxSeconds: 3_600 }),
    };
    expect(availablePendingMethods(ctx)).toEqual(["on-device", "assemblyai", "off"]);
  });

  test("pendingMethodNeedsConsent checks Private and Powerful independently", () => {
    const t = makeTranscription({ consented: false, powerfulConsented: true });
    expect(pendingMethodNeedsConsent("private-cloud", t)).toBe(true);
    expect(pendingMethodNeedsConsent("assemblyai", t)).toBe(false);
    expect(pendingMethodNeedsConsent("on-device", t)).toBe(false);
    expect(pendingMethodNeedsConsent("off", t)).toBe(false);
  });
});

describe("switchPendingTranscription", () => {
  test("switching Local (queued) -> Private cancels on-device, updates sidecar, and starts Private", async () => {
    const map = installNotes([note("n1", { stt: { state: "queued", pack: "full", engine: "parakeet", segmentsDone: 0, windowsDone: 0, error: null, requested: true } })]);
    const stt = createFakeOnDeviceStt();
    stt.plugin.cancel = async ({ id }) => {
      cancelledLocal.push(id);
      const rec = map.get(id);
      if (rec?.stt) rec.stt.state = "cancelled";
    };
    __setOnDeviceSttForTests(stt.plugin);
    const t = makeTranscription();

    const err = await switchPendingTranscription("private-cloud", {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: t,
    }, wait);

    expect(err).toBeNull();
    expect(cancelledLocal).toEqual(["n1"]);
    expect(map.get("n1")?.options?.transcriber).toBe("private-cloud");
    expect(map.get("n1")?.stt?.requested).toBe(false);
    expect(t.privately).toEqual(["n1"]);
  });

  test("switching Local -> Powerful stops on-device, updates sidecar, and starts Powerful", async () => {
    const map = installNotes([note("n1")]);
    const stt = createFakeOnDeviceStt();
    stt.plugin.cancel = async ({ id }) => {
      cancelledLocal.push(id);
      const rec = map.get(id);
      if (rec?.stt) rec.stt.state = "cancelled";
    };
    __setOnDeviceSttForTests(stt.plugin);
    const t = makeTranscription();

    const err = await switchPendingTranscription("assemblyai", {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: t,
    }, wait);

    expect(err).toBeNull();
    expect(cancelledLocal).toEqual(["n1"]);
    expect(map.get("n1")?.options?.transcriber).toBe("assemblyai");
    expect(t.powerful).toEqual(["n1"]);
  });

  test("switching Private (active) -> Local cancels Private, updates sidecar, and enqueues on-device", async () => {
    const map = installNotes([note("n1", {
      options: { transcriber: "private-cloud", identifySpeakers: false, uploadAudio: true },
      stt: { state: "cancelled", pack: null, engine: null, segmentsDone: 0, windowsDone: 0, error: null },
    })]);
    const t = makeTranscription({
      jobs: new Map([["n1", { kind: "active", status: { kind: "uploading", progress: 0.4 } }]]),
    });

    const err = await switchPendingTranscription("on-device", {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: t,
    }, wait);

    expect(err).toBeNull();
    expect(t.cancelled).toEqual(["n1"]);
    expect(map.get("n1")?.options?.transcriber).toBe("on-device");
    expect(enqueued).toEqual(["n1"]);
  });

  test("switching pending-upload (onPhone) Local -> Private updates sidecar without starting Private before upload finishes", async () => {
    const pendingNote = note("n1", {
      ledger: {
        audio: { state: "pending", rowId: null, at: null },
        transcript: { state: "pending", outcome: null, reason: null, attempts: 0, nextAttemptAt: null },
        transcriptSync: { state: "pending", rev: 0, at: null },
        landed: { state: "none", eventId: null },
        remote: [],
      },
    });
    const map = installNotes([pendingNote]);
    const stt = createFakeOnDeviceStt();
    stt.plugin.cancel = async ({ id }) => {
      cancelledLocal.push(id);
      const rec = map.get(id);
      if (rec?.stt) rec.stt.state = "cancelled";
    };
    __setOnDeviceSttForTests(stt.plugin);
    const t = makeTranscription();

    const err = await switchPendingTranscription("private-cloud", {
      noteId: "n1",
      onPhone: true,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: t,
    }, wait);

    expect(err).toBeNull();
    expect(cancelledLocal).toEqual(["n1"]);
    expect(map.get("n1")?.options?.transcriber).toBe("private-cloud");
    // Upload is still pending, so Private waits for upload completion instead of starting early.
    expect(t.privately).toEqual([]);
  });

  test("switching to Audio only cancels running jobs and updates sidecar to off", async () => {
    const map = installNotes([note("n1")]);
    const stt = createFakeOnDeviceStt();
    stt.plugin.cancel = async ({ id }) => {
      cancelledLocal.push(id);
      const rec = map.get(id);
      if (rec?.stt) rec.stt.state = "cancelled";
    };
    __setOnDeviceSttForTests(stt.plugin);
    const t = makeTranscription({
      jobs: new Map([["n1", { kind: "active", status: { kind: "queued", position: 1 } }]]),
    });

    const err = await switchPendingTranscription("off", {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 30,
      transcription: t,
    }, wait);

    expect(err).toBeNull();
    expect(t.cancelled).toEqual(["n1"]);
    expect(cancelledLocal).toEqual(["n1"]);
    expect(map.get("n1")?.options?.transcriber).toBe("off");
    expect(enqueued).toEqual([]);
  });

  test("refuses ineligible switch before cancelling the current engine", async () => {
    const map = installNotes([note("n1")]);
    const t = makeTranscription({ maxSeconds: 60 });

    const err = await switchPendingTranscription("private-cloud", {
      noteId: "n1",
      onPhone: false,
      hasLocalAudio: true,
      signedIn: true,
      durationSecs: 300,
      transcription: t,
    }, wait);

    expect(err).not.toBeNull();
    expect(cancelledLocal).toEqual([]);
    expect(t.cancelled).toEqual([]);
    expect(map.get("n1")?.options?.transcriber).toBe("on-device");
  });

  test("createFakeVoiceNotes.setNoteOptions enforces owner guard and bumps rev", async () => {
    const fake = createFakeVoiceNotes();
    await fake.plugin.start();
    const unowned = await fake.plugin.stop();
    const res1 = await fake.plugin.setNoteOptions!({ id: unowned.id, transcriber: "off" });
    expect(res1.options.transcriber).toBe("off");
    const res2 = await fake.plugin.setNoteOptions!({ id: unowned.id, transcriber: "private-cloud" });
    expect(res2.options.transcriber).toBe("on-device");
  });

  test("createVoiceNoteTranscriber.cancelNote drops a waiting job and refuses during saving", async () => {
    const released: string[] = [];
    const cloud = {
      capabilities: async () => ({ max_bytes: 120_960_000, max_duration_seconds: 7_777, content_types: ["audio/wav"], admission: "open" }),
      pendingSourceIds: () => [],
      hasRemoteJob: () => false,
      heldTranscript: () => null,
      releaseUnsent: async (id?: string) => { if (id) released.push(id); },
    } as unknown as VoiceNoteCloud;

    let releaseFirst: () => void = () => {};
    let markSaving: () => void = () => {};
    const transcriber = createVoiceNoteTranscriber({
      cloud,
      consent: { get: () => true, set() {} },
      holds: memoryHoldStore(),
      tcw: () => ({ did: "did:example:alice" }) as TinyCloudWeb,
      runNote: async (args) => {
        if (args.sourceId === "saving-note") {
          args.report({ kind: "saving" });
          markSaving();
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        return "transcribed";
      },
    });
    await transcriber.check();

    const savingReady = new Promise<void>((resolve) => { markSaving = resolve; });
    transcriber.transcribe("saving-note");
    transcriber.transcribe("queued-note");
    await savingReady;

    // Cannot cancel while saving.
    expect(await transcriber.cancelNote?.("saving-note")).toContain("already saving");
    // Can cancel a queued note cleanly.
    expect(await transcriber.cancelNote?.("queued-note")).toBeNull();
    expect(transcriber.snapshot().jobs.has("queued-note")).toBe(false);
    expect(released).toEqual(["queued-note"]);

    releaseFirst();
  });
});
