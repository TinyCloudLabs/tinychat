/**
 * Debug/CI Feed performance fixture entrypoint.
 * Query params:
 *   ?mode=device-copy|sweep&needs=108&updates=12&mix=mixed&syncs=0&view=compact&network=deferred&remote=
 */
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { FeedViewEntries } from "@/feed/FeedView";
import { markExo, readExoMarks, type ExoPerfMarkRecord } from "@/lib/perfMarks";
import {
  buildSnapshot,
  DEFAULT_PERF_ACCOUNT,
  perfSource,
  seedLocalFeedSnapshot,
} from "./feedFixture";
import { storeFixture } from "./feedStoreFixture";
import "@/index.css";

markExo("exo:boot");

const query = new URLSearchParams(location.search);
const mode = query.get("mode") === "sweep" ? "sweep" : "device-copy";
const cardsParam = query.get("cards");
const parsedCards = cardsParam ? Number(cardsParam) : null;
const needs = parsedCards !== null && Number.isFinite(parsedCards) && parsedCards > 0
  ? Math.max(1, Math.round(parsedCards * 0.9))
  : Number(query.get("needs") ?? 108);
const updates = parsedCards !== null && Number.isFinite(parsedCards) && parsedCards > 0
  ? Math.max(0, parsedCards - needs)
  : Number(query.get("updates") ?? 12);
const mix = query.get("mix") ?? "mixed";
const syncs = Number(query.get("syncs") ?? (mode === "sweep" ? 2 : 0));
const view = query.get("view");
if (view) {
  try {
    localStorage.setItem("tinychat:feed-view-mode:v1", view);
  } catch {
    // Storage unavailable.
  }
}
const networkParam = query.get("network");
const network = networkParam === "immediate" || networkParam === "none" ? networkParam : "deferred";
const remoteUrl = query.get("remote") ?? undefined;
const account = query.get("account") ?? DEFAULT_PERF_ACCOUNT;

type Commit = { id: string; phase: string; actual: number; start: number; commit: number };
export interface ExoPerfReport {
  mode: "device-copy" | "sweep";
  needs: number;
  updates: number;
  mix: string;
  commits: Commit[];
  longTasks: { start: number; duration: number }[];
  marks: Record<string, number>;
  exoMarks: ExoPerfMarkRecord[];
  domNodes: number;
  heapMB: number;
  loads: number;
  seededFromIdb: boolean;
  done: boolean;
}

const result: ExoPerfReport = {
  mode,
  needs,
  updates,
  mix,
  commits: [],
  longTasks: [],
  marks: {},
  exoMarks: [],
  domNodes: 0,
  heapMB: 0,
  loads: 0,
  seededFromIdb: false,
  done: false,
};

const win = window as unknown as { __exoPerf: ExoPerfReport; __perf: ExoPerfReport };
win.__exoPerf = result;
win.__perf = result;

if (typeof PerformanceObserver === "function") {
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        result.longTasks.push({ start: Math.round(entry.startTime), duration: Math.round(entry.duration) });
      }
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // longtask observer unavailable in this browser.
  }
}

const onRender: ProfilerOnRenderCallback = (id, phase, actual, _base, start, commit) => {
  result.commits.push({
    id,
    phase,
    actual: Math.round(actual),
    start: Math.round(start),
    commit: Math.round(commit),
  });
};

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
async function settle() {
  for (let i = 0; i < 5; i += 1) await frame();
  await new Promise((resolve) => setTimeout(resolve, 200));
}
async function waitCards() {
  while (!document.querySelector("li[data-card-key]")) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function waitFirstPaintMark() {
  while (!readExoMarks().some((mark) => mark.name === "exo:feed-first-paint")) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

void (async () => {
  const snapshot = buildSnapshot(needs, updates, mix);
  if (mode === "device-copy") {
    await seedLocalFeedSnapshot(account, snapshot);
    result.seededFromIdb = true;
  }
  const fixture = query.has("store")
    ? await storeFixture(snapshot, query.get("fixture") ?? "synthetic")
    : perfSource(snapshot, { mode, account, network, remoteUrl });
  const host = document.getElementById("root")!;

  result.marks.mountStart = performance.now();
  const root = createRoot(host);
  // `false` leaves the Feed, as moving to another screen does; `true` comes back to it.
  const show = (feed: boolean) => root.render(
    <Profiler id="feed" onRender={onRender}>
      <MemoryRouter>
        {feed && <FeedViewEntries realEntries={[]} source={fixture.source}
          {...(query.get("linked") ? { linked: { cardId: query.get("linked")!, visit: "fixture-link", dismiss() {} } } : {})} />}
      </MemoryRouter>
    </Profiler>,
  );
  const fixtureWindow = window as unknown as { __feedFixture: typeof fixture & { show: typeof show } };
  fixtureWindow.__feedFixture = Object.assign(fixture, { show });
  show(true);

  await waitCards();
  result.marks.firstCards = performance.now();
  await waitFirstPaintMark();
  result.marks.firstPaint = performance.now();

  if (mode === "sweep") {
    await settle();
    result.marks.settled = performance.now();
    for (let i = 0; i < syncs; i += 1) {
      const before = performance.now();
      fixture.notify();
      await settle();
      result.marks[`sync${i + 1}`] = performance.now() - before;
    }
  } else {
    await frame();
    result.marks.settled = performance.now();
  }

  result.exoMarks = readExoMarks();
  result.domNodes = document.getElementsByTagName("*").length;
  result.heapMB = Math.round(
    ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1e6,
  );
  result.loads = fixture.loads();
  result.done = true;
})();
