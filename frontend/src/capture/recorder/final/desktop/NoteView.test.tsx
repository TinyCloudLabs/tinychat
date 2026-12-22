import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRecorderProvider, type RecorderValue } from "../../RecorderProvider";
import type { AudioInputsSource } from "../useAudioInputs";
import { NoteView, type NoteViewProps } from "./NoteView";
import { NoteViewSeedContext, type NoteViewSeed } from "./noteViewSeed";
import type { LiveTranscriptSnapshot } from "./useLiveTranscript";

const noop = () => {};
const recording: Partial<RecorderValue> = {
  phase: "recording",
  mic: { state: "recording", reason: null },
  elapsedMs: 42_000,
  audioMs: 42_000,
  startedAt: 0,
  sheetOpen: true,
  noteStatus: "ready",
};

const props = (over: Partial<NoteViewProps> = {}): NoteViewProps => ({
  layout: "desktop",
  md: "Ask Dana",
  onChange: noop,
  tab: "notes",
  onTabChange: noop,
  view: "write",
  onViewChange: noop,
  noteStatus: "ready",
  pending: false,
  saveFailed: false,
  onExpand: noop,
  onMinimise: noop,
  onDone: noop,
  ...over,
});

const html = (
  over: Partial<NoteViewProps> = {},
  value: Partial<RecorderValue> = recording,
  seed: NoteViewSeed = {},
) =>
  renderToStaticMarkup(
    <NoteViewSeedContext.Provider value={seed}>
      <StaticRecorderProvider value={value}>
        <NoteView {...props(over)} />
      </StaticRecorderProvider>
    </NoteViewSeedContext.Provider>,
  );

const sampleInputs: AudioInputsSource = {
  list: async () => ({
    inputs: [{ id: "mac", name: "MacBook Pro Microphone", kind: "built_in" }],
    selectedId: null,
    activeId: "mac",
  }),
  select: async () => {},
  subscribe: () => noop,
};

const sampleTranscript: LiveTranscriptSnapshot = {
  recordingId: "rec-test",
  status: "live",
  provider: "Apple Speech",
  reason: null,
  segments: [
    {
      id: "seg-1:a",
      channel: "remote",
      startMs: 5_000,
      endMs: 9_000,
      text: "Let us review the floating bar size.",
    },
    {
      id: "seg-1:b",
      channel: "mic",
      startMs: 11_000,
      endMs: 14_000,
      text: "Sure, shrinking it to a draggable pill.",
    },
  ],
  partials: [
    {
      channel: "mic",
      startMs: 15_000,
      endMs: 16_000,
      text: "and showing live speech",
    },
  ],
};

describe("NoteView", () => {
  test("Write and Preview tabs show which is open; Done, Expand and Minimise are there", () => {
    const out = html();
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain(">Write<");
    expect(out).toContain(">Preview<");
    expect(out).toContain("Done");
    expect(out).toContain(">Expand<");
    expect(out).toContain('aria-label="Minimise recorder"');
    expect(out).toContain('data-layout="desktop"');
  });

  test("the recorder stays under the note: timer and a pause control", () => {
    const out = html();
    expect(out).toContain('role="timer"');
    expect(out).toContain("0:42");
    expect(out).toContain("Pause recording");
  });

  test("a paused recording offers Resume", () => {
    const out = html({}, { ...recording, mic: { state: "paused", reason: "user" } });
    expect(out).toContain("Resume recording");
  });

  test("Preview shows the rendered note instead of the field", () => {
    const out = html({ view: "preview" });
    expect(out).not.toContain("<textarea");
    expect(out).toContain("pr-nprev");
  });

  test("a note still loading shows a wait line and mounts no field, so it cannot save over the loaded note", () => {
    const out = html({ noteStatus: "loading" }, { ...recording, noteStatus: "loading" });
    expect(out).toContain("pr-nwait");
    expect(out).not.toContain("<textarea");
    expect(out).toContain('data-shown="true"');
  });

  test("a note that failed to load and a save that failed are alerts", () => {
    expect(html({ noteStatus: "error" })).toContain('role="alert"');
    const failed = html({ saveFailed: true });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('data-shown="false"');
  });

  test("the saved cue hides while a write is pending", () => {
    expect(html({ pending: true })).toContain('data-shown="false"');
    expect(html({ pending: false })).toContain('data-shown="true"');
  });

  test("My notes and Transcript section tabs show selection and segment badge", () => {
    const out = html({}, { ...recording, recordingId: "rec-test" }, {
      inputs: sampleInputs,
      liveTranscript: sampleTranscript,
    });
    expect(out).toContain('role="tablist"');
    expect(out).toContain("My notes");
    expect(out).toContain("Transcript");
    expect(out).toContain('class="nv-tab-count">2<');
    expect(out).toContain("Live · Apple Speech");
  });

  test("Transcript tab shows neutral mic and remote bubbles, and streaming partial", () => {
    const out = html({}, { ...recording, recordingId: "rec-test" }, {
      inputs: sampleInputs,
      defaultTab: "transcript",
      liveTranscript: sampleTranscript,
    });
    expect(out).toContain('data-testid="desktop-live-transcript"');
    expect(out).toContain('data-channel="remote"');
    expect(out).toContain('data-channel="mic"');
    expect(out).toContain("Let us review the floating bar size.");
    expect(out).toContain("Sure, shrinking it to a draggable pill.");
    expect(out).toContain('data-partial="true"');
    expect(out).toContain("and showing live speech");
    expect(out).toContain("Listening");
  });

  test("unavailable live transcript explains fallback honestly, with nothing to press where it cannot be downloaded", () => {
    const out = html({}, { ...recording, recordingId: "rec-test" }, {
      inputs: sampleInputs,
      defaultTab: "transcript",
      liveTranscript: {
        recordingId: "rec-test",
        status: "unavailable",
        provider: null,
        reason: "Download a local speech model for live transcripts.",
        segments: [],
        partials: [],
      },
    });
    expect(out).toContain("Live transcript unavailable");
    expect(out).toContain("Download a local speech model for live transcripts.");
    expect(out).not.toContain("Capture settings");
    expect(out).not.toContain("Download live transcript");
  });

  test("degraded live transcript shows Live off badge instead of Paused while recording continues", () => {
    const out = html({}, { ...recording, recordingId: "rec-test" }, {
      inputs: sampleInputs,
      defaultTab: "transcript",
      liveTranscript: {
        recordingId: "rec-test",
        status: "degraded",
        provider: "Apple Speech",
        reason: "Live transcript is off for now. Full transcript runs when you stop.",
        segments: [],
        partials: [],
      },
    });
    expect(out).toContain('data-status="degraded"');
    expect(out).toContain(">Live off<");
    expect(out).not.toContain(">Paused<");
    expect(out).toContain("Live transcript is off for now. Full transcript runs when you stop.");
  });

  test("the tab comes from above: notes shows the note, transcript shows the transcript", () => {
    const seed = { inputs: sampleInputs, liveTranscript: sampleTranscript };
    const notes = html({ tab: "notes" }, { ...recording, recordingId: "rec-test" }, seed);
    expect(notes).toContain("<textarea");
    expect(notes).not.toContain('data-testid="desktop-live-transcript"');
    const transcript = html({ tab: "transcript" }, { ...recording, recordingId: "rec-test" }, seed);
    expect(transcript).toContain('data-testid="desktop-live-transcript"');
    expect(transcript).not.toContain("<textarea");
  });

  test("audio pill popover renders quick actions, mic level meter, Auto input, and settings link", () => {
    const out = html({}, { ...recording, recordingId: "rec-test" }, {
      inputs: sampleInputs,
      defaultAudioMenuOpen: true,
      liveTranscript: sampleTranscript,
    });
    expect(out).toContain('data-testid="desktop-audio-menu"');
    expect(out).toContain("Open transcript");
    expect(out).toContain("Pause recording");
    expect(out).toContain('role="meter"');
    expect(out).toContain("Auto");
    expect(out).toContain("Capture settings");
  });

  test("noteView.css uses TinyCloud palette tokens with no hardcoded hex colors", () => {
    const css = readFileSync(path.join(import.meta.dir, "noteView.css"), "utf8");
    expect(css).toContain("hsl(var(--live))");
    expect(css).toContain("hsl(var(--muted))");
    expect(css).toContain("hsl(var(--card))");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}/i);
  });
});
