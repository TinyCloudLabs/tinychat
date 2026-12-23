/** At most one summary an hour while a removal is waiting or could be unseen, and one a day when there is nothing to say. */
const ACTIVE_INTERVAL_MS = 60 * 60_000;
const IDLE_INTERVAL_MS = 24 * 60 * 60_000;

/** `gone` and `not_ours` are the two confirmed ends of a try; anything else is the logged reason of a failed one. */
interface Try { result: string; at: number }

export interface PurgeSummaryLine {
  event: "transcriber_purge_summary";
  /** Recordings whose removal is waiting for confirmation. */
  pending: number;
  /** How many of them were also in the previous summary; -1 when this process has written none yet. */
  same_as_last: number;
  /** Their latest try, by how it ended. These three always add up to `pending`. */
  refused_row_mismatch: number;
  refused_other: number;
  untried: number;
  /** Age of the least recent latest try; -1 when no waiting recording has been tried yet. */
  oldest_try_age_s: number;
  /** Stopped waiting since the previous summary because the recording is confirmed gone. */
  gone: number;
  /** Stopped waiting since the previous summary for any other reason. */
  left_unconfirmed: number;
  /** Addresses whose index could not be read, plus one while the scan at start is unfinished or after it failed. */
  unreadable: number;
}

/**
 * Counts the recording removals the sweeper is waiting on, for one log line with integers only. What is waiting comes
 * from the index reads the sweeper makes anyway; tries only annotate it. Nothing here reads, writes or schedules.
 */
export class PurgeSummary {
  /** address -> recording id -> latest try in this process, so one recording can only count once. */
  private readonly waiting = new Map<string, Map<string, Try | undefined>>();
  private readonly unread = new Set<string>();
  private seed: "running" | "done" | "failed" = "running";
  private gone = 0;
  private leftUnconfirmed = 0;
  private previous?: Set<string>;
  private lastAt?: number;
  private allTriedLogged = false;

  seeded(result: "done" | "failed"): void {
    this.seed = result;
  }

  unreadable(address: string): void {
    this.unread.add(address.toLowerCase());
  }

  /** The index of this address was read: exactly these recordings are waiting. */
  read(address: string, ids: string[]): void {
    const key = address.toLowerCase();
    this.unread.delete(key);
    const recordings = this.waiting.get(key) ?? new Map<string, Try | undefined>();
    this.waiting.set(key, recordings);
    for (const id of ids) if (!recordings.has(id)) recordings.set(id, undefined);
    const listed = new Set(ids);
    for (const id of [...recordings.keys()]) if (!listed.has(id)) this.removed(key, id);
    if (recordings.size === 0) this.waiting.delete(key);
  }

  /** The index no longer lists this recording. */
  removed(address: string, id: string): void {
    const recordings = this.waiting.get(address.toLowerCase());
    if (!recordings?.has(id)) return;
    if (recordings.get(id)?.result === "gone") this.gone++;
    else this.leftUnconfirmed++;
    recordings.delete(id);
  }

  /** A try ended. A recording the index has not shown as waiting is left out until it does. */
  tried(address: string, id: string, result: string, at: number): void {
    const ids = this.waiting.get(address.toLowerCase());
    if (ids?.has(id)) ids.set(id, { result, at });
  }

  /** The line to write now, or undefined when none is due. */
  due(now: number): PurgeSummaryLine | undefined {
    this.lastAt ??= now;
    const ids = new Set<string>();
    const tries: Try[] = [];
    for (const [address, recordings] of this.waiting) {
      for (const [id, last] of recordings) {
        ids.add(`${address} ${id}`);
        if (last) tries.push(last);
      }
    }
    const pending = ids.size;
    const untried = pending - tries.length;
    const unreadable = this.unread.size + (this.seed === "done" ? 0 : 1);

    // After a start: one line once the index scan has ended, and one once every waiting recording has been tried.
    const scanned = this.seed !== "running";
    const allTried = scanned && untried === 0;
    const early = (scanned && this.previous === undefined) || (allTried && !this.allTriedLogged);
    const active = pending + unreadable + this.gone + this.leftUnconfirmed + (this.previous?.size ?? 0) > 0;
    if (!early && now - this.lastAt < (active ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS)) return undefined;

    const oldest = tries.reduce((at, last) => Math.min(at, last.at), now);
    const mismatched = tries.filter((last) => last.result === "provider_row_mismatch").length;
    const line: PurgeSummaryLine = {
      event: "transcriber_purge_summary",
      pending,
      same_as_last: this.previous === undefined ? -1 : [...ids].filter((id) => this.previous!.has(id)).length,
      refused_row_mismatch: mismatched,
      refused_other: tries.length - mismatched,
      untried,
      oldest_try_age_s: tries.length === 0 ? -1 : Math.floor((now - oldest) / 1000),
      gone: this.gone,
      left_unconfirmed: this.leftUnconfirmed,
      unreadable,
    };
    this.previous = ids;
    this.lastAt = now;
    this.allTriedLogged ||= allTried;
    this.gone = 0;
    this.leftUnconfirmed = 0;
    return line;
  }
}
