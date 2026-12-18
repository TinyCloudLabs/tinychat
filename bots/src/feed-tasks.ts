// One gateway owns this clock. Only an authenticated owner can add a schedule.
// The gateway never treats a model response, Feed card, or chat turn as a command.
import { botIdFor, OWNER_DID } from "./owner";
import { isRecord } from "./guards";
import type { GrantStore } from "./secret-store";

type Cadence = "daily" | "weekdays" | "once";
interface Schedule { id: string; prompt: string; meetingQuery?: string; cadence: Cadence; time: string; zone: string }
interface Task extends Schedule {
  state: "scheduled" | "running" | "retrying" | "done" | "access" | "paused" | "failed";
  nextAt: number | null;
  attempt: number;
  result: { at: number; text: string } | null;
}
function validSavedTask(task: unknown): task is Task {
  if (!isRecord(task) || !parseSchedule(task) || typeof task.state !== "string" ||
    typeof task.attempt !== "number" || !Number.isInteger(task.attempt) || task.attempt < 0 || task.attempt > 3) return false;
  const active = ["scheduled", "running", "retrying"].includes(task.state);
  if (!active && !["done", "access", "failed", "paused"].includes(task.state)) return false;
  if (active ? !Number.isSafeInteger(task.nextAt) : task.nextAt !== null) return false;
  return task.result === null || (isRecord(task.result) && Number.isSafeInteger(task.result.at) &&
    typeof task.result.text === "string" && task.result.text.length > 0 && task.result.text.length <= 4000);
}

const LIMIT = 5;
const RETRIES_MS = [60_000, 5 * 60_000];
const idPattern = /^[a-f0-9]{32}$/;

// Bun ships Temporal. TS 5.9 does not yet include it in lib.esnext.
interface LocalDate {
  dayOfWeek: number;
  add(duration: { days: number }): LocalDate;
  toZonedDateTime(input: { timeZone: string; plainTime: string }): { epochMilliseconds: number };
}
declare const Temporal: {
  Instant: { fromEpochMilliseconds(ms: number): { toZonedDateTimeISO(zone: string): { toPlainDate(): LocalDate } } };
};

/** Calendar days, not 24h intervals. The first repeated time wins; gaps move forward by the gap. */
export function nextFeedRun(schedule: Pick<Schedule, "time" | "zone" | "cadence">, after: number): number {
  const { zone, time, cadence } = schedule;
  let day = Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(zone).toPlainDate();
  for (let i = 0; i < 8; i++, day = day.add({ days: 1 })) {
    if (cadence === "weekdays" && day.dayOfWeek > 5) continue;
    const at = day.toZonedDateTime({ timeZone: zone, plainTime: time }).epochMilliseconds;
    if (at > after) return at;
  }
  throw new Error("invalid_schedule");
}

function parseSchedule(input: Record<string, unknown>): Schedule | undefined {
  const { id, prompt, meetingQuery, cadence, time, zone } = input;
  if (typeof id !== "string" || !idPattern.test(id)
    || typeof prompt !== "string" || !prompt.trim() || prompt.length > 240 || /[\p{Cc}]/u.test(prompt)
    || (meetingQuery !== undefined && (typeof meetingQuery !== "string" || meetingQuery.trim().length < 2
      || meetingQuery.length > 80 || /[\p{Cc}]/u.test(meetingQuery)))
    || (cadence !== "once" && cadence !== "daily" && cadence !== "weekdays")
    || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    || typeof zone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(zone)) return;
  return { id, prompt: prompt.trim(), cadence, time, zone,
    ...(meetingQuery === undefined ? {} : { meetingQuery: meetingQuery.trim() }) };
}

// A Feed-only gateway must never reinterpret a meeting assignment after a downgrade.
const recordVersion = (tasks: Task[]) => tasks.some(task => task.meetingQuery !== undefined) ? 2 : 1;

export class FeedAccessEnded extends Error {}
export interface FeedTaskWorker {
  // Check again across asynchronous boundaries. A paused or removed task may never publish a late result.
  run(owner: string, task: Schedule, signal: AbortSignal): Promise<string>;
}

const invalid = () => Response.json({ error: "invalid" }, { status: 400 });

export class FeedTaskScheduler {
  readonly #rows = new Map<string, Task[]>();
  readonly #busy = new Map<string, { id: string; controller: AbortController }>();
  readonly #erasures = new Map<string, number>();
  readonly #unreadable = new Set<string>();
  #stopped = false;

  constructor(
    private readonly store: GrantStore,
    private readonly allowed: ReadonlySet<string>,
    private readonly worker: FeedTaskWorker,
    private readonly now = Date.now,
  ) {
    // One sealed file per owner, written before any success response or model call.
    for (const { id, botId, record } of store.load()) {
      if (!isRecord(record) || typeof record.owner !== "string" ||
        !OWNER_DID.test(record.owner) || id !== botId || botIdFor(record.owner) !== id ||
        !Array.isArray(record.tasks) || record.tasks.length > LIMIT ||
        !record.tasks.every(validSavedTask) || record.v !== recordVersion(record.tasks)) {
        this.#unreadable.add(id);
        continue;
      }
      if (!allowed.has(record.owner)) continue;
      this.#rows.set(record.owner, record.tasks);
    }
  }

  #save(owner: string, tasks: Task[]) {
    const id = botIdFor(owner);
    if (tasks.length) this.store.save(id, id, { v: recordVersion(tasks), owner, tasks });
    else this.store.remove(id);
    this.#rows.set(owner, tasks);
    const active = this.#busy.get(owner);
    if (active && !tasks.some(t => t.id === active.id && t.state === "running")) active.controller.abort();
  }

  erase(owner: string) {
    if (this.allowed.has(owner)) this.#erasures.set(owner, (this.#erasures.get(owner) ?? 0) + 1);
    this.#rows.delete(owner);
    this.#busy.get(owner)?.controller.abort();
    const id = botIdFor(owner);
    this.store.remove(id);
    this.#unreadable.delete(id);
  }

  stop() {
    this.#stopped = true;
    for (const { controller } of this.#busy.values()) controller.abort();
  }

  async control(req: Request): Promise<Response> {
    const match = /^\/feed-tasks\/(v2\/)?([^/]+)$/.exec(new URL(req.url).pathname);
    if (!match) return new Response(null, { status: 404 });
    const mixed = !!match[1];
    const owner = decodeURIComponent(match[2]!);
    if (!OWNER_DID.test(owner) || !this.allowed.has(owner)) return new Response(null, { status: 404 });
    const epoch = this.#erasures.get(owner);
    const input: unknown = req.method === "PUT" ? await req.json().catch(() => null) : null;
    if (epoch !== this.#erasures.get(owner) || this.#stopped || this.#unreadable.has(botIdFor(owner))) return new Response(null, { status: 503 });
    const tasks = this.#rows.get(owner) ?? [];
    if (req.method === "PUT") {
      if (!isRecord(input) || typeof input.id !== "string" || !idPattern.test(input.id)) return invalid();
      const found = tasks.find(t => t.id === input.id);
      if (!mixed && (input.meetingQuery !== undefined || found?.meetingQuery !== undefined)) return invalid();
      if (input.action === "create") {
        const schedule = parseSchedule(input);
        if (!schedule || Object.keys(input).length !== (schedule.meetingQuery === undefined ? 6 : 7)) return invalid();
        if (found) {
          if (found.time !== schedule.time || found.zone !== schedule.zone || found.cadence !== schedule.cadence ||
            found.prompt !== schedule.prompt || found.meetingQuery !== schedule.meetingQuery) return invalid();
        } else {
          if (tasks.length >= LIMIT) return invalid();
          let nextAt;
          try { nextAt = nextFeedRun(schedule, this.now()); } catch { return invalid(); }
          this.#save(owner, [...tasks, { ...schedule, state: "scheduled", nextAt, result: null, attempt: 0 }]);
        }
      } else {
        if (Object.keys(input).length !== 2) return invalid();
        if (input.action === "remove") this.#save(owner, tasks.filter(t => t !== found));
        else if (found && (input.action === "pause" || input.action === "resume")) {
          const resume = input.action === "resume";
          if (resume === (found.nextAt === null)) {
            const changed: Task = { ...found, state: resume ? "scheduled" : "paused",
              attempt: 0, nextAt: resume ? nextFeedRun(found, this.now()) : null };
            this.#save(owner, tasks.map(t => t === found ? changed : t));
          }
        } else return invalid();
      }
    } else if (req.method !== "GET") return new Response(null, { status: 405 });
    const visible = (this.#rows.get(owner) ?? []).filter(task => mixed || task.meetingQuery === undefined);
    return Response.json({ tasks: visible.map(({ attempt: _attempt, ...task }) => task) },
      { headers: { "cache-control": "no-store" } });
  }

  /** At most one concurrent run per owner. Only the latest missed brief is useful after downtime. */
  async tick() {
    if (this.#stopped) return;
    const runs: Promise<void>[] = [];
    for (const [owner, tasks] of this.#rows) {
      if (this.#busy.size >= 4) break;
      if (this.#busy.has(owner) || this.#unreadable.has(botIdFor(owner))) continue;
      const due = tasks.filter(t => t.nextAt !== null && t.nextAt <= this.now()).sort((a, b) => a.nextAt! - b.nextAt!)[0];
      if (!due) continue;
      const controller = new AbortController();
      this.#busy.set(owner, { id: due.id, controller });
      runs.push(this.#run(owner, due, controller.signal).finally(() => this.#busy.delete(owner)));
    }
    await Promise.all(runs);
  }

  async #run(owner: string, due: Task, signal: AbortSignal) {
    const replace = (old: Task, next: Task) => {
      const tasks = this.#rows.get(owner);
      if (!this.#stopped && tasks?.includes(old)) this.#save(owner, tasks.map(t => t === old ? next : t));
    };
    // A restart while running, or a failed disk write after inference, leaves a retryable claim.
    // Retry only read-only work. No notifications or external actions are attached to a run.
    if (due.attempt > RETRIES_MS.length) {
      replace(due, { ...due, state: "failed", nextAt: null });
      return;
    }
    const running: Task = { ...due, state: "running", attempt: due.attempt + 1 };
    replace(due, running);
    const current = () => !this.#stopped && !!this.#rows.get(owner)?.includes(running);
    if (!current()) return;
    let text: string;
    try {
      text = (await this.worker.run(owner, running, signal)).trim();
      if (!text || text.length > 4000) throw new Error("invalid_brief");
    } catch (error) {
      const delay = RETRIES_MS[due.attempt];
      if (error instanceof FeedAccessEnded) replace(running, { ...running, state: "access", nextAt: null,
        result: running.meetingQuery === undefined ? running.result : null });
      else if (delay === undefined) replace(running, { ...running, state: "failed", nextAt: null });
      else replace(running, { ...running, state: "retrying", nextAt: this.now() + delay });
      return;
    }
    if (!current()) return;
    const at = this.now();
    const nextAt = due.cadence === "once" ? null : nextFeedRun(due, at);
    replace(running, { ...running, state: nextAt === null ? "done" : "scheduled", result: { text, at }, nextAt, attempt: 0 });
  }
}
