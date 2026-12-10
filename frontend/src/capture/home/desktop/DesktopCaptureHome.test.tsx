// The desktop Capture home: the markup of each state, rendered statically.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { PlatformContext, type AppPlatform } from "@/lib/platform";
import { installDom } from "@/test/dom";
import { localDayKey } from "../../library/transcriptCalendar";
import type { RecentFilter } from "./desktopRecent";
import type { InProgressRowsViewProps } from "../../InProgressRows";
import type { RecorderCaptureIssue } from "../../recorder/recorderReducer";
import type { LibraryItem } from "../../library/LibraryRow";
import type { NotePipeline } from "@/lib/voiceNotes/notePipeline";
import {
  StaticRecorderProvider,
  type RecorderValue,
} from "../../recorder/RecorderProvider";
import {
  registerDesktopWhisperQueue,
  type DesktopWhisperJob,
  type DesktopWhisperQueue,
} from "@/lib/voiceNotes/desktop/desktopWhisper";
import { retryWhisperJob } from "@/capture/library/DesktopWhisperStatus";
import { dismissNotice } from "../captureIssues";
import { HOME_COPY } from "../homeCopy";
import {
  DesktopCaptureHome,
  DismissControl,
  FilterChips,
  RecentRow,
  RecentView,
  WhisperRetryControl,
  type DesktopCaptureHomeProps,
} from "./DesktopCaptureHome";

const noop = () => {};
const NOW = new Date(2026, 9, 9, 9, 41);
const idle: InProgressRowsViewProps = {
  upload: null,
  paused: null,
  meetings: [],
  busyId: null,
  onOpenUpload: noop,
  onContinue: noop,
  onOpenMeeting: noop,
  onEnd: noop,
};
const voice = (count: number): InProgressRowsViewProps => ({
  ...idle,
  voice: {
    listing: { state: "ok", count },
    saving: false,
    lastError: null,
    limitNotice: null,
    onSaveNow: noop,
  },
});
const note = (i: number): LibraryItem => ({
  id: `row-${i}`,
  source: "exo-voice-note",
  sourceId: `rec-${i}`,
  title: `Voice note · Oct 9, 1:${50 - i} AM`,
  startedAt: new Date(2026, 9, 9, 1, 50 - i).toISOString(),
  durationSecs: 60 * i + 5,
});

function home(
  options: {
    platform?: AppPlatform;
    layout?: "rail" | "desktop";
    recorder?: Partial<RecorderValue>;
    props?: Partial<DesktopCaptureHomeProps>;
  } = {},
) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <PlatformContext.Provider value={options.platform ?? "tauri"}>
        <StaticRecorderProvider value={options.recorder}>
          <DesktopCaptureHome
            tcw={{} as TinyCloudWeb}
            backendUrl="http://localhost"
            sessionStore={{} as SessionStore}
            layout={options.layout ?? "desktop"}
            inProgress={idle}
            recent={{ status: "ready", items: [] }}
            onRetryRecent={noop}
            onUpload={noop}
            onMeeting={noop}
            now={NOW}
            {...options.props}
          />
        </StaticRecorderProvider>
      </PlatformContext.Provider>
    </MemoryRouter>,
  );
}

describe("header", () => {
  test("Capture, Library, and the settings button", () => {
    const html = home();
    expect(html).toMatch(/<h1[^>]*>[\s\S]*>Capture<\/span>[\s\S]*<\/h1>/);
    expect(html).toContain('class="sticky top-0 z-10 border-b bg-background');
    expect(html).toContain('href="/chat/capture/library"');
    expect(html).toContain('data-testid="capture-settings-button"');
  });

  test("the web has the button too (microphone only); the desktop app and the web both can connect meetings", () => {
    const html = home({ platform: "web" });
    expect(html).toContain('data-testid="capture-settings-button"');
    expect(html).toContain("Connect existing meetings");
  });
});

describe("hero", () => {
  test("idle: a decorative ring (40 ticks, aria-hidden, out of the tab order) and Start recording", () => {
    const html = home();
    expect(html).toMatch(/<div class="dch-ring" aria-hidden="true">/);
    expect(html).toContain('aria-label="Start recording a voice note"');
    expect(html).toContain(">Start recording<");
    expect(html).toContain('data-testid="voice-note-record"');
    expect(html).not.toContain("Back to recording");
  });

  test("Start waits until the recorder has heard what is already running", () => {
    expect(home({ recorder: { ready: false } })).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="voice-note-record"/,
    );
  });

  test("docked: Back to recording · m:ss, no ring, no announcement of its own", () => {
    const html = home({ recorder: { phase: "recording", elapsedMs: 42_000 } });
    expect(html).toContain("Back to recording");
    expect(html).toContain("0:42");
    expect(html).toContain('data-testid="capture-open-recorder"');
    expect(html).toContain('aria-label="Back to recording"');
    expect(html).not.toContain(">Start recording<");
    expect(html).not.toContain('aria-hidden="true" disabled');
    expect(html).not.toContain("aria-live");
  });
});

describe("actions", () => {
  test("Upload and Meeting; Meeting is left out while the notetaker is dark", () => {
    const html = home();
    expect(html).toContain('data-testid="capture-upload"');
    expect(html).toContain('data-testid="capture-meeting"');
    expect(home({ props: { onMeeting: undefined } })).not.toContain(
      'data-testid="capture-meeting"',
    );
  });
});

describe("the unsaved-voice-notes card", () => {
  test("the desktop app: a count, 'Not in your space yet' and Save now", () => {
    const html = home({ props: { inProgress: voice(2) } });
    expect(html).toContain("2 voice notes on this Mac");
    expect(html).toContain("Not in your space yet");
    expect(html).toContain('data-testid="voice-note-retry"');
    expect(html).not.toContain("on this phone");
  });

  test("the web at a desktop layout: the same card, in this browser, with Save now", () => {
    for (const layout of ["rail", "desktop"] as const) {
      const html = home({
        platform: "web",
        layout,
        props: { inProgress: voice(2) },
      });
      expect(html).toContain('data-testid="voice-note-pending"');
      expect(html).toContain("2 voice notes in this browser");
      expect(html).toContain('data-testid="voice-note-retry"');
      expect(html).not.toContain("this Mac");
      expect(html).not.toContain("on this phone");
    }
  });

  test("a web save that failed (820 px, the rail): the error stays on the card beside Save now", () => {
    const failed: InProgressRowsViewProps = {
      ...idle,
      voice: {
        listing: { state: "ok", count: 1 },
        saving: false,
        lastError: "Couldn't reach your space",
        limitNotice: null,
        onSaveNow: noop,
      },
    };
    const html = home({
      platform: "web",
      layout: "rail",
      props: { inProgress: failed },
    });
    expect(html).toContain("1 voice note in this browser");
    expect(html).toContain("Couldn&#x27;t reach your space");
    expect(html).toMatch(/<button[^>]*data-testid="voice-note-retry"/);
    expect(html).not.toMatch(
      /<button[^>]*data-testid="voice-note-retry"[^>]*disabled/,
    );
  });

  test("a phone or tablet app at a medium width says this device, never this Mac or this phone", () => {
    for (const platform of ["ios", "android"] as const) {
      const html = home({
        platform,
        layout: "rail",
        props: { inProgress: voice(3) },
      });
      expect(html).toContain(`${platform === "ios" ? "3 voice notes on this iPhone" : "3 voice notes on this Android phone"}`);
      expect(html).toContain('data-testid="voice-note-retry"');
      expect(html).not.toContain("this Mac");
      expect(html).not.toContain("on this phone");
    }
  });

  test("a failed-recording row on a tablet says this device", () => {
    const html = home({
      platform: "android",
      layout: "rail",
      recorder: {
        captureIssues: { saving: { kind: "finalization_timed_out" } },
      },
    });
    expect(html).toContain("Saving… · kept on this Android phone");
    expect(html).not.toContain("this Mac");
  });

  test("a pending-note listing that failed keeps a place-specific row with Try again, never the raw cause", () => {
    for (const [platform, where] of [
      ["tauri", "this Mac"],
      ["web", "this browser"],
      ["android", "this Android phone"],
    ] as const) {
      const failed: InProgressRowsViewProps = {
        ...idle,
        voice: {
          listing: {
            state: "error",
            message: "NativeError: SQLITE_BUSY at VoiceNotes.listPending",
          },
          saving: false,
          lastError: null,
          limitNotice: null,
          onSaveNow: noop,
        },
      };
      const html = home({
        platform,
        layout: "rail",
        props: { inProgress: failed },
      });
      expect(html).toContain('data-testid="voice-note-list-failed"');
      expect(html).toContain(`Couldn&#x27;t check ${where} for unsaved notes`);
      expect(html).toMatch(/<button[^>]*data-testid="voice-note-list-retry"/);
      expect(html).not.toContain("SQLITE_BUSY");
      expect(html).not.toContain("this phone");
    }
  });

  test("nothing waiting, no card", () => {
    expect(home({ props: { inProgress: voice(0) } })).not.toContain(
      "voice-note-pending",
    );
  });
});

describe("Recent", () => {
  test("the recording calendar sits under the filters, and a chosen day lists only its recordings under a clearable chip", () => {
    const older: LibraryItem = { ...note(2), id: "row-old", startedAt: new Date(2026, 9, 2, 10).toISOString() };
    const all = home({ props: { recent: { status: "ready", items: [note(1), older] } } });
    expect(all).toContain('data-testid="transcript-calendar"');
    expect(all).toContain('data-testid="calendar-toggle"');
    expect(all.indexOf("recent-filter-all")).toBeLessThan(all.indexOf("transcript-calendar"));
    expect(all.match(/data-testid="calendar-day"/g)).toHaveLength(2);
    const day = renderToStaticMarkup(
      <MemoryRouter>
        <PlatformContext.Provider value="tauri">
          <RecentView status="ready" items={[note(1), older]} issues={{}} filter="all" onFilter={noop} onRetry={noop}
            onDismiss={() => true} onOpenIssue={noop} now={NOW} day={{ key: "2026-10-02", date: new Date(2026, 9, 2) }} onDay={noop} />
        </PlatformContext.Provider>
      </MemoryRouter>,
    );
    expect(day).toContain('data-testid="recent-day-filter"');
    expect(day).toContain("Clear filter: ");
    expect(day).toContain('href="/chat/capture/library/row-old"');
    expect(day).not.toContain('href="/chat/capture/library/row-1"');
  });

  test("a chosen day keeps its recordings' own failure notices, but not rows with no recording yet", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <PlatformContext.Provider value="tauri">
          <RecentView status="ready" items={[note(1)]} filter="all" onFilter={noop} onRetry={noop}
            issues={{ "rec-1": { kind: "recoveryFailed", detail: "x" }, orphan: { kind: "recoveryFailed", detail: "y" } }}
            onDismiss={() => true} onOpenIssue={noop} now={NOW} day={{ key: localDayKey(NOW), date: NOW }} onDay={noop} />
        </PlatformContext.Provider>
      </MemoryRouter>,
    );
    expect(html).toContain('data-testid="recent-day-filter"');
    expect(html).toContain("Needs attention");
    expect(html).not.toContain('href="/chat/capture/library/row-1"');
    expect(html).not.toContain('data-source-id="orphan"');
  });

  test("a day the kind filter empties is let go, and does not come back on All", () => {
    const restore = installDom();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const meeting: LibraryItem = { id: "row-m", source: "fireflies", sourceId: "ff-1", title: "Sync", startedAt: new Date(2026, 9, 2, 10).toISOString(), durationSecs: 60 };
    function Harness() {
      const [filter, setFilter] = useState<RecentFilter>("all");
      const [day, setDay] = useState<{ key: string; date: Date } | null>(null);
      return (
        <MemoryRouter>
          <PlatformContext.Provider value="tauri">
            <RecentView status="ready" items={[note(1), meeting]} issues={{}} filter={filter} onFilter={setFilter} onRetry={noop}
              onDismiss={() => true} onOpenIssue={noop} now={NOW} day={day} onDay={setDay} />
          </PlatformContext.Provider>
        </MemoryRouter>
      );
    }
    try {
      act(() => root.render(<Harness />));
      act(() => host.querySelector<HTMLButtonElement>(`[data-day="${localDayKey(NOW)}"]`)!.click());
      expect(host.querySelector('[data-testid="recent-day-filter"]')).not.toBeNull();
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="recent-filter-meeting"]')!.click());
      expect(host.querySelector('[data-testid="recent-day-filter"]')).toBeNull();
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="recent-filter-all"]')!.click());
      expect(host.querySelector('[data-testid="recent-day-filter"]')).toBeNull();
      expect(host.querySelectorAll('[data-testid="recent-item"]')).toHaveLength(2);
    } finally {
      act(() => root.unmount());
      host.remove();
      restore();
    }
  });

  test("empty: one dim line", () => {
    expect(home()).toContain("Your recordings appear here");
  });

  test("rows under their day: tile, title, meta, duration and chevron, one link", () => {
    const html = home({
      props: { recent: { status: "ready", items: [note(1)] } },
    });
    expect(html).toContain(">Today<");
    expect(html).toContain('href="/chat/capture/library/row-1"');
    expect(html).toContain("1:05");
    expect(html).toContain('data-testid="recent-item"');
  });

  test("voice notes read as their own words or Voice note, then time and length, and one not in the space says where it is", () => {
    const onDevice: LibraryItem = { ...note(1), id: "on-phone:rec-1", title: null, onPhone: true };
    const html = home({ props: { recent: { status: "ready", items: [{ ...note(2), snippet: "Call the landlord" }, onDevice] } } });
    expect(html).toContain(">Call the landlord</b>");
    expect(html).toContain(">Voice note</b>");
    expect(html).toContain(">1:48 AM · 2:05<");
    expect(html).not.toContain("Oct 9, 1:4");
    expect(html.match(/data-testid="row-badge"/g)).toHaveLength(1);
    expect(html).toContain(">On this Mac<");
    expect(home({ platform: "web", props: { recent: { status: "ready", items: [onDevice] } } })).toContain(">In this browser<");
  });

  test("a voice note with part of its audio missing says so, and offers Dismiss", () => {
    const html = home({
      recorder: {
        captureIssues: { "rec-1": { kind: "partial_audio", missingMs: 3000 } },
      },
      props: { recent: { status: "ready", items: [note(1), note(2)] } },
    });
    expect(html).toContain(
      "Saved — part of this recording couldn&#x27;t be written",
    );
    expect(html.match(/data-testid="capture-issue-dismiss"/g)).toHaveLength(1);
    expect(html).toContain(
      "Dismiss the notice for Voice note",
    );
    expect(html).not.toContain("Needs attention");
  });

  test("a recording with no Library row yet shows its failure, never its detail", () => {
    const html = home({
      recorder: {
        captureIssues: {
          orphan: { kind: "recoveryFailed", detail: "ENOSPC /var/x" },
        },
      },
    });
    expect(html).toContain("Couldn&#x27;t recover this recording");
    expect(html).toContain("Needs attention");
    expect(html).not.toContain("ENOSPC");
    expect(html).not.toContain("capture-issue-dismiss");
  });

  test("an orphan with partial audio is a voice note row with Dismiss", () => {
    const html = home({
      recorder: { captureIssues: { orphan: { kind: "partial_audio" } } },
    });
    expect(html).toContain(">Voice note<");
    expect(html).toContain(
      "Saved — part of this recording couldn&#x27;t be written",
    );
    expect(html).toContain('data-testid="capture-issue-dismiss"');
    expect(html).not.toContain("Your recordings appear here");
  });

  test("a Dismiss that is not saved (false, or a throw) is the phone sheet's inline alert beside the button, which stays", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcomes = [
        dismissNotice("rec-1", () => false),
        dismissNotice("rec-1", () => {
          throw new Error("native: storage unavailable");
        }),
      ];
      expect(outcomes).toEqual([
        HOME_COPY.dismissFailed,
        HOME_COPY.dismissFailed,
      ]);
      expect(error).toHaveBeenCalledTimes(2);
      for (const outcome of outcomes) {
        const html = renderToStaticMarkup(
          <DismissControl
            label="Dismiss the notice for X"
            error={outcome}
            onDismiss={noop}
          />,
        );
        expect(html).toContain('role="alert"');
        expect(html).toContain('data-testid="capture-issue-error"');
        expect(html).toContain(HOME_COPY.dismissFailed.replace("'", "&#x27;"));
        expect(html).toContain('data-testid="capture-issue-dismiss"');
        const id = /aria-describedby="([^"]+)"/.exec(html)?.[1];
        expect(id).toBeDefined();
        expect(html).toContain(`id="${id}"`);
      }
    } finally {
      error.mockRestore();
    }
  });

  test("a Dismiss with nothing to report shows no alert", () => {
    const html = renderToStaticMarkup(
      <DismissControl
        label="Dismiss the notice for X"
        error={null}
        onDismiss={noop}
      />,
    );
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("aria-describedby");
    expect(html).toContain('data-testid="capture-issue-dismiss"');
  });

  test("loading and failed keep their own states", () => {
    expect(
      home({ props: { recent: { status: "loading", items: [] } } }),
    ).toContain("Loading your recent captures…");
    const failed = home({ props: { recent: { status: "failed", items: [] } } });
    expect(failed).toContain("Couldn’t load your recent captures.");
    expect(failed).not.toContain("Your recordings appear here");
  });
});

describe("failed recordings", () => {
  const lost: RecorderCaptureIssue = {
    kind: "recoveryFailed",
    detail: "ENOSPC /var/x",
  };
  const rowsOf = (html: string) => html.split("<li ").slice(1);

  test("a recording with no Library row yet is one button that opens its sheet, with the issue in its label", () => {
    const html = home({ recorder: { captureIssues: { orphan: lost } } });
    const row = rowsOf(html).find((li) =>
      li.includes('data-source-id="orphan"'),
    )!;
    expect(row).toMatch(/<button type="button" class="soft-row"/);
    expect(row).toContain(
      "Couldn&#x27;t recover this recording. Needs attention. Opens details",
    );
    expect(row).not.toContain("<a ");
    expect(row).not.toContain("ENOSPC");
  });

  test("a Library voice note whose recording failed is a button too, not a link to its note", () => {
    const html = home({
      recorder: { captureIssues: { "rec-1": lost } },
      props: { recent: { status: "ready", items: [note(1), note(2)] } },
    });
    const failed = rowsOf(html).find((li) =>
      li.includes('data-source-id="rec-1"'),
    )!;
    expect(failed).toMatch(/<button type="button" class="soft-row"/);
    expect(failed).not.toContain('href="/chat/capture/library/row-1"');
    const fine = rowsOf(html).find((li) =>
      li.includes('data-source-id="rec-2"'),
    )!;
    expect(fine).toContain('href="/chat/capture/library/row-2"');
  });

  test("a write failure opens its sheet; a parked recording is a row with its audio kept", () => {
    const html = home({
      recorder: { captureIssues: { w: { kind: "write_failed", detail: "x" } } },
    });
    expect(
      rowsOf(html).find((li) => li.includes('data-source-id="w"')),
    ).toMatch(/<button /);
    const parked = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <RecentRow
            entry={{ type: "issue", id: "p", issue: { kind: "quarantined" } }}
            now={NOW}
            grouped={false}
            onDismiss={() => true}
            onOpenIssue={noop}
          />
        </ul>
      </MemoryRouter>,
    );
    expect(parked).toContain(
      "Couldn&#x27;t recover this recording · audio kept",
    );
    expect(parked).toMatch(/<button /);
  });

  test("a timed-out save stays the saving row, and partial audio keeps Dismiss: neither opens a sheet", () => {
    const html = home({
      recorder: {
        captureIssues: {
          saving: { kind: "finalization_timed_out" },
          "rec-1": { kind: "partial_audio" },
        },
      },
      props: { recent: { status: "ready", items: [note(1)] } },
    });
    const saving = rowsOf(html).find((li) =>
      li.includes('data-source-id="saving"'),
    )!;
    expect(saving).toContain("Saving… · kept on this Mac");
    expect(saving).toContain('role="group"');
    expect(saving).not.toMatch(/<button /);
    expect(saving).not.toContain("Needs attention");
    const partial = rowsOf(html).find((li) =>
      li.includes('data-source-id="rec-1"'),
    )!;
    expect(partial).toContain('data-testid="capture-issue-dismiss"');
    expect(partial).not.toContain("Opens details");
  });

  test("Recent is where focus lands when a failed row goes: its heading is focusable and marked", () => {
    const html = home();
    expect(html).toMatch(
      /<section[^>]*data-return-focus=""[^>]*data-testid="capture-recent"/,
    );
    expect(html).toMatch(
      /<h2 id="dch-recent-title"[^>]*tabindex="-1"[^>]*data-return-focus-target=""/,
    );
  });
});

describe("filter chips", () => {
  test("a toggle group: the active chip is pressed and checked", () => {
    const html = renderToStaticMarkup(
      <FilterChips value="note" onChange={noop} />,
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Filter recent captures"');
    expect(html).toMatch(/aria-pressed="true"[^>]*><svg[^>]*>.*<\/svg>Notes/);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
  });
});

describe("a row", () => {
  test("a voice note's row carries its recording id", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <RecentRow
            entry={{
              type: "item",
              item: note(3),
              startedAt: note(3).startedAt,
            }}
            now={NOW}
            grouped
            onDismiss={() => true}
            onOpenIssue={noop}
          />
        </ul>
      </MemoryRouter>,
    );
    expect(html).toContain('data-source-id="rec-3"');
  });
  test("a persisted transcript outcome appears in desktop Recent", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <RecentRow
            entry={{ type: "item", item: note(4), startedAt: note(4).startedAt }}
            now={NOW}
            grouped
            pipeline={{
              steps: [
                { key: "phone", label: "Audio on this phone", state: "done" },
                { key: "space", label: "Audio in your space", state: "done" },
                { key: "transcript", label: "Transcript", state: "skipped" },
                { key: "notes", label: "Notes", state: "skipped" },
              ],
              current: null,
              done: true,
              transcriptionState: "failed",
            } satisfies NotePipeline}
            onDismiss={() => true}
            onOpenIssue={noop}
          />
        </ul>
      </MemoryRouter>,
    );
    expect(html).toContain("Transcript Failed");
  });
});

describe("a row with an after-stop Whisper job", () => {
  afterEach(() => registerDesktopWhisperQueue(null));
  const rowFor = (
    job: DesktopWhisperJob | null,
    entry = {
      type: "item" as const,
      item: note(3),
      startedAt: note(3).startedAt,
    },
  ) => {
    const jobs = new Map(job ? [[job.id, job]] : []);
    registerDesktopWhisperQueue({
      snapshot: () => jobs,
      subscribe: () => noop,
    } as unknown as DesktopWhisperQueue);
    return renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <RecentRow
            entry={entry}
            now={NOW}
            grouped
            onDismiss={() => true}
            onOpenIssue={noop}
          />
        </ul>
      </MemoryRouter>,
    );
  };
  const job = (patch: Partial<DesktopWhisperJob>): DesktopWhisperJob => ({
    id: "rec-3",
    state: "queued",
    error: null,
    progress: null,
    ...patch,
  });

  test("shows waiting, progress and a failure in the meta line, and links to the note", () => {
    expect(rowFor(job({ state: "queued" }))).toContain(
      "Waiting to transcribe on this Mac",
    );
    expect(rowFor(job({ state: "transcribing", progress: 61 }))).toContain(
      "Transcribing on this Mac · 61%",
    );
    const failed = rowFor(job({ state: "failed", error: "raw detail" }));
    expect(failed).toContain("Couldn’t transcribe on this Mac");
    expect(failed).toContain('data-failed="true"');
    expect(failed).not.toContain("raw detail");
    expect(failed).toContain('href="/chat/capture/library/row-3"');
  });

  test("a finished job, another note's job, or no queue leaves the row as it was", () => {
    const plain = rowFor(null);
    expect(rowFor(job({ state: "done" }))).toBe(plain);
    expect(rowFor(job({ id: "other", state: "failed" }))).toBe(plain);
    registerDesktopWhisperQueue(null);
    expect(
      renderToStaticMarkup(
        <MemoryRouter>
          <ul>
            <RecentRow
              entry={{
                type: "item",
                item: note(3),
                startedAt: note(3).startedAt,
              }}
              now={NOW}
              grouped
              onDismiss={() => true}
              onOpenIssue={noop}
            />
          </ul>
        </MemoryRouter>,
      ),
    ).toBe(plain);
  });

  test("a failed job gets a Retry button beside the row link, not inside it; other states and rows get none", () => {
    const failed = rowFor(job({ state: "failed", error: "raw detail" }));
    expect(failed).toContain('data-testid="recent-whisper-retry"');
    expect(failed).toContain(
      'aria-label="Retry transcribing Voice note on this Mac"',
    );
    expect(failed).not.toContain('role="alert"');
    const link = failed.match(/<a [^>]*>[\s\S]*?<\/a>/)![0];
    expect(link).not.toContain("Retry");
    expect(failed.indexOf("recent-whisper-retry")).toBeGreaterThan(
      failed.indexOf("</a>"),
    );
    expect(rowFor(job({ state: "queued" }))).not.toContain(
      "recent-whisper-retry",
    );
    expect(rowFor(job({ state: "transcribing", progress: 5 }))).not.toContain(
      "recent-whisper-retry",
    );
    expect(rowFor(job({ state: "done" }))).not.toContain(
      "recent-whisper-retry",
    );
    expect(rowFor(job({ id: "other", state: "failed" }))).not.toContain(
      "recent-whisper-retry",
    );
    expect(
      rowFor(job({ state: "failed" }), {
        type: "item",
        item: note(3),
        startedAt: note(3).startedAt,
        issue: { kind: "write_failed", detail: "x" },
      } as never),
    ).not.toContain("recent-whisper-retry");
  });

  test("the Retry control: a failed retry shows a generic alert, never the raw job error", () => {
    const control = (error: boolean) =>
      renderToStaticMarkup(
        <WhisperRetryControl label="Retry it" error={error} onRetry={noop} />,
      );
    expect(control(false)).not.toContain('role="alert"');
    const failed = control(true);
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Couldn’t start the retry. Try again.");
    expect(failed).toContain("aria-describedby");
    expect(rowFor(job({ state: "failed", error: "raw detail" }))).not.toContain(
      "raw detail",
    );
  });

  test("Retry calls the queue's retry for that note, and a refusal reaches the alert path", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const retries: string[] = [];
    let refuse = false;
    registerDesktopWhisperQueue({
      snapshot: () => new Map(),
      subscribe: () => noop,
      retry: async (id: string) => {
        retries.push(id);
        if (refuse) throw new Error("raw detail");
      },
    } as unknown as DesktopWhisperQueue);
    const failures: string[] = [];
    retryWhisperJob("rec-3", () => failures.push("x"));
    await Bun.sleep(0);
    expect(retries).toEqual(["rec-3"]);
    expect(failures).toEqual([]);
    refuse = true;
    retryWhisperJob("rec-3", () => failures.push("x"));
    await Bun.sleep(0);
    expect(failures).toEqual(["x"]);
    error.mockRestore();
  });

  test("a recording failure keeps its own row, whatever the job says", () => {
    const html = rowFor(job({ state: "transcribing", progress: 5 }), {
      type: "item",
      item: note(3),
      startedAt: note(3).startedAt,
      issue: { kind: "write_failed", detail: "x" },
    } as never);
    expect(html).not.toContain("Transcribing on this Mac");
  });
});
