// Builds the `replication` client option, only when replication is ON for the signed-in user
// (build flag + platform + the user's own switch; replicationFlag.ts) and binding is not paused
// (production builds only, when REPLICATION_BIND_PAUSED is set; isReplicationBindPaused).
//
// OFF (any gate): returns undefined and imports NOTHING. The optional plugin
// (`@tinycloud/web-sdk/replica`, which in turn lazily loads the encrypted IndexedDB storage
// `@tinycloud/replica/kv-storage` and its worker) is behind dynamic imports, so it stays out of the
// root bundle, and the client config is byte-for-byte what it was without replication.
//
// Grant (SECURITY, see replicationSignOut.ts for the sign-out half): the manifest is NOT changed.
// With `replication.enabled`, the SDK itself adds `tinycloud.kv/sync` next to the existing
// `tinycloud.kv/get` for exactly these prefixes at sign-in, and only where an unrestricted `get`
// already covers them (augmentSignInEntriesWithReplication in node-sdk). Flag OFF: no sync entry,
// so existing sessions get exactly what they got before.
import type { TinyCloudWebConfig } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { DeadlineExceededError, withDeadline } from "../abortTimeout";
import {
  getConnectorStartupSummary,
  subscribeConnectorStartupSummaryInvalidation,
} from "../connectors/connectorStore";
import { noteReplicationCopyPossible } from "./replicationCopyMarker";
import { isReplicationBindPaused, isReplicationEnabled } from "./replicationFlag";
import { appFirstLoadSettled, resetAppFirstLoad } from "./replicationFirstLoad";
import { startupPurgeSettled } from "./replicationStartupPurge";
import { replicationPrefixes, replicationPrefixesForSources } from "./replicationPrefixes";
import { clientHasReplication } from "./replicationSignOut";
import { recordReplicationEvent } from "./replicationStatus";
import { whenForegroundIdle } from "../localFirst/requestLanes";

/**
 * Origin-wide replica byte budget. Over budget, sync STOPS with STORAGE_BUDGET and nothing is
 * evicted: a heavy user silently stops mirroring NEW meetings. Sealed rows add AES-GCM and
 * metadata overhead on top of raw JSON (measured ratio: see replicationClient.test.ts), so this
 * leaves headroom. Surfaced by the debug status line.
 */
export const REPLICATION_MAX_BYTES = 100 * 1024 * 1024;

/** Background sync interval: 5 minutes. */
export const REPLICATION_SYNC_INTERVAL_MS = 300_000;

/** A local read older than this syncs first: 15 minutes. */
export const REPLICATION_MAX_STALENESS_MS = 900_000;

/**
 * The local copy syncs entry NAMES only; a value is not downloaded until something reads it
 * (a read of a name-only key falls through to the network). The app reads every replicated
 * prefix from the network today, so nothing fetches values in bulk. `replication.sync`'s
 * `contentMissing` count is non-zero on a healthy lazy copy: it is not a fault.
 */
export const REPLICATION_CONTENT_FETCH = "lazy" as const;

export type ReplicationClientConfig = NonNullable<TinyCloudWebConfig["replication"]>;

/** Test seam: how the plugin and storage factory are obtained. Production uses dynamic imports. */
export interface ReplicationPluginLoader {
  registerPlugin(): Promise<void>;
  createStorage(): Promise<ReplicationClientConfig["storage"]>;
}

let pluginRegistered = false;

/** Production loader; also used by replicationOffPurge.ts (lazily, only when a copy may exist). */
export const defaultReplicationLoader: ReplicationPluginLoader = {
  async registerPlugin() {
    if (pluginRegistered) return; // registerBrowserReplica throws on duplicate registration
    // Dynamic on purpose: the optional plugin (and the web-sdk root, which is already in the main
    // graph) must not be evaluated unless the flag is ON.
    const [{ registerBrowserReplica }, { browserReplicaPlugin }] = await Promise.all([
      import("@tinycloud/web-sdk"),
      import("@tinycloud/web-sdk/replica"),
    ]);
    registerBrowserReplica(browserReplicaPlugin);
    pluginRegistered = true;
  },
  async createStorage() {
    const { loadIndexedDbReplicaStorage } = await import("@tinycloud/web-sdk/replica");
    // The encrypted adapter (AES-GCM, non-extractable keys). There is no plaintext fallback.
    return (await loadIndexedDbReplicaStorage())();
  },
};

/** The SDK sync scope of the production replication config: ONE source of truth (tests import it). */
export const REPLICATION_SYNC_SCOPE = "prefixes" as const;

/** Max time boot waits on local-copy cleanup, chunk load, and storage init before continuing without local replica. */
export const REPLICATION_BOOT_DEADLINE_MS = 5_000;

/** The `replication` option for sign-in/restore of `principal`, or undefined when replication is OFF for them. */
export async function buildReplicationConfig(
  principal: string | undefined,
  loader: ReplicationPluginLoader = defaultReplicationLoader,
  paused: boolean = isReplicationBindPaused(),
  deadlineMs: number = REPLICATION_BOOT_DEADLINE_MS,
): Promise<ReplicationClientConfig | undefined> {
  if (!isReplicationEnabled({ principal })) return undefined;
  // Paused (production builds): no bind, no kv/sync grant, nothing loaded; an existing copy is kept.
  if (paused) return undefined;
  try {
    return await withDeadline(deadlineMs, async () => {
      // A page-load purge may still be deleting the origin copy (a pending wipe): never build over it.
      await startupPurgeSettled();
      // Before any copy can exist: lets a later OFF load find it (replicationOffPurge.ts).
      noteReplicationCopyPossible();
      await loader.registerPlugin();
      return {
        enabled: true,
        prefixes: replicationPrefixes(),
        syncScope: REPLICATION_SYNC_SCOPE,
        maxBytes: REPLICATION_MAX_BYTES,
        syncIntervalMs: REPLICATION_SYNC_INTERVAL_MS,
        maxStalenessMs: REPLICATION_MAX_STALENESS_MS,
        contentFetch: REPLICATION_CONTENT_FETCH,
        storage: await loader.createStorage(),
        onEvent: recordReplicationEvent,
      };
    });
  } catch (caught) {
    if (caught instanceof DeadlineExceededError) {
      console.warn("[replication] local copy setup timed out at boot; continuing without local replica");
      return undefined;
    }
    throw caught;
  }
}

/** Spread into a client config: `{}` when OFF so the config object is unchanged. */
export async function replicationConfigPatch(
  principal: string | undefined,
  loader?: ReplicationPluginLoader,
  deadlineMs?: number,
): Promise<{ replication?: ReplicationClientConfig }> {
  const replication = await buildReplicationConfig(principal, loader, undefined, deadlineMs);
  return replication ? { replication } : {};
}

/** Prefixes brought up at the same time. ONE place; the node allows 3 at most. */
export const REPLICATION_FILL_POOL_SIZE = 2;
/** Minimum spacing between two prefix starts (each kv/sync holds a node DB connection while it loads). */
export const REPLICATION_FILL_START_GAP_MS = 200;
/**
 * The fill starts anyway this long after sign-in if the app's first load never settles. Longer than
 * the thread-list read's own retry budget (about 40 s), so the fill never starts its prefixes while
 * that read is still retrying on a stalled node.
 */
export const REPLICATION_FILL_FIRST_LOAD_DEADLINE_MS = 45_000;

const stoppedReplicationFills = new WeakSet<TinyCloudWeb>();
const activeReplicationFillTeardowns = new WeakMap<TinyCloudWeb, () => void>();

/** Prevent this session's queued application fill from starting after sign-out begins. */
export function stopReplicationFill(tcw: TinyCloudWeb): void {
  stoppedReplicationFills.add(tcw);
  activeReplicationFillTeardowns.get(tcw)?.();
  activeReplicationFillTeardowns.delete(tcw);
}

/** Test seam. Production uses the app's first-load signal and active-prefix discovery. */
export interface ReplicationFillDeps {
  firstLoadSettled?: () => Promise<void>;
  prefixes?: readonly string[];
  /** Test seam: resolve active prefixes when `prefixes` is omitted. */
  resolvePrefixes?: (tcw: TinyCloudWeb) => Promise<readonly string[]>;
  /** Test seam: avoid wall-clock spacing in focused queue tests. */
  startGapMs?: number;
}

/**
 * Determine which replicated KV prefixes are active for this account without issuing
 * `kv/sync` on unused connector folders:
 * - connected external connectors in `connector_state`
 * - any source with rows in `connector_meeting`
 * - any allowed prefix already opened in the local replica (`tcw.replication.status()`)
 *
 * Fails safe to the full `replicationPrefixes()` list when `tcw.sql` is unavailable or
 * the connectors read fails, so offline sync never silently drops on a transient error.
 */
export async function resolveActiveReplicationPrefixes(tcw: TinyCloudWeb): Promise<string[]> {
  const allowed = replicationPrefixes();
  const sql = (tcw as { sql?: { db?: unknown } }).sql;
  if (!sql || typeof sql.db !== "function") return allowed;
  try {
    const summary = await getConnectorStartupSummary(tcw);
    if (!summary.ok) return allowed;
    const activeSources = new Set<string>(summary.data.meetingSources);
    for (const [id, conn] of Object.entries(summary.data.connections)) {
      if (conn.status === "connected") activeSources.add(id);
    }
    const activeSet = new Set<string>(replicationPrefixesForSources(activeSources));
    const statusFn = tcw.replication?.status;
    if (typeof statusFn === "function") {
      try {
        const entries = await statusFn.call(tcw.replication);
        if (Array.isArray(entries)) {
          const allowedSet = new Set(allowed);
          for (const entry of entries) {
            const prefix = (entry as { prefix?: unknown } | null)?.prefix;
            if (typeof prefix === "string" && allowedSet.has(prefix)) activeSet.add(prefix);
          }
        }
      } catch {
        // Local replica status is optional; SQL active sources still apply.
      }
    }
    return allowed.filter((prefix) => activeSet.has(prefix));
  } catch {
    return allowed;
  }
}

function sleep(ms: number): Promise<void> {
  // Executor form on purpose: this tsconfig's lib has no Promise.withResolvers.
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

const terminalGrantRefusals = new WeakSet<TinyCloudWeb>();

async function isNonCompactGrantRefusal(error: unknown): Promise<boolean> {
  if (!(error instanceof Error) || error.name !== "ReplicaError" ||
      (error as Error & { code?: unknown }).code !== "GRANT_FORMAT_UNSUPPORTED") return false;
  // Keep replica code out of the root bundle when replication is disabled.
  const replica = await import("@tinycloud/replica").catch(() => undefined);
  return replica
    ? replica.isReplicaError(error, replica.ReplicaErrorCode.GRANT_FORMAT_UNSUPPORTED)
    : false;
}

/**
 * Starts the first sync of a freshly signed-in/restored replica client. Nothing in the SDK does:
 * a prefix is opened (first-synced, put on the interval timer) only by a read-through read or by
 * `replication.sync()`, and the app's transcript reads are `source: "network"`.
 * Only when this client HAS a replication controller and the user's opt-in is ON (re-checked before
 * EVERY prefix start), and never while a removal of the copy is in flight. The fill waits for the
 * app's first data load to settle (success or error; at most REPLICATION_FILL_FIRST_LOAD_DEADLINE_MS),
 * then probes one prefix before starting the remaining bounded, spaced worker fill (at most
 * REPLICATION_FILL_POOL_SIZE in flight, starts spaced REPLICATION_FILL_START_GAP_MS apart, so a burst
 * of kv/sync does not queue the app's reads). The probe prevents a session-wide non-compact grant
 * refusal from fanning out across concurrent prefix starts.
 * A worker prefix starts only while the tab is visible and no foreground request (the visible screen's
 * reads, a user action) is in flight (`whenForegroundIdle`).
 * Switch-off / sign-out (controller gone) stops every prefix not yet started; one already started is
 * left to the SDK's own teardown. A non-compact-UCAN refusal is terminal for this client session:
 * close the controller and log once. Other sync errors do not stop later prefixes.
 */
export function startReplicationFill(
  tcw: TinyCloudWeb,
  isEnabled: () => boolean = () => isReplicationEnabled({ principal: tcw.did }),
  deps: ReplicationFillDeps = {},
): void {
  const canStart = (): boolean =>
    !stoppedReplicationFills.has(tcw) && !terminalGrantRefusals.has(tcw) && clientHasReplication(tcw) && isEnabled();
  if (!canStart()) return;
  activeReplicationFillTeardowns.get(tcw)?.();
  activeReplicationFillTeardowns.delete(tcw);
  if (!deps.firstLoadSettled) resetAppFirstLoad(); // a new sign-in/restore waits for ITS first load
  const firstLoadSettled = deps.firstLoadSettled ?? appFirstLoadSettled;
  const startGapMs = deps.startGapMs ?? REPLICATION_FILL_START_GAP_MS;

  const queue: string[] = [];
  const queuedOrSynced = new Set<string>();
  let firstLoadDone = false;
  let probed = false;
  let draining = false;
  let refreshing = false;
  let refreshPending = false;
  let disposed = false;
  let unsubscribeInvalidation: (() => void) | null = null;

  const teardown = (): void => {
    disposed = true;
    queue.length = 0;
    unsubscribeInvalidation?.();
    unsubscribeInvalidation = null;
    if (activeReplicationFillTeardowns.get(tcw) === teardown) {
      activeReplicationFillTeardowns.delete(tcw);
    }
  };

  const stopForGrantRefusal = async (error: unknown): Promise<void> => {
    if (!await isNonCompactGrantRefusal(error) || terminalGrantRefusals.has(tcw)) return;
    terminalGrantRefusals.add(tcw);
    teardown();
    console.debug("[replication] stopped for session: compact UCAN required");
    try {
      void Promise.resolve(tcw.replication?.close()).catch(() => undefined);
    } catch {
      // The grant refusal is terminal even if teardown itself fails.
    }
  };

  const syncPrefix = (prefix: string): Promise<unknown> => {
    if (disposed || !canStart()) return Promise.resolve();
    try {
      return Promise.resolve(tcw.replication?.sync({ prefix })).catch(stopForGrantRefusal);
    } catch (error) {
      return stopForGrantRefusal(error);
    }
  };

  const drainQueue = async (): Promise<void> => {
    if (draining || disposed || !canStart() || queue.length === 0) return;
    draining = true;
    try {
      while (!disposed && canStart() && queue.length > 0) {
        // The grant refusal applies to the entire session. Probe one prefix before starting
        // workers so a rejected grant cannot fan out into several concurrent retries.
        if (!probed) {
          const firstPrefix = queue.shift();
          if (!firstPrefix) break;
          probed = true;
          // Same rule as every worker start: never beside the screen's own requests (or in a hidden tab).
          await whenForegroundIdle();
          if (disposed || !canStart()) break;
          // An unsettled first sync must not hold the rest of the fill forever: bound it by the same deadline.
          let cancelProbeDeadline = (): void => {};
          const probeDeadline = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, REPLICATION_FILL_FIRST_LOAD_DEADLINE_MS);
            cancelProbeDeadline = () => clearTimeout(timer);
          });
          await Promise.race([syncPrefix(firstPrefix), probeDeadline]);
          cancelProbeDeadline();
          if (disposed || terminalGrantRefusals.has(tcw) || !canStart()) break;
          if (startGapMs > 0) await sleep(startGapMs);
          if (queue.length === 0) break;
        }

        // Once the first sync succeeds, other errors retain the existing bounded fill behavior.
        let turn: Promise<void> = Promise.resolve();
        const worker = async (): Promise<void> => {
          while (!disposed && queue.length > 0) {
            const prefix = queue.shift()!;
            let sync: Promise<unknown> | undefined;
            // Each start also waits for the screen's own requests (and a visible tab):
            // a kv/sync holds a node DB connection, so it never starts beside them.
            const slot = turn.then(whenForegroundIdle).then(() => {
              if (disposed || !canStart()) { queue.length = 0; return undefined; }
              sync = syncPrefix(prefix);
              return startGapMs > 0 ? sleep(startGapMs) : Promise.resolve();
            });
            turn = slot;
            await slot;
            await sync;
          }
        };
        await Promise.all(Array.from({ length: REPLICATION_FILL_POOL_SIZE }, worker));
      }
    } finally {
      draining = false;
    }
  };

  const refreshActivePrefixes = async (): Promise<void> => {
    if (!firstLoadDone || disposed || !canStart()) return;
    if (refreshing) {
      refreshPending = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshPending = false;
        const resolved = deps.prefixes
          ? [...deps.prefixes]
          : [...await (deps.resolvePrefixes ?? resolveActiveReplicationPrefixes)(tcw)];
        if (disposed || !canStart()) return;
        for (const prefix of resolved) {
          if (!queuedOrSynced.has(prefix)) {
            queuedOrSynced.add(prefix);
            queue.push(prefix);
          }
        }
        if (queue.length > 0) await drainQueue();
      } while (refreshPending && !disposed && canStart());
    } finally {
      refreshing = false;
    }
  };

  activeReplicationFillTeardowns.set(tcw, teardown);
  if (!deps.prefixes) {
    unsubscribeInvalidation = subscribeConnectorStartupSummaryInvalidation(tcw, () => {
      void refreshActivePrefixes().catch(() => undefined);
    });
  }

  void (async () => {
    await startupPurgeSettled();
    let cancelDeadline = (): void => {};
    const deadline = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, REPLICATION_FILL_FIRST_LOAD_DEADLINE_MS);
      cancelDeadline = () => clearTimeout(timer);
    });
    await Promise.race([firstLoadSettled().catch(() => undefined), deadline]);
    cancelDeadline();
    if (disposed || !canStart()) {
      teardown();
      return;
    }
    firstLoadDone = true;
    await refreshActivePrefixes();
  })().catch(() => undefined);
}
