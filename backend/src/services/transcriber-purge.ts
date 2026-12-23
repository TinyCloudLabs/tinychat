import { isTransientTransportError, MEETING_FAILURE_CODES, TranscriptionApiError, type TranscriptionApiClient } from "./transcription-api.js";
import type { TranscriberIndexEntries, TranscriberIndexStore } from "./transcriber-index.js";
import { PurgeSummary } from "./transcriber-purge-summary.js";

/**
 * TC-3136: removing a notetaker recording (or deleting the account) must delete the copy the capture
 * provider holds, and prove it. The proof is the private transcription API's own read-back: it deletes
 * its row last, and only after it has verified the provider's recordings, transcript and objects are
 * gone, so "meeting not found" here means the whole chain is gone. Anything else is "failed": the
 * index entry stays (shown as "deleting") and the sweeper retries with backoff until the read-back
 * says not-found. Nothing is dropped silently, and every step is idempotent.
 */

export type PurgeOutcome =
  /** The upstream read-back says not-found: the recording is gone. */
  | "gone"
  /** This address did not create it, so there is nothing of its own to purge (list-only removal). */
  | "not_ours"
  /** Not confirmed gone. The caller keeps the entry and lets the sweeper retry. */
  | "failed";

type PurgeApi = Pick<TranscriptionApiClient, "getMeeting" | "deleteMeeting">;

/** Tries made inside one request: the first at once, then short pauses (bounded; the sweeper takes over). */
export const REQUEST_PURGE_DELAYS_MS = [0, 400, 1_500];
const SWEEP_BASE_DELAY_MS = 30_000;
const SWEEP_MAX_DELAY_MS = 60 * 60_000;
/** Attempts after which every retry is logged at error level, so a stuck purge is surfaced to operators. */
const ESCALATE_AFTER_ATTEMPTS = 5;

export const purgeBackoffMs = (attempts: number): number =>
  Math.min(SWEEP_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), SWEEP_MAX_DELAY_MS);

const isNotFound = (error: unknown): boolean => error instanceof TranscriptionApiError && error.status === 404;

class PurgeUnconfirmed extends Error {
  constructor() {
    super("purge_unconfirmed");
  }
}

/** The reasons the transcription service puts in brackets when it could not confirm a removal. */
const UNCONFIRMED_REASONS = [
  "row_not_purged", "recordings_remain", "transcript_remains", "objects_remain", "object_store_unavailable",
  "provider_row_unlinked", "provider_row_mismatch", "provider_row_not_ours", "provider_row_unproven",
  "attributed_audio_remains", "not_found_unproven",
];
const unconfirmedMessage = (reason: string) => `Could not confirm the capture provider deleted the recording (${reason})`;

/** The service's exact refusal messages and the reason logged for each. Any other message is logged as `other`. */
const REFUSAL_REASONS = new Map([
  ...UNCONFIRMED_REASONS.map((reason) => [unconfirmedMessage(reason), reason] as const),
  // Shortened: log-shipper/vector.yaml replaces any run of 32 or more characters, and `reason=` counts.
  [unconfirmedMessage("object_store_unconfigured"), "object_store_unset"],
  ["Could not delete the meeting from the capture provider", "provider_delete_failed"],
  ["Another request for the same meeting code is in progress; try again", "meeting_code_busy"],
]);

/** Reasons that do not come from the service's message. */
const LOCAL_REASONS = ["still_readable", "timeout", "connection_failed", "index_write_failed", "other"] as const;
type LocalReason = (typeof LOCAL_REASONS)[number];

/** Every reason that can be logged. */
export const LOGGED_REASONS = [...REFUSAL_REASONS.values(), ...LOCAL_REASONS];

/** Every code that can be logged; anything else is `other`. */
export const LOGGED_CODES = [...MEETING_FAILURE_CODES, "unauthorized", "insufficient_scope", "invalid_request"];

function noAnswerReason(error: unknown): LocalReason {
  if (error instanceof PurgeUnconfirmed) return "still_readable";
  if (!(error instanceof Error)) return "other";
  if (error.name === "TimeoutError") return "timeout";
  // Bun gives every failed connection (refused, DNS, TLS) a string code.
  return isTransientTransportError(error) || typeof (error as { code?: unknown }).code === "string" ? "connection_failed" : "other";
}

/** One of LOGGED_REASONS, never the service's text. */
const failureReason = (error: unknown): string =>
  error instanceof TranscriptionApiError ? REFUSAL_REASONS.get(error.message) ?? "other" : noAnswerReason(error);

/** `key=value` fields log-shipper/vector.yaml keeps. Values come from the lists above, never from the service's text. */
function failureFields(error: unknown): string {
  const reason = failureReason(error);
  if (!(error instanceof TranscriptionApiError)) return `code=other reason=${reason}`;
  const code = LOGGED_CODES.find((known) => known === error.code) ?? "other";
  return `code=${code} reason=${reason} upstream_status=${error.status}`;
}

/** One pass: positive ownership, delete (404 = already gone), then read back. Throws when unconfirmed. */
async function purgeOnce(api: PurgeApi, address: string, id: string): Promise<"gone" | "not_ours"> {
  try {
    const owner = (await api.getMeeting(id)).metadata?.tinychat_address;
    if (typeof owner !== "string" || owner.toLowerCase() !== address.toLowerCase()) return "not_ours";
  } catch (error) {
    if (isNotFound(error)) return "gone";
    throw error;
  }
  try {
    await api.deleteMeeting(id);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  try {
    await api.getMeeting(id);
  } catch (error) {
    if (isNotFound(error)) return "gone";
    throw error;
  }
  throw new PurgeUnconfirmed();
}

export async function purgeMeeting(
  api: PurgeApi,
  address: string,
  id: string,
  options: {
    delaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    retry?: { attempts: number; pendingMs: number };
    /** Told how the last try ended: `gone`, `not_ours` or one of LOGGED_REASONS. For the summary line only. */
    onResult?: (result: string) => void;
  } = {},
): Promise<PurgeOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = options.delaysMs ?? REQUEST_PURGE_DELAYS_MS;
  let last: unknown;
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    try {
      const outcome = await purgeOnce(api, address, id);
      options.onResult?.(outcome);
      return outcome;
    } catch (error) {
      last = error;
    }
  }
  options.onResult?.(failureReason(last));
  // One line per failed try, with no meeting id or address.
  const { retry } = options;
  const line = `[transcriber] purge_unconfirmed ${failureFields(last)}${retry ? ` attempts=${retry.attempts} pending_since_ms=${retry.pendingMs}` : ""}`;
  if (retry && retry.attempts >= ESCALATE_AFTER_ATTEMPTS) console.error(line);
  else console.warn(line);
  return "failed";
}

/**
 * Retries every purge the owner already asked for. It keeps the addresses with work in memory (seeded
 * from one scan of the index at start, then fed by `track`) so an idle tick reads nothing.
 */
export class PurgeSweeper {
  private readonly addresses = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly summary = new PurgeSummary();

  constructor(
    private readonly api: PurgeApi,
    private readonly index: TranscriberIndexStore,
    private readonly options: { intervalMs?: number; now?: () => number } = {},
  ) {}

  /** A removal could not be confirmed: retry it for this address. */
  track(address: string): void {
    this.addresses.add(address.toLowerCase());
  }

  /** A try made outside the sweeper (the owner asked again) ended this way. Only the summary line uses it. */
  tried(address: string, id: string, result: string): void {
    this.summary.tried(address, id, result, this.now());
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  async seed(): Promise<void> {
    for (const address of await this.index.listAddresses()) {
      try {
        const { purging } = await this.index.entries(address);
        if (purging !== undefined) this.track(address);
        this.summary.read(address, Object.keys(purging ?? {}));
      } catch {
        this.summary.unreadable(address);
        // An unreadable address is retried at the next start; it cannot be swept without its index.
        console.warn("[transcriber] purge_seed_unreadable");
      }
    }
    this.summary.seeded("done");
  }

  start(): void {
    if (this.timer) return;
    void this.seed().catch(() => {
      this.summary.seeded("failed");
      console.warn("[transcriber] purge_seed_failed");
    });
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** What the timer runs: a sweep, then the summary line when one is due. A sweep still running does not hold it back. */
  async tick(): Promise<void> {
    await this.sweep();
    const line = this.summary.due(this.now());
    if (line) console.log(JSON.stringify(line));
  }

  /** One pass over every tracked address; returns how many purges were attempted and confirmed. */
  async sweep(): Promise<{ attempted: number; gone: number }> {
    if (this.running) return { attempted: 0, gone: 0 };
    this.running = true;
    let attempted = 0;
    let gone = 0;
    try {
      const now = this.now();
      for (const address of [...this.addresses]) {
        let purging: NonNullable<TranscriberIndexEntries["purging"]>;
        try {
          purging = (await this.index.entries(address)).purging ?? {};
        } catch {
          this.summary.unreadable(address);
          continue; // Keep the address; the next pass reads it again.
        }
        this.summary.read(address, Object.keys(purging));
        for (const [id, state] of Object.entries(purging)) {
          if (state.nextAt > now) continue;
          attempted++;
          const attempts = state.attempts + 1;
          const outcome = await purgeMeeting(this.api, address, id, {
            delaysMs: [0], retry: { attempts, pendingMs: now - state.since }, onResult: (result) => this.tried(address, id, result),
          });
          try {
            if (outcome === "failed") {
              await this.index.notePurgeAttempt(address, id, now + purgeBackoffMs(attempts));
              continue;
            }
            await this.index.remove(address, id);
            this.summary.removed(address, id);
            gone++;
          } catch {
            console.warn(`[transcriber] purge_index_write_failed reason=${"index_write_failed" satisfies LocalReason}`);
          }
        }
        try {
          const left = (await this.index.entries(address)).purging;
          if (left === undefined) this.addresses.delete(address);
          this.summary.read(address, Object.keys(left ?? {}));
        } catch {
          this.summary.unreadable(address);
          /* keep tracking */
        }
      }
    } finally {
      this.running = false;
    }
    return { attempted, gone };
  }
}
