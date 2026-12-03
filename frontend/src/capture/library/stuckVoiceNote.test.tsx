import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { NoteDetailView } from "./NoteDetailView";

test("a saved voice note needing recovery shows a durable warning and private retry", () => {
  const html = renderToStaticMarkup(<MemoryRouter><NoteDetailView
    item={{ id: "row-1", source: "exo-voice-note", sourceId: "rec-1", title: "Voice note", startedAt: "2026-10-06T09:28:00.000Z", durationSecs: 42 }}
    listStatus="ready" metadata={{ status: "ok", metadata: { capture: { platform: "ios" }, audio: { stored: true, base: "b" }, transcription_outcome: "pending", transcription_recovery_state: "needs_attention" } }}
    transcript={{ status: "ok", sentences: [] }} audio={{ load: async () => null }} copyState="idle" onCopy={() => {}} onRetry={() => {}} pushed onBack={() => {}}
    transcription={{ availability: "available", consented: false, maxSeconds: 600, maxBytes: 186496800, jobs: new Map(), onTranscribe: () => {}, onTranscribePrivately: () => null, onTranscribeAgain: () => null, onConsent: () => {}, onTurnOff: () => {}, onRecheck: () => {} }}
  /></MemoryRouter>);
  expect(html).toContain("Not transcribed");
  expect(html).toContain("Try again");
  expect(html).toContain('role="alert"');
});
