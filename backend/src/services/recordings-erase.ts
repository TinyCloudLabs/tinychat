import { resolvePendingCreates, type TranscriberIndexStore } from "./transcriber-index.js";
import { purgeMeeting } from "./transcriber-purge.js";
import { PrivateCloudPurgeError, type PrivateCloudPurger } from "./private-cloud-purge.js";
import type { TranscriptionApiClient } from "./transcription-api.js";
import { redactedErrorMessage } from "@tinyboilerplate/server/log-error";

/**
 * One address's recordings, removed at the capture provider and in the index (TC-3136), and its private cloud
 * transcription jobs (TC-3166). The transcriber routes and the account erase both call this: it takes the
 * address, not a request. An entry whose provider copy is not confirmed gone stays in the index as "deleting"
 * for the purge sweeper; nothing is dropped silently.
 */

const BULK_DELETE_CONCURRENCY = 4;

export type RemoveEntryOutcome = "gone" | "shared" | "not_ours" | "deleting";

export interface RecordingsEraserOptions {
  api: TranscriptionApiClient;
  index: TranscriberIndexStore;
  /** Told about addresses with an unconfirmed purge so the sweeper retries them, and how each try ended for its summary. */
  purger?: { track(address: string): void; tried?(address: string, id: string, result: string): void };
  /** Delays between the in-request purge attempts. */
  purgeDelaysMs?: number[];
  purgeSleep?: (ms: number) => Promise<void>;
  /** Omitted while the private cloud service is dark. */
  privateCloud?: PrivateCloudPurger;
}

/**
 * `deleted` is the number of private cloud jobs deleted and read back gone, or `null` when that service is not
 * used at all, which a caller must never read as "checked, none".
 */
export interface PrivateCloudResult {
  deleted: number | null;
  failed: boolean;
}

export interface RemoveAllResult {
  removed: number;
  deleting: number;
  /** Recordings shared with this address: dropped from this list, the sharer still has them. A subset of `removed`. */
  listOnly: number;
  /** Own entries the provider did not attribute to this address: dropped from the list, NOT deleted there. A subset of `removed`. */
  notDeleted: number;
  failed: number;
  privateCloud: PrivateCloudResult;
}

export async function purgePrivateCloud(purger: PrivateCloudPurger | undefined, address: string): Promise<PrivateCloudResult> {
  if (!purger) return { deleted: null, failed: false };
  try {
    return { deleted: await purger.purge(address), failed: false };
  } catch (error) {
    console.warn(`[transcriber] private_cloud_purge_failed reason=${error instanceof PrivateCloudPurgeError ? error.reason : error instanceof Error ? error.name : "unknown"}`);
    return { deleted: null, failed: true };
  }
}

export interface RecordingsEraser {
  /**
   * Purge the upstream copy and prove it is gone. A purge that cannot be confirmed keeps the entry as "deleting" for the
   * sweeper. Shared entries are list-only removals ("shared"); an own entry the provider does not attribute to this
   * address is dropped from the list but its provider copy is NOT deleted ("not_ours").
   */
  removeEntry(address: string, id: string, shared: boolean): Promise<RemoveEntryOutcome>;
  /** Every recording this address holds, then its private cloud jobs. Throws when the index cannot be read. */
  removeAll(address: string): Promise<RemoveAllResult>;
}

export function createRecordingsEraser(options: RecordingsEraserOptions): RecordingsEraser {
  const { api, index } = options;

  async function removeEntry(address: string, id: string, shared: boolean): Promise<RemoveEntryOutcome> {
    const outcome = shared ? "shared" : await purgeMeeting(api, address, id, {
      delaysMs: options.purgeDelaysMs, sleep: options.purgeSleep, onResult: (result) => options.purger?.tried?.(address, id, result),
    });
    if (outcome === "failed") {
      await index.markPurging(address, id);
      options.purger?.track(address);
      return "deleting";
    }
    await index.remove(address, id);
    return outcome;
  }

  async function removeAll(address: string): Promise<RemoveAllResult> {
    let ids: string[];
    let sharedIds: Set<string>;
    try {
      await resolvePendingCreates(address, api, index);
      const entries = await index.entries(address);
      ids = [...entries.ids];
      sharedIds = new Set(Object.keys(entries.shared));
    } catch (error) {
      console.warn(`[transcriber] index read failed err=${redactedErrorMessage(error)}`);
      throw error;
    }
    const result: RemoveAllResult = { removed: 0, deleting: 0, listOnly: 0, notDeleted: 0, failed: 0, privateCloud: { deleted: null, failed: false } };
    let cursor = 0;
    async function worker(): Promise<void> {
      while (cursor < ids.length) {
        const id = ids[cursor++]!;
        try {
          const outcome = await removeEntry(address, id, sharedIds.has(id));
          if (outcome === "deleting") result.deleting++;
          else {
            result.removed++;
            if (outcome === "shared") result.listOnly++;
            if (outcome === "not_ours") result.notDeleted++;
          }
        } catch (error) {
          result.failed++;
          console.warn(`[transcriber] index write failed err=${redactedErrorMessage(error)}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(BULK_DELETE_CONCURRENCY, ids.length) }, worker));
    result.privateCloud = await purgePrivateCloud(options.privateCloud, address);
    return result;
  }

  return { removeEntry, removeAll };
}
