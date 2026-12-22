import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { StaticRecorderProvider } from "./recorder/RecorderProvider";
import { DeviceCaptureSurface, devicePendingForNote } from "./DeviceCaptureSurface";
import { screenFor } from "@/shell/routes";
import { installDom } from "@/test/dom";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import { __setVoiceNotesForTests, type LocalTranscript, type VoiceNoteRecording } from "@/lib/voiceNotes/nativeVoiceNotes";
import { PlatformContext } from "@/lib/platform";
import { emptyLedger } from "@/lib/voiceNotes/web/webStore";
import { registerDesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import { createFakeDesktopCaptureExtras } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { registerDesktopWhisperQueue, type DesktopWhisperJob, type DesktopWhisperQueue } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { OnDeviceStt, __setOnDeviceSttForTests, type OnDeviceSttPlugin, type OnDeviceSttStatus } from "@/lib/voiceNotes/onDeviceStt";
import { __resetOnDeviceSttStoreForTests, onDeviceSttStore } from "@/lib/voiceNotes/onDeviceSttStore";

const nativeStt = OnDeviceStt;
beforeAll(() => {
  __setOnDeviceSttForTests({
    status: async () => ({ models: [], pack: "full", autoDownload: false, download: { policy: "system", state: "idle" }, engine: "apple-speech", appleSpeech: "ready", queue: [] }),
    addListener: async () => ({ remove: async () => {} }),
  } as unknown as OnDeviceSttPlugin);
  __resetOnDeviceSttStoreForTests();
});
afterAll(() => { __setOnDeviceSttForTests(nativeStt); __resetOnDeviceSttStoreForTests(); });

function render(offline: boolean, did: string | null = null, error: string | null = null): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/chat/capture"]}>
    <StaticRecorderProvider value={{ signedIn: false, available: true }}>
      <DeviceCaptureSurface did={did} offline={offline} error={error}
        onSignIn={() => {}} onRetry={() => {}} screen={screenFor("/chat/capture")} />
    </StaticRecorderProvider>
  </MemoryRouter>);
}

test("signed-out capture keeps the shared Capture surface, Library and recorder with a sign-in action", () => {
  const html = render(false);
  expect(html).toContain('data-testid="capture-surface"');
  expect(html).toContain("Library");
  expect(html).toContain("Record");
  expect(html).toContain("Sign in");
});

test("offline capture keeps recording and offers a connection retry", () => {
  const html = render(true);
  expect(html).toContain("Record");
  expect(html).toContain("Try again");
  expect(html).toContain("Recordings stay on this browser");
});

test("a signed-in session error offers a connection retry without claiming sign-out or exposing the raw error", () => {
  const html = render(false, "did:test", "internal session token failed");
  expect(html).toContain("Couldn&#x27;t check your TinyCloud connection. Try again.");
  expect(html).toContain("Try again");
  expect(html).not.toContain("until you sign in");
  expect(html).not.toContain("internal session token failed");
});

test("the device inventory distinguishes signed out, offline, unknown owner, and a signed-in session error", () => {
  expect(devicePendingForNote(undefined, false, null, false, null)).toEqual({ held: "signed-out" });
  expect(devicePendingForNote(undefined, false, "did:test", true, null)).toEqual({});
  expect(devicePendingForNote(undefined, true, "did:test", false, null)).toEqual({ held: "unowned" });
  expect(devicePendingForNote(undefined, false, "did:test", false, "restore failed")).toEqual({ failed: { kind: "other", message: "restore failed" } });
  expect(devicePendingForNote({ held: "other-account" }, false, "did:test", false, "restore failed")).toEqual({ held: "other-account" });
});

test("ready Apple Speech wakes a signed-out note waiting in the native queue", async () => {
  const restoreDom = installDom();
  const originalStt = OnDeviceStt;
  const fakeNotes = createFakeVoiceNotes();
  const note: VoiceNoteRecording = {
    id: "waiting-note", startedAt: Date.now(), durationMs: 1000, mimeType: "audio/mp4", sizeBytes: 4,
    silencedMs: 0, silencedEvents: 0, noSignalMs: 0,
    options: { transcriber: "on-device", identifySpeakers: false },
    stt: { state: "waiting_for_model", pack: null, engine: null, segmentsDone: 0, windowsDone: 0, error: null },
  };
  fakeNotes.controls.commitLegacy(note);
  __setVoiceNotesForTests(fakeNotes.plugin, { available: true });
  const status: OnDeviceSttStatus = {
    models: [], pack: "full", autoDownload: false, download: { policy: "system", state: "idle" },
    engine: "apple-speech", appleSpeech: "ready", queue: [{ id: note.id, state: "waiting_for_model", percent: null, error: null }],
  };
  let wakes = 0;
  __setOnDeviceSttForTests({
    status: async () => status,
    installSpeechAssets: async () => { wakes++; },
    addListener: async () => ({ remove: async () => {} }),
  } as unknown as OnDeviceSttPlugin);
  __resetOnDeviceSttStoreForTests();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await onDeviceSttStore.refresh();
    await act(async () => {
      root.render(<MemoryRouter initialEntries={["/chat/capture"]}>
        <StaticRecorderProvider value={{ signedIn: false, available: true }}>
          <DeviceCaptureSurface did={null} offline={false} error={null} onSignIn={() => {}} onRetry={() => {}} screen={screenFor("/chat/capture")} />
        </StaticRecorderProvider>
      </MemoryRouter>);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(wakes).toBe(1);
  } finally {
    await act(async () => root.unmount());
    __setVoiceNotesForTests(null, { available: null });
    __setOnDeviceSttForTests(originalStt);
    __resetOnDeviceSttStoreForTests();
    restoreDom();
  }
});

test("offline Mac completion shows owned names and exact person IDs, never cluster order or ended suggestions", async () => {
  const restoreDom = installDom();
  const id = "offline-note";
  const did = "did:test";
  const path = `/chat/capture/library/on-phone:${id}`;
  const note: VoiceNoteRecording = {
    id, owner: did, channels: 2, startedAt: 0, durationMs: 60_000, mimeType: "audio/mp4", sizeBytes: 4,
    silencedMs: 0, silencedEvents: 0, noSignalMs: 0, options: { transcriber: "on-device", identifySpeakers: true },
    ledger: { ...emptyLedger(), speakerNames: { Me: "Confirmed Example", "Them 2": "Chosen Name" }, speakerSuggestionsEnded: ["Them 3"] },
  };
  const extras = createFakeDesktopCaptureExtras({ callNames: { enabled: true, permission: "granted", read: {
    [id]: { v: 1, source: "call_window", app: "google-meet", truncated: false, people: [
      { id: "p1", name: "First Person" }, { id: "p2", name: "Second Person" }, { id: "p3", name: "Third Person" },
    ] },
  } } });
  registerDesktopCaptureExtras(extras.extras);
  let transcript: LocalTranscript | null = null;
  __setVoiceNotesForTests({ ...createFakeVoiceNotes().plugin, listPending: async () => ({ recordings: [note] }),
    getTranscript: async () => ({ transcript }) }, { available: true });
  const listeners = new Set<() => void>();
  let jobs = new Map<string, DesktopWhisperJob>([[id, { id, state: "waiting_for_model", model: "missing", error: null, progress: null }]]);
  registerDesktopWhisperQueue({
    snapshot: () => jobs, onDone: () => () => {},
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as DesktopWhisperQueue);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const renderNote = async (owner: string | null) => act(async () => {
    root.render(<MemoryRouter initialEntries={[path]}><PlatformContext.Provider value="tauri">
      <StaticRecorderProvider value={{ signedIn: !!owner, available: true }}>
        <DeviceCaptureSurface did={owner} offline={!!owner} error={null} onSignIn={() => {}} onRetry={() => {}} screen={screenFor(path)} />
      </StaticRecorderProvider>
    </PlatformContext.Provider></MemoryRouter>);
  });
  const rows = () => [...host.querySelectorAll('[data-testid="transcript-segment"]')].map((row) => row.querySelector("p")?.textContent);
  try {
    await renderNote(did);
    expect(host.textContent).toContain("Get model");
    transcript = {
      version: 2, noteId: id, transcriber: "on-device", rev: 1, engine: "cohere-transcribe-2.0", model: null,
      language: "en", outcome: "transcribed", diarized: true, createdAt: new Date(0).toISOString(),
      segments: [null, "call:p3", "call:p1", "call:p2", "local:1"].map((speakerId, index) => ({
        speaker: index === 0 ? "Me" : `Them ${index}`, speakerId, channel: index === 0 ? 0 : 1,
        start: index * 5000, end: index * 5000 + 3000, text: `Line ${index}`,
      })),
    };
    await act(async () => {
      jobs = new Map([[id, { id, state: "done", error: null, progress: 100 }]]);
      listeners.forEach((listener) => listener());
    });
    expect(rows()).toEqual(["Confirmed Example", "Third PersonSuggested", "Chosen Name", "Them 3", "Them 4"]);
    expect(host.querySelectorAll('[data-testid="speaker-suggested"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="speaker-label"]')).toBeNull();
    // A signed-out, unowned copy must not consult the names file or use the previous owner's ledger.
    note.owner = null;
    await renderNote(null);
    expect(rows()).toEqual(["Me", "Them 1", "Them 2", "Them 3", "Them 4"]);
    expect(extras.calls).toEqual([`callNames.read:${id}`]);
  } finally {
    await act(async () => root.unmount());
    registerDesktopWhisperQueue(null);
    registerDesktopCaptureExtras(null);
    __setVoiceNotesForTests(null, { available: null });
    restoreDom();
  }
});

test("a signed-out device note copies timed text from the menu to the clipboard", async () => {
  const restoreDom = installDom();
  const fakeNotes = createFakeVoiceNotes();
  const note: VoiceNoteRecording = {
    id: "copied-note", startedAt: Date.now(), durationMs: 45_000, mimeType: "audio/mp4", sizeBytes: 4,
    silencedMs: 0, silencedEvents: 0, noSignalMs: 0,
    options: { transcriber: "on-device", identifySpeakers: true },
  };
  fakeNotes.controls.commitLegacy(note);
  await fakeNotes.plugin.putTranscript({ id: note.id, transcript: {
    version: 1, noteId: note.id, transcriber: "on-device", rev: 1, engine: "apple-speech",
    model: null, language: "en", outcome: "transcribed", diarized: true,
    segments: [{ start: 42_000, end: 44_000, text: "Let's begin.", speaker: "Speaker 1" }],
    createdAt: new Date().toISOString(),
  } });
  __setVoiceNotesForTests(fakeNotes.plugin, { available: true });
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={["/chat/capture/library/on-phone:copied-note"]}>
        <StaticRecorderProvider value={{ signedIn: false, available: true }}>
          <DeviceCaptureSurface did={null} offline={false} error={null} onSignIn={() => {}} onRetry={() => {}}
            screen={screenFor("/chat/capture/library/on-phone:copied-note")} />
        </StaticRecorderProvider>
      </MemoryRouter>);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const button = Array.from(host.querySelectorAll("button")).find((candidate) => candidate.textContent === "Copy with timestamps");
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
    expect(copied).toEqual(["[00:42] Speaker 1: Let's begin."]);
  } finally {
    await act(async () => root.unmount());
    __setVoiceNotesForTests(null, { available: null });
    restoreDom();
  }
});
