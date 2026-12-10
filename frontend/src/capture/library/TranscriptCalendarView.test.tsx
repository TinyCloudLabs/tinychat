// The Library's recording calendar: shaded days, a day's recordings on hover or focus, and choosing a day shows only
// that day in the list until it is chosen again or cleared. Empty days are never choosable.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { installDom } from "@/test/dom";
import { SoftHomeProvider } from "../home/softHome";
import { LibraryListView } from "./LibraryListView";
import { CALENDAR_HIDDEN_KEY, DayPreview, newestFirst, setCalendarHidden, shortDay } from "./TranscriptCalendarView";
import { buildTranscriptCalendar } from "./transcriptCalendar";
import type { LibraryItem } from "./LibraryRow";
import type { LibraryFilter } from "./libraryKinds";

const noop = () => {};
const NOW = new Date(2026, 11, 9, 16, 0);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
const ITEMS: LibraryItem[] = [
  { id: "row-1", source: "exo-voice-note", sourceId: "rec-1", title: null, snippet: "Groceries and the dentist", startedAt: at(9, 9), durationSecs: 42 },
  { id: "row-2", source: "fireflies", sourceId: "ff-2", title: "Weekly sync", startedAt: at(9, 14), durationSecs: 1800 },
  { id: "row-3", source: "exo-upload", sourceId: "up-3", title: "Interview", startedAt: at(2, 11), durationSecs: null },
];

const hrefs = (root: ParentNode) => [...root.querySelectorAll("a[href]")].map((link) => link.getAttribute("href")).sort();

function Harness(props: { items?: LibraryItem[]; status?: "ready" | "failed" | "loading" }) {
  const [day, setDay] = useState<{ key: string; date: Date } | null>(null);
  const [filter, setFilter] = useState<LibraryFilter>("all");
  return (
    <MemoryRouter>
      <LibraryListView status={props.status ?? "ready"} items={props.items ?? ITEMS} filter={filter} onFilterChange={setFilter} onRetry={noop} now={NOW} day={day} onDayChange={setDay} />
    </MemoryRouter>
  );
}

describe("the recording calendar", () => {
  test("shades only days with recordings, names each with its count and length, and is off without onDayChange", () => {
    const html = renderToStaticMarkup(<Harness />);
    expect(html).toContain('data-testid="transcript-calendar"');
    expect(html).toContain("3 recordings in the last year");
    expect(html.match(/data-testid="calendar-day"/g)).toHaveLength(2);
    expect(html).toMatch(/data-day="2026-12-09"[^>]*data-level="4"/);
    expect(html).toMatch(/data-day="2026-12-02"[^>]*data-level="2"/);
    expect(html).toContain("2 recordings · 31 min");
    const plain = renderToStaticMarkup(
      <MemoryRouter><LibraryListView status="ready" items={ITEMS} filter="all" onFilterChange={noop} onRetry={noop} now={NOW} /></MemoryRouter>,
    );
    expect(plain).not.toContain("transcript-calendar");
  });

  test("hidden with nothing dated, and under Shared with me", () => {
    expect(renderToStaticMarkup(<Harness items={[]} />)).not.toContain("transcript-calendar");
    const shared = renderToStaticMarkup(
      <MemoryRouter><LibraryListView status="ready" items={ITEMS} filter="shared" onFilterChange={noop} onRetry={noop} now={NOW} onDayChange={noop}
        shared={{ status: "ready", records: [] } as never} /></MemoryRouter>,
    );
    expect(shared).not.toContain("transcript-calendar");
  });

  test("a day's preview: its date, count and length, and its recordings newest first, then how many more", () => {
    const many = [...ITEMS, ...[10, 11, 12].map((hour) => ({ ...ITEMS[1]!, id: `row-x${hour}`, title: `Standup ${hour}`, startedAt: at(9, hour) }))];
    const day = buildTranscriptCalendar(many, NOW).days.get("2026-12-09")!;
    const text = renderToStaticMarkup(<DayPreview day={day} />).replace(/<[^>]+>/g, "|");
    expect(text).toContain("5 recordings · 2 h 1 min");
    expect(text).toContain("Weekly sync");
    expect(text).toContain("Standup 12");
    expect(text.indexOf("Weekly sync")).toBeLessThan(text.indexOf("Standup 12"));
    expect(text).not.toContain("Groceries");
    expect(text).toContain("and 2 more");
  });

  test("newest first by the moment each started, across offsets and fractions of a second", () => {
    const rows = [
      { id: "a", startedAt: "2026-12-09T14:00:00-05:00" }, // 19:00Z
      { id: "b", startedAt: "2026-12-09T15:00:00Z" },
      { id: "c", startedAt: "2026-12-09T10:00:00.500Z" },
      { id: "d", startedAt: "2026-12-09T10:00:00Z" },
      { id: "e", startedAt: null },
    ];
    expect(newestFirst(rows).map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("capture-issue rows (recordings with no row yet, so no day) show for every day, not a chosen one", () => {
    const list = (day: { key: string; date: Date } | null) => renderToStaticMarkup(
      <MemoryRouter>
        <SoftHomeProvider enabled issues={{ "rec-lost": { kind: "recoveryFailed", detail: "x" } }} onDismissIssue={() => true}>
          <LibraryListView status="ready" items={ITEMS} filter="all" onFilterChange={noop} onRetry={noop} now={NOW} day={day} onDayChange={noop} />
        </SoftHomeProvider>
      </MemoryRouter>,
    );
    expect(list(null)).toContain('data-source-id="rec-lost"');
    expect(list({ key: "2026-12-02", date: new Date(2026, 11, 2) })).not.toContain('data-source-id="rec-lost"');
  });

  test("a day's name carries its year when it is not this year's", () => {
    expect(shortDay(new Date(2026, 11, 9), NOW)).not.toContain("2026");
    expect(shortDay(new Date(2025, 11, 9), NOW)).toContain("2025");
  });

  describe("in the page", () => {
    let restoreDom: () => void;
    let root: Root;
    let host: HTMLElement;
    beforeEach(() => {
      restoreDom = installDom();
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(() => {
      setCalendarHidden(false);
      act(() => root.unmount());
      host.remove();
      restoreDom();
    });
    const cell = (key: string) => host.querySelector<HTMLButtonElement>(`[data-day="${key}"]`)!;

    test("under a touch pointer the year shows density only: no day squares to tap", () => {
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: query === "(pointer: coarse)", media: query, onchange: null,
        addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
      })) as typeof window.matchMedia;
      try {
        act(() => root.render(<Harness />));
        expect(host.querySelector('[data-testid="transcript-calendar"]')).not.toBeNull();
        expect(host.querySelectorAll('[data-testid="calendar-day"]')).toHaveLength(0);
        const shades = [...host.querySelectorAll('[data-testid="calendar-day-shade"]')].map((shade) => shade.getAttribute("data-level"));
        expect(shades.sort()).toEqual(["2", "4"]);
        expect(hrefs(host)).toHaveLength(3);
      } finally {
        window.matchMedia = original;
      }
    });

    test("choosing a day lists only its recordings under a clearable chip; choosing it again shows every day", () => {
      act(() => root.render(<Harness />));
      expect(hrefs(host)).toHaveLength(3);
      act(() => cell("2026-12-09").click());
      expect(cell("2026-12-09").getAttribute("aria-pressed")).toBe("true");
      expect(hrefs(host)).toEqual(["/chat/capture/library/row-1", "/chat/capture/library/row-2"]);
      expect(host.querySelector('[data-testid="library-day-filter"]')?.textContent).toContain("Dec");
      act(() => cell("2026-12-09").click());
      expect(hrefs(host)).toHaveLength(3);
      act(() => cell("2026-12-02").click());
      expect(hrefs(host)).toEqual(["/chat/capture/library/row-3"]);
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="library-day-filter"] button')!.click());
      expect(hrefs(host)).toHaveLength(3);
      expect(host.querySelector('[data-testid="library-day-filter"]')).toBeNull();
    });

    test("a kind with nothing on the chosen day lets the day go instead of showing an empty list", () => {
      act(() => root.render(<Harness />));
      act(() => cell("2026-12-02").click());
      const meetings = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((radio) => radio.textContent?.includes("Meeting"))!;
      act(() => meetings.click());
      expect(host.querySelector('[data-testid="library-day-filter"]')).toBeNull();
      expect(host.querySelector('[data-testid="library-empty"]')).toBeNull();
      expect(hrefs(host)).toEqual(["/chat/capture/library/row-2"]);
    });

    test("Escape lets the chosen day go, and clearing the chip puts focus back on that day", () => {
      act(() => root.render(<Harness />));
      act(() => cell("2026-12-02").click());
      act(() => { cell("2026-12-02").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(host.querySelector('[data-testid="library-day-filter"]')).toBeNull();
      act(() => cell("2026-12-02").click());
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="library-day-filter"] button')!.click());
      expect(document.activeElement).toBe(cell("2026-12-02"));
    });

    test("a day the kind filter empties is let go even when the last refresh failed, and does not come back", () => {
      act(() => root.render(<Harness status="failed" />));
      act(() => cell("2026-12-02").click());
      const radio = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((item) => item.textContent?.includes(name))!;
      act(() => radio("Meeting").click());
      act(() => radio("All").click());
      expect(host.querySelector('[data-testid="library-day-filter"]')).toBeNull();
      expect(hrefs(host)).toHaveLength(3);
    });

    test("Hide calendar folds the grid to its count line, is remembered, and Show calendar brings it back", () => {
      const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
        getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      } });
      try {
      act(() => root.render(<Harness />));
      const toggle = () => host.querySelector<HTMLButtonElement>('[data-testid="calendar-toggle"]')!;
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      expect(toggle().textContent).toContain("Hide calendar");
      act(() => toggle().click());
      expect(host.querySelectorAll('[data-testid="calendar-day"]')).toHaveLength(0);
      expect(host.querySelector('[data-testid="transcript-calendar"]')?.textContent).toContain("3 recordings in the last year");
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      expect(toggle().textContent).toContain("Show calendar");
      expect(localStorage.getItem(CALENDAR_HIDDEN_KEY)).toBe("1");
      expect(hrefs(host)).toHaveLength(3);
      act(() => toggle().click());
      expect(host.querySelectorAll('[data-testid="calendar-day"]')).toHaveLength(2);
      expect(localStorage.getItem(CALENDAR_HIDDEN_KEY)).toBeNull();
      } finally {
        if (had) Object.defineProperty(globalThis, "localStorage", had);
        else delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    });

    test("one day is in the tab order, and the arrow keys move between days with recordings", () => {
      act(() => root.render(<Harness />));
      expect(cell("2026-12-09").tabIndex).toBe(0);
      expect(cell("2026-12-02").tabIndex).toBe(-1);
      act(() => cell("2026-12-09").focus());
      act(() => { cell("2026-12-09").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
      expect(document.activeElement).toBe(cell("2026-12-02"));
    });
  });
});
