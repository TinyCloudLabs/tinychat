// The Library's row (P1-8): a voice note is titled by its own words, "Voice note" without any, and its line is
// "7:16 PM · 0:14" inside a day (with "Today" outside one), so notes minutes apart tell apart; a note not yet in the
// space says "On this browser" or "Saving…". The same on the phone's Soft rows and the plain list.
import { beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { SoftHomeProvider } from "../home/softHome";
import { LibraryRow, libraryRowAsideDuration, libraryRowBadge, libraryRowMeta, libraryRowTitle, type LibraryItem } from "./LibraryRow";
import { RecordingRenameProvider } from "./rename/RecordingRename";
import type { NotePipeline } from "@/lib/voiceNotes/notePipeline";
import { resetWebCaptureState } from "@/test/webCaptureState";

// The badge names this device, so leave no phone engine installed by an earlier file in this process.
beforeEach(resetWebCaptureState);

const NOW = new Date(2026, 9, 10, 19, 30);
const voice = (patch: Partial<LibraryItem> = {}): LibraryItem => ({
  id: "row-1", source: "exo-voice-note", sourceId: "rec-1", title: "Voice note · Oct 10, 7:16 PM",
  startedAt: new Date(2026, 9, 10, 19, 16).toISOString(), durationSecs: 14, ...patch,
});
const meeting: LibraryItem = {
  id: "row-2", source: "fireflies", sourceId: "mtg-2", title: "Weekly sync", startedAt: new Date(2026, 9, 10, 14, 0).toISOString(), durationSecs: 1880,
};

function render(item: LibraryItem, options: { grouped?: boolean; soft?: boolean; pipeline?: NotePipeline; onRecentOpen?: (id: string) => void; renamable?: boolean } = {}) {
  const entry = <LibraryRow item={item} now={NOW} grouped={options.grouped ?? false} pipeline={options.pipeline} onRecentOpen={options.onRecentOpen} />;
  const row = options.renamable ? <RecordingRenameProvider tcw={null as never}>{entry}</RecordingRenameProvider> : entry;
  return renderToStaticMarkup(
    <MemoryRouter>
      {options.soft === false ? <ul>{row}</ul> : <SoftHomeProvider enabled issues={{}} onDismissIssue={() => true}>{row}</SoftHomeProvider>}
    </MemoryRouter>,
  );
}

describe("a voice note's row", () => {
  test("is titled by its first words, else Voice note, never by its date", () => {
    expect(libraryRowTitle(voice({ snippet: "Call the landlord" }))).toBe("Call the landlord");
    expect(libraryRowTitle(voice())).toBe("Voice note");
    expect(libraryRowTitle(voice({ title: null }))).toBe("Voice note");
    expect(libraryRowTitle(meeting)).toBe("Weekly sync");
  });

  test("says the time and the length, in a day's group and out of one", () => {
    expect(libraryRowMeta(voice(), NOW, true)).toBe("7:16 PM · 0:14");
    expect(libraryRowMeta(voice(), NOW, false)).toBe("Today 7:16 PM · 0:14");
    expect(libraryRowMeta(voice({ durationSecs: null }), NOW, true)).toBe("7:16 PM");
    expect(libraryRowMeta(meeting, NOW, true)).toBe("Fireflies · 2:00 PM");
  });

  test("keeps voice-note durations with the time and other durations in the aside", () => {
    expect(libraryRowAsideDuration(voice(), false)).toBeNull();
    expect(libraryRowAsideDuration(voice(), true)).toBe(14);
    expect(libraryRowAsideDuration(meeting, false)).toBe(1880);
  });

  test("two notes minutes apart read differently on a Soft row", () => {
    const a = render(voice({ snippet: "Call the landlord" }), { grouped: true });
    const b = render(voice({ id: "row-3", sourceId: "rec-3", startedAt: new Date(2026, 9, 10, 19, 21).toISOString(), durationSecs: 61 }), { grouped: true });
    expect(a).toContain(">Call the landlord</b>");
    expect(a).toContain(">7:16 PM\u00a0·\u00a00:14<");
    expect(b).toContain(">Voice note</b>");
    expect(b).toContain(">7:21 PM\u00a0·\u00a01:01<");
    expect(a).toContain('aria-label="Call the landlord. 7:16 PM · 0:14"');
    expect(a).not.toContain("Oct 10");
  });

  test("keeps the row link and rename pencil, clamps the preview, and groups the time with its duration", () => {
    const item = voice({ snippet: "No. Yeah. Of course.", durationSecs: 2691, metadata: { audio_stored: 0, audio_device_platform: "tauri" } });
    for (const soft of [true, false]) {
      const html = render(item, { grouped: true, soft, renamable: true });
      expect(html).toContain('href="/chat/capture/library/row-1"');
      expect(html).toContain('data-testid="recording-rename"');
      expect(html).not.toContain("lucide-chevron-right");
      expect(html).toContain("line-clamp-2");
      expect(html).toContain("Audio is on your Mac");
      expect(html).toContain("7:16 PM\u00a0·\u00a044:51");
    }
  });

  test("reads the same on the plain list", () => {
    const html = render(voice({ snippet: "Call the landlord" }), { grouped: true, soft: false });
    expect(html).toContain("Call the landlord");
    expect(html).toContain("7:16 PM\u00a0·\u00a00:14");
    expect(html).not.toContain("Oct 10");
    expect(html).not.toContain('<span class="tnum">0:14</span>');
  });
});

describe("a note not yet settled in the space", () => {
  test("says where a local note is without a stale Saving badge", () => {
    expect(libraryRowBadge(voice({ onPhone: true }))).toBe("On this browser");
    expect(libraryRowBadge(voice({ onPhone: true }), "on this Mac")).toBe("On this Mac");
    expect(libraryRowBadge(voice({ onPhone: true }), "in this browser")).toBe("In this browser");
    expect(libraryRowBadge(voice({ saving: true }))).toBeNull();
    expect(libraryRowBadge(voice())).toBeNull();
    expect(libraryRowBadge(meeting)).toBeNull();
  });

  test("shows track statuses on Soft rows and keeps the old badge in the plain list", () => {
    const onPhone = voice({ id: "on-phone:rec-1", onPhone: true, title: null });
    const active: NotePipeline = { steps: [
      { key: "phone", label: "On this browser", state: "done" },
      { key: "space", label: "In your space", state: "waiting", caption: "Waiting to upload" },
      { key: "transcript", label: "Transcript", state: "upcoming" },
      { key: "notes", label: "Notes", state: "skipped" },
    ], current: "space", done: false };
    const html = render(onPhone, { pipeline: active });
    expect(html).not.toContain('data-pipeline-halo=""');
    expect(html).toContain("Audio in your space: Waiting to upload");
    expect(html).toContain('data-pipeline-track-summary=""');
    expect(html).toContain("Audio: Waiting to upload");
    expect(html).not.toContain("row-badge");
    const done: NotePipeline = { steps: [
      { key: "phone", label: "On this browser", state: "done" },
      { key: "space", label: "In your space", state: "done" },
      { key: "transcript", label: "Transcript", state: "skipped" },
      { key: "notes", label: "Notes", state: "skipped" },
    ], current: null, done: true };
    expect(render(voice(), { pipeline: done })).not.toContain("data-pipeline-track-summary");
    expect(render(onPhone, { soft: false })).toContain('data-testid="row-badge"');
    expect(render(voice({ saving: true }))).not.toContain("Saving…");
    expect(render(voice())).not.toContain("row-badge");
  });
  test("Recent and Library distinguish durable pending, failed and skipped transcript states", () => {
    const pipeline = (state: "pending" | "failed" | "skipped"): NotePipeline => ({
      steps: [
        { key: "phone", label: "On this phone", state: "done" },
        { key: "space", label: "In your space", state: "done" },
        { key: "transcript", label: "Transcript", state: "skipped" },
        { key: "notes", label: "Notes", state: "skipped" },
      ],
      current: null,
      done: true,
      transcriptionState: state,
      ...(state === "failed" ? { transcriptionErrorCode: "recording_too_large" } : {}),
    });
    for (const [state, label] of [
      ["pending", "Pending"],
      ["failed", "Failed"],
      ["skipped", "Not transcribed"],
    ] as const) {
      expect(render(voice(), { pipeline: pipeline(state) })).toContain(`Transcript ${label}`);
      expect(render(voice(), { pipeline: pipeline(state), soft: false })).toContain(`Transcript ${label}`);
    }
    expect(render(voice(), { pipeline: pipeline("failed") })).toContain("Your recording is saved, but it&#x27;s too large for private transcription. The audio is kept, so nothing is lost.");
  });
});

describe("a pasted transcript's row", () => {
  const pasted = () => voice({ id: "row-pasted", sourceId: "paste-1", title: "Pasted", durationSecs: null,
    metadata: { source: "pasted", capture: "pasted" } });

  // It is a Library page, never the saved recording's sheet: the detail view never renders
  // SavedNote for it, so Recent must link to the note route like every other kind does.
  test("opens as a note page from Recent, not the saved-note sheet", () => {
    const html = render(pasted(), { onRecentOpen: () => undefined });
    expect(html).toContain('href="/chat/capture/library/row-pasted"');
    const recorded = render(voice(), { onRecentOpen: () => undefined });
    expect(recorded).not.toContain('href="/chat/capture/library/row-1"');
  });

  test("titled by its own title with the pasted source in its line", () => {
    expect(libraryRowTitle(pasted())).toBe("Pasted");
    expect(libraryRowMeta(pasted(), NOW, false)).toContain("Pasted transcript");
  });
});
