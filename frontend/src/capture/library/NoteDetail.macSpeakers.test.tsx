import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { people, recording, timeline, turns } from "@/lib/speakerNaming/localSpeakers.fixture";
import { writeSuggestSpeakerNames } from "@/lib/speakerNaming/suggestSpeakerNames";
import { useLocalThreadStorage } from "@/lib/threadStore";
import { loadWordFixes, resetWordFixesForTest } from "@/lib/wordFixes/wordFixesStore";
import { registerDesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import { createFakeDesktopCaptureExtras } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { __setVoiceNotesForTests, type LocalTranscript, type VoiceNoteRecording } from "@/lib/voiceNotes/nativeVoiceNotes";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import { emptyLedger } from "@/lib/voiceNotes/web/webStore";
import { registerDesktopWhisperQueue, type DesktopWhisperQueue } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { __resetCaptureEngineForTests, __setInstalledEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { DESKTOP_CAPABILITIES } from "@/lib/voiceNotes/desktop/desktopVoiceNotes";
import { localTranscriptToSave } from "@/lib/voiceNotes/voiceNoteStore";
import { NoteDetail } from "./NoteDetail";
import type { Library } from "./useLibrary";

const did = "did:test";
const id = recording.noteId;
let root: Root;
let restore: () => void;
let tcw: TinyCloudWeb;
let note: VoiceNoteRecording;
let transcript: LocalTranscript | null;
let finish: (id: string) => void;
let attempts: string[];
let requests: string[];
const originalFetch = globalThis.fetch;
const flag = import.meta.env.VITE_SPEAKER_NAME_SUGGESTIONS;
const noop = () => {};
const find = (testId: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
const questions = () => find("speaker-suggestion-name").map((el) => el.textContent);
const click = (id: string) => act(async () => find(id)[0]!.click());

beforeEach(async () => {
  restore = installDom({});
  import.meta.env.VITE_SPEAKER_NAME_SUGGESTIONS = "true";
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {} });
  requests = [];
  const forbidden = () => { requests.push("outbound"); throw new Error("local notes cannot use a remote service"); };
  globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
  tcw = { did, sql: { db: forbidden }, kv: { get: forbidden, put: forbidden } } as unknown as TinyCloudWeb;
  useLocalThreadStorage(tcw);
  await loadWordFixes(tcw);
  note = { id, owner: did, rev: 1, ledger: emptyLedger(), channels: 2, options: { transcriber: "on-device", identifySpeakers: false },
    startedAt: 0, durationMs: 60_000, mimeType: "audio/mp4", sizeBytes: 4, silencedMs: 0, silencedEvents: 0, noSignalMs: 0 };
  transcript = recording;
  __setInstalledEngineForTests("tauri", DESKTOP_CAPABILITIES);
  __setVoiceNotesForTests({ ...createFakeVoiceNotes().plugin, listPending: async () => ({ recordings: [note] }), getTranscript: async () => ({ transcript }),
    updateLedger: async ({ patch }) => { Object.assign(note.ledger!, patch); return { rev: ++note.rev! }; } }, { available: true });
  registerDesktopWhisperQueue({ onDone(listener: typeof finish) { finish = listener; return noop; } } as unknown as DesktopWhisperQueue);
  attempts = [];
  desktop();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
function desktop(enabled = true, markers: unknown = timeline) {
  const fake = createFakeDesktopCaptureExtras({ callNames: { enabled, permission: "granted", read: { [id]: people }, speaking: { [id]: markers } } });
  registerDesktopCaptureExtras({ ...fake.extras, channelDiarizer: { diarizeChannel: async (source, channel, download) => {
    attempts.push(`${source}:${channel}:${download}`); return turns;
  } } });
}
afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  registerDesktopWhisperQueue(null);
  registerDesktopCaptureExtras(null);
  __resetCaptureEngineForTests();
  __setVoiceNotesForTests(null, { available: null });
  resetWordFixesForTest();
  restore();
  if (flag === undefined) delete import.meta.env.VITE_SPEAKER_NAME_SUGGESTIONS;
  else import.meta.env.VITE_SPEAKER_NAME_SUGGESTIONS = flag;
  expect(requests).toEqual([]);
});
async function open(key = "new", saved?: Record<string, unknown>) {
  const item = { id: "row-1", sourceId: id, source: "exo-voice-note", title: "Synthetic call", startedAt: recording.createdAt, durationSecs: 60,
    ...(!saved ? { onPhone: true as const } : {}) };
  const library: Library = { status: "ready", listing: false, items: [item], all: [item], isCombinedMember: () => false, refresh: noop,
    filter: "all", setFilter: noop, retry: noop, note: { item, audio: null, reads: saved ? {
      metadata: { status: "ok", metadata: { transcription_engine: recording.engine, transcription_outcome: "transcribed", call_participants: people, ...saved } },
      transcript: { transcript: { status: "ok", sentences: localTranscriptToSave(recording).sentences }, provenance: null },
    } : {} } };
  await act(async () => root.render(<MemoryRouter><NoteDetail key={key} tcw={tcw} library={library} pushed={false} platform="tauri"
    transcription={undefined} onBack={noop} naming={{ consider: () => requests.push("consider"), suggest: () => requests.push("suggest"),
      cancelAll: noop, idle: async () => {} }} /></MemoryRouter>));
}

test("late local completion suggests once per speaker, edits and dismissals survive reopening without another audio pass", async () => {
  transcript = null;
  await open();
  expect(questions()).toEqual([]);
  transcript = recording;
  await act(async () => finish(id));
  expect(questions()).toEqual(["Suggested name: Dana Lee?", "Suggested name: Alex Example?"]);
  expect(note.ledger!.speakerNames).toBeUndefined();
  await click("speaker-suggestion-name");
  expect(find("speaker-suggestion-evidence")[0]!.textContent).toContain("speaking indicator");
  await click("speaker-suggestion-dismiss");
  await click("speaker-suggestion-use");
  expect(note.ledger!.speakerNames).toEqual({ "Them 2": "Alex Example" });
  await open("again");
  expect(questions()).toEqual([]);
  expect(find("speaker-label").map((el) => el.textContent)).toEqual(["Them 1", "Alex Example", "Them 1", "Alex Example"]);
  expect(attempts).toEqual(["rec-1:1:false"]);
  expect(JSON.stringify(localStorage)).not.toContain("Dana Lee");
});

test("accepting both and then resetting one does not automatically offer it again", async () => {
  await open();
  await click("speaker-suggestion-use");
  await click("speaker-suggestion-use");
  expect(note.ledger!.speakerNames).toEqual({ "Them 1": "Dana Lee", "Them 2": "Alex Example" });
  await click("speaker-label");
  await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Go back to Them 1")!.click());
  await open("reset");
  expect(questions()).toEqual([]);
  expect(find("speaker-label")[0]!.textContent).toBe("Them 1");
});

test("existing row respects manual names and rejected labels, introductions are not voiceprints", async () => {
  desktop(true, null);
  await open("saved", { speaker_names: { "Them 1": "Chosen Name" } });
  expect(questions()).toEqual(["Suggested name: Alex Example?"]);
  await click("speaker-suggestion-name");
  expect(find("speaker-suggestion-evidence")[0]!.textContent).toContain("My name is Alex Example.");
  expect(document.body.textContent).not.toContain("Matched by voiceprint");
  await open("dismissed", { speaker_names: { "Them 1": "Chosen Name" }, speaker_suggestions_made: { "Them 2": "earlier" } });
  expect(questions()).toEqual([]);
});

test("automatic preference off needs an explicit local run; revoking call access or changing owner blocks it", async () => {
  await writeSuggestSpeakerNames(tcw, false);
  await open();
  expect(attempts).toEqual([]);
  await click("note-suggest-names");
  expect(questions()).toHaveLength(2);
  desktop(false);
  await act(async () => writeSuggestSpeakerNames(tcw, true));
  await open("disabled");
  expect(questions()).toEqual([]);
  expect(find("local-speaker-status")[0]!.textContent).toContain("Accessibility");
  desktop();
  note.owner = "did:other";
  await open("other", {});
  expect(questions()).toEqual([]);
  expect(attempts).toEqual(["rec-1:1:false"]);
});
