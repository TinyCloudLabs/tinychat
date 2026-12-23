// The summary of recording removals waiting for confirmation: one log line, whole numbers only. Fake provider and
// in-memory index; no real recording is touched.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load as loadYaml } from "js-yaml";

import { createRecordingsEraser } from "../services/recordings-erase.js";
import { MemoryTranscriberIndexStore } from "../services/transcriber-index.js";
import { PurgeSweeper } from "../services/transcriber-purge.js";
import type { PurgeSummaryLine } from "../services/transcriber-purge-summary.js";
import { TranscriptionApiError, type TranscriptionApiClient } from "../services/transcription-api.js";

const A = "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MINUTE = 60_000;
const FIELDS = [
  "event", "pending", "same_as_last", "refused_row_mismatch", "refused_other", "untried", "oldest_try_age_s", "gone", "left_unconfirmed", "unreadable",
];
/** The line when nothing waits and there is no earlier summary; tests name only what differs. */
const ZERO: PurgeSummaryLine = {
  event: "transcriber_purge_summary", pending: 0, same_as_last: -1, refused_row_mismatch: 0, refused_other: 0, untried: 0,
  oldest_try_age_s: -1, gone: 0, left_unconfirmed: 0, unreadable: 0,
};

/** `mismatch` and `remains` refuse the delete, `ok` deletes, `foreign` belongs to someone else. */
type Mode = "mismatch" | "remains" | "ok" | "foreign";

class CountingIndex extends MemoryTranscriberIndexStore {
  reads = 0;
  unreadable = new Set<string>();
  listFails = false;
  override async listAddresses() {
    this.reads++;
    if (this.listFails) throw new Error("list failed");
    return super.listAddresses();
  }
  override async entries(address: string) {
    this.reads++;
    if (this.unreadable.has(address.toLowerCase())) throw new Error(`cannot read ${address}`);
    return super.entries(address);
  }
}

function setup() {
  const modes = new Map<string, Mode>();
  const owners = new Map<string, string>();
  const notFound = () => new TranscriptionApiError(404, "meeting_not_found", "no such meeting");
  const api = {
    async getMeeting(id: string) {
      if (!modes.has(id)) throw notFound();
      return { id, metadata: { tinychat_address: modes.get(id) === "foreign" ? "0xother" : owners.get(id) } };
    },
    async deleteMeeting(id: string) {
      const mode = modes.get(id);
      if (mode === "ok") { modes.delete(id); return; }
      const reason = mode === "mismatch" ? "provider_row_mismatch" : "recordings_remain";
      throw new TranscriptionApiError(503, "provider_unavailable", `Could not confirm the capture provider deleted the recording (${reason})`);
    },
  } as unknown as TranscriptionApiClient;
  const index = new CountingIndex();
  const clock = { now: Date.now() };
  const lines: PurgeSummaryLine[] = [];
  const raw: string[] = [];
  const boot = () => new PurgeSweeper(api, index, { now: () => clock.now, intervalMs: 2 ** 30 });
  const h = {
    api, index, clock, modes, lines, raw, boot, sweeper: boot(),
    async waiting(address: string, id: string, mode: Mode = "mismatch") {
      modes.set(id, mode);
      owners.set(id, address.toLowerCase());
      await index.add(address, id);
      await index.markPurging(address, id);
    },
    /** What the timer does, once a minute, `minutes` times. Returns the lines written meanwhile. */
    async run(minutes = 1): Promise<PurgeSummaryLine[]> {
      const from = lines.length;
      const log = spyOn(console, "log").mockImplementation((line: string) => { raw.push(line); lines.push(JSON.parse(line)); });
      const quiet = [spyOn(console, "warn"), spyOn(console, "error")].map((spy) => spy.mockImplementation(() => {}));
      try {
        for (let i = 0; i < minutes; i++) {
          clock.now += MINUTE;
          await h.sweeper.tick();
        }
      } finally {
        for (const spy of [log, ...quiet]) spy.mockRestore();
      }
      for (const line of lines.slice(from)) {
        expect(Object.keys(line)).toEqual(FIELDS);
        expect(line.refused_row_mismatch + line.refused_other + line.untried).toBe(line.pending);
        expect(line.same_as_last).toBeLessThanOrEqual(line.pending);
        for (const field of FIELDS.slice(1)) expect(Number.isInteger(line[field as keyof PurgeSummaryLine]), field).toBe(true);
      }
      return lines.slice(from);
    },
  };
  return h;
}

/** Runs `start()` with its console output held back and lets the seed finish. */
async function start(sweeper: PurgeSweeper): Promise<void> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    sweeper.start();
    await Bun.sleep(5);
  } finally {
    sweeper.stop();
    warn.mockRestore();
  }
}

describe("the summary of recording removals waiting for confirmation", () => {
  test("a steady set: every recording counted once, the same set as last time, and all tried within the hour", async () => {
    const h = setup();
    for (let i = 0; i < 4; i++) await h.waiting(A, `mtg_a${i}`);
    for (let i = 0; i < 3; i++) await h.waiting(B, `mtg_b${i}`);
    await h.sweeper.seed();
    const [first, ...rest] = await h.run(6 * 60);
    expect(first).toEqual({ ...ZERO, pending: 7, refused_row_mismatch: 7, oldest_try_age_s: 0 });
    expect(rest).toHaveLength(5); // one an hour
    for (const line of rest) {
      expect(line).toEqual({ ...ZERO, pending: 7, same_as_last: 7, refused_row_mismatch: 7, oldest_try_age_s: line.oldest_try_age_s });
      expect(line.oldest_try_age_s).toBeLessThanOrEqual(3660);
    }
  });

  test("the same recording id under two addresses is two recordings", async () => {
    const h = setup();
    for (const address of [A, B]) {
      await h.waiting(address, "mtg_1");
      await h.index.notePurgeAttempt(address, "mtg_1", h.clock.now + 30 * MINUTE);
    }
    await h.sweeper.seed();
    expect(await h.run()).toEqual([{ ...ZERO, pending: 2, untried: 2 }]);
  });

  test("each recording counts under its latest try only, and one that clears is reported gone", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.waiting(A, "mtg_2", "remains");
    await h.sweeper.seed();
    expect(await h.run()).toEqual([{ ...ZERO, pending: 2, refused_row_mismatch: 1, refused_other: 1, oldest_try_age_s: 0 }]);
    h.modes.set("mtg_1", "remains");
    h.modes.set("mtg_2", "ok");
    expect(await h.run(60)).toMatchObject([{ pending: 1, same_as_last: 1, refused_row_mismatch: 0, refused_other: 1, gone: 1, left_unconfirmed: 0 }]);
  });

  test("the last one to clear still gets a line, then the hourly lines stop", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.sweeper.seed();
    await h.run();
    h.modes.set("mtg_1", "ok");
    expect(await h.run(60)).toEqual([{ ...ZERO, same_as_last: 0, gone: 1 }]);
    expect(await h.run(23 * 60)).toEqual([]);
  });

  test("a swap is visible although the number waiting stays the same", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.waiting(A, "mtg_2");
    await h.sweeper.seed();
    await h.run();
    h.modes.set("mtg_2", "ok");
    await h.run(10);
    await h.waiting(A, "mtg_3"); // the owner removes another recording during the hour
    h.sweeper.track(A);
    expect(await h.run(50)).toMatchObject([{ pending: 2, same_as_last: 1, refused_row_mismatch: 2, untried: 0, gone: 1 }]);
  });

  test("a recording that stops waiting without a confirmed deletion is not called gone", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1", "foreign"); // the provider says someone else made it: only our entry is dropped
    await h.waiting(A, "mtg_2");
    await h.waiting(A, "mtg_3");
    await h.sweeper.seed();
    expect(await h.run()).toMatchObject([{ pending: 2, gone: 0, left_unconfirmed: 1 }]);
    await h.index.remove(A, "mtg_2"); // another process took it off the list
    expect(await h.run(60)).toMatchObject([{ pending: 1, same_as_last: 1, gone: 0, left_unconfirmed: 1 }]);
  });

  test("a try made because the owner asked again counts as the latest one", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.waiting(A, "mtg_2");
    await h.sweeper.seed();
    await h.run();
    const eraser = createRecordingsEraser({ api: h.api, index: h.index, purger: h.sweeper, purgeDelaysMs: [0] });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    h.modes.set("mtg_1", "ok");
    await eraser.removeEntry(A, "mtg_1", false);
    warn.mockRestore();
    expect(await h.run(60)).toMatchObject([{ pending: 1, same_as_last: 1, gone: 1, left_unconfirmed: 0 }]);
  });

  test("after a restart: no comparison is claimed, waiting recordings are untried, and a second line follows once all were tried", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.sweeper.seed();
    await h.run(8 * 60);
    await h.waiting(B, "mtg_2");
    h.sweeper = h.boot();
    await h.sweeper.seed();
    // mtg_2 is due at once; mtg_1 keeps its stored time, up to an hour away.
    expect(await h.run()).toEqual([{ ...ZERO, pending: 2, refused_row_mismatch: 1, untried: 1, oldest_try_age_s: 0 }]);
    const later = await h.run(60);
    expect(later[0]).toMatchObject({ pending: 2, same_as_last: 2, refused_row_mismatch: 2, untried: 0 });
    expect(later[0]!.oldest_try_age_s).toBeLessThanOrEqual(3660);
  });

  test("nothing tried yet is not an age of zero", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.index.notePurgeAttempt(A, "mtg_1", h.clock.now + 30 * MINUTE);
    await h.sweeper.seed();
    expect(await h.run()).toEqual([{ ...ZERO, pending: 1, untried: 1 }]);
  });

  test("a failed scan at start does not look like zero", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    h.index.listFails = true;
    await start(h.sweeper);
    expect(await h.run()).toEqual([{ ...ZERO, unreadable: 1 }]);
    expect(await h.run(180)).toEqual([1, 2, 3].map(() => ({ ...ZERO, same_as_last: 0, unreadable: 1 })));
  });

  test("a scan that never ends still gets a line within about an hour, marked as unreadable", async () => {
    const h = setup();
    h.index.listAddresses = () => new Promise<string[]>(() => {});
    await start(h.sweeper);
    expect(await h.run(59)).toEqual([]);
    expect(await h.run(2)).toEqual([{ ...ZERO, unreadable: 1 }]);
  });

  test("an address that cannot be read at start is counted until its index is read again", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.waiting(B, "mtg_2");
    h.index.unreadable.add(B);
    await start(h.sweeper);
    expect(await h.run()).toEqual([{ ...ZERO, pending: 1, refused_row_mismatch: 1, oldest_try_age_s: 0, unreadable: 1 }]);
    h.index.unreadable.clear();
    h.sweeper.track(B); // the owner uses Remove again
    expect(await h.run(60)).toMatchObject([{ pending: 2, same_as_last: 1, unreadable: 0 }]);
  });

  test("an index that becomes unreadable keeps its recordings in the count and is reported", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.sweeper.seed();
    await h.run();
    h.index.unreadable.add(A.toLowerCase());
    expect(await h.run(60)).toMatchObject([{ pending: 1, same_as_last: 1, gone: 0, left_unconfirmed: 0, unreadable: 1 }]);
    h.index.unreadable.clear();
    expect(await h.run(60)).toMatchObject([{ pending: 1, same_as_last: 1, unreadable: 0 }]);
  });

  test("when nothing waits, a tick reads no index and there is one line a day", async () => {
    const h = setup();
    await h.index.add(A, "mtg_kept");
    await h.sweeper.seed();
    h.index.reads = 0;
    expect(await h.run(3 * 24 * 60)).toEqual([ZERO, { ...ZERO, same_as_last: 0 }, { ...ZERO, same_as_last: 0 }]);
    expect(h.index.reads).toBe(0);
  });

  test("the timer's tick makes the same index reads and stores the same retry times as a sweep alone", async () => {
    const start = Date.now();
    const trace = async (step: "sweep" | "tick") => {
      const h = setup();
      h.clock.now = start;
      await h.waiting(A, "mtg_1");
      await h.sweeper.seed();
      if (step === "sweep") h.sweeper.tick = async () => { await h.sweeper.sweep(); };
      const seen: unknown[] = [];
      for (let minute = 0; minute < 200; minute++) {
        await h.run();
        const { reads } = h.index;
        const { attempts, nextAt } = (await h.index.entries(A)).purging!.mtg_1!;
        seen.push({ reads, attempts, nextAt });
      }
      return seen;
    };
    expect(await trace("tick")).toEqual(await trace("sweep"));
  });

  test("no address, recording id or service text can be in a line", async () => {
    const h = setup();
    for (const mode of ["mismatch", "remains", "ok", "foreign"] as const) await h.waiting(A, `mtg_CANARY_${mode}`, mode);
    await h.waiting(B, "mtg_CANARY_b");
    h.index.unreadable.add(B);
    await start(h.sweeper);
    await h.run(180);
    expect(h.raw.length).toBeGreaterThan(2);
    for (const line of h.raw) expect(line).toMatch(/^\{"event":"transcriber_purge_summary"(?:,"[a-z_]+":-?\d+){9}\}$/);
  });

  test("the event and field names are short enough for the log shipper to keep", () => {
    // log-shipper/vector.yaml replaces any run of 32 or more of these characters before it reads the line.
    expect(["transcriber_purge_summary", ...FIELDS].filter((name) => name.length >= 32)).toEqual([]);
  });

  test.skipIf(!process.env.VECTOR_BIN)("the log shipper keeps every field of every line this service writes", async () => {
    const h = setup();
    await h.waiting(A, "mtg_1");
    await h.waiting(A, "mtg_2", "ok");
    h.index.listFails = true;
    await start(h.sweeper);
    await h.run(); // the smallest values, with both -1 markers
    h.index.listFails = false;
    await h.sweeper.seed();
    await h.run(120);
    expect(h.lines.length).toBeGreaterThan(2);

    const scratch = mkdtempSync("/var/tmp/transcriber-purge-summary-vector-");
    try {
      const { transforms, sinks } = loadYaml(await Bun.file(resolve(import.meta.dir, "../../../log-shipper/vector.yaml")).text()) as {
        transforms: Record<string, Record<string, unknown>>;
        sinks: { betterstack: { inputs: string[] } };
      };
      const path = join(scratch, "vector.json");
      // The shipped transforms, caps included, up to what the sink would send.
      writeFileSync(path, JSON.stringify({
        sources: { stdin: { type: "stdin", decoding: { codec: "json" } } },
        transforms: { ...transforms, redact: { ...transforms.redact, inputs: ["stdin"] } },
        sinks: { out: { type: "console", inputs: sinks.betterstack.inputs, encoding: { codec: "json" } } },
      }));
      const input = h.raw.map((message) => `${JSON.stringify({ "_tc.logship": "tinychat-backend", level: 6, message })}\n`).join("");
      const proc = Bun.spawn([process.env.VECTOR_BIN!, "--quiet", "--config", path], {
        env: { PATH: process.env.PATH ?? "", HOME: scratch, VECTOR_LOG: "error" },
        stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 60_000,
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(await proc.exited, err).toBe(0);
      const rows = out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const shipped = rows.filter((row) => row.event !== "backend_diagnostic_summary");
      expect(shipped.map(({ ts: _ts, ...row }) => row)).toEqual(h.lines.map((line) => ({ svc: "backend", level: "info", ...line })));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);
});
