import { BOT_HISTORY_GRANT_KEY_PREFIX } from "../bot-history.js";
import { BOT_STATE_GRANT_KEY_PREFIX, BOT_STATE_REVOKED_KEY_PREFIX } from "../bot-state.js";
import { BOTS_REGISTRY_KEY_PREFIX, MAIN_BOT_KEY, type BotsRegistry } from "../bots-registry.js";
import type { BotDeletions } from "../bot-deletion.js";
import { EXO_HELD_KEY_PREFIX, EXO_LEDGER_KEY_PREFIX, EXO_SOURCE_LOCK_KEY_PREFIX } from "../exo/durable-ledger.js";
import { EXO_MIRROR_JOBS_PREFIX } from "../exo/stores.js";
import { DELETED_MEETING_KEY_PREFIX, DISABLED_KEY_PREFIX, CORRUPT_PURGED_KEY_PREFIX, PURGE_LEDGER_KEY_PREFIX } from "../routes/connector-webhooks.js";
import { TRUSTBOT_STANDING_APPROVAL_KEY_PREFIX } from "../trustbot-reads/standing-store.js";
import { AGENT_GRANT_KEY_PREFIX } from "./agent-grant-store.js";
import { calendarAutojoinTenantPrefixes, capturesHoldClaimOf } from "./calendar-autojoin-store.js";
import { CORRUPT_KEY_PREFIX, DEAD_KEY_PREFIX, PENDING_KEY_PREFIX } from "./connector-queue.js";
import { CREDENTIAL_KEY_PREFIX } from "./credential-store.js";
import type { EraseRoot, EraseStep } from "./erase-address.js";
import type { EraseKv } from "./erase-store.js";
import { FIREFLIES_IMPORT_GRANT_KEY_PREFIX } from "./fireflies-grant-store.js";
import type { RemoveAllResult } from "./recordings-erase.js";
import { TRANSCRIBER_INDEX_KEY_PREFIX } from "./transcriber-index.js";
import { TRANSCRIPT_DELIVERY_KEY_PREFIX } from "./transcript-delivery.js";
import { WEBHOOK_CONFIG_KEY_PREFIX } from "./webhook-tokens.js";

/**
 * TC-4416: the places the server holds an address's data, and the steps that remove them. One table of prefixes serves both
 * the generic deletes and the read-back, so a root cannot be erased from one list and read back from another.
 */

/** The Google Calendar credential source (`GOOGLE_AUTOJOIN_CREDENTIAL_SOURCE`). */
export const GOOGLE_CALENDAR_SOURCE = "google-calendar";

/** The OpenKey-style DID the standing approvals are keyed by. */
const standingOwner = (address: string) => `did:pkh:eip155:1:${address}`;

export type RootName =
  | "webhook-token" | "webhook-queue" | "webhook-ledger" | "webhook-disabled" | "deleted-markers"
  | "exo" | "grants" | "credentials" | "bots" | "trustbot-standing" | "calendar-autojoin" | "transcriber";

type PrefixTable = Record<RootName, (address: string, sources: readonly string[]) => string[]>;

const bySource = (prefix: string, address: string, sources: readonly string[]) => sources.map((source) => `${prefix}/${source}/${address}`);

export const ROOT_PREFIXES: PrefixTable = {
  "webhook-token": (a) => [`${WEBHOOK_CONFIG_KEY_PREFIX}${a}`],
  "webhook-queue": (a, s) => [
    ...bySource(PENDING_KEY_PREFIX, a, s), ...bySource(DEAD_KEY_PREFIX, a, s), ...bySource(CORRUPT_KEY_PREFIX, a, s),
  ],
  "webhook-ledger": (a, s) => [...bySource(PURGE_LEDGER_KEY_PREFIX, a, s), ...bySource(CORRUPT_PURGED_KEY_PREFIX, a, s)],
  "webhook-disabled": (a) => [`${DISABLED_KEY_PREFIX}/${a}`],
  // `<DELETED_MEETING_KEY_PREFIX>/<source>/<address>/<sha256(meeting id)>`: one prefix per source, whichever source wrote the marker.
  "deleted-markers": (a, s) => s.map((source) => `${DELETED_MEETING_KEY_PREFIX}/${source}/${a}/`),
  exo: (a) => [EXO_MIRROR_JOBS_PREFIX, EXO_LEDGER_KEY_PREFIX, EXO_HELD_KEY_PREFIX, EXO_SOURCE_LOCK_KEY_PREFIX].map((prefix) => `${prefix}${a}/`),
  grants: (a) => [`delegations/${a}`, `delegations/exo-sync/${a}`, `${FIREFLIES_IMPORT_GRANT_KEY_PREFIX}${a}`, `${AGENT_GRANT_KEY_PREFIX}${a}`],
  credentials: (a, s) => [...new Set([...s, GOOGLE_CALENDAR_SOURCE])].map((source) => `${CREDENTIAL_KEY_PREFIX}${source}/${a}`),
  bots: (a) => [
    `${BOTS_REGISTRY_KEY_PREFIX}${a}`,
    `${BOT_HISTORY_GRANT_KEY_PREFIX}${a}`,
    `${BOT_STATE_GRANT_KEY_PREFIX}${a}`,
    `${BOT_STATE_REVOKED_KEY_PREFIX}${a}`,
  ],
  "trustbot-standing": (a) => [`${TRUSTBOT_STANDING_APPROVAL_KEY_PREFIX}${standingOwner(a)}`],
  "calendar-autojoin": (a) => calendarAutojoinTenantPrefixes(a),
  transcriber: (a) => [`${TRANSCRIBER_INDEX_KEY_PREFIX}${a}`, `${TRANSCRIPT_DELIVERY_KEY_PREFIX}${a}`],
};

/**
 * TrustBot's read grants are sealed records under `trustbot/read-grants/v1/<reader>/<owner>` (and the Telegram twin). Their manifest
 * entries allow get, put and del but not list, and the reader id is not known here, so each grant store removes and names its own
 * record: the erase reads that exact key back and adds no verb to the manifest.
 */
export interface TrustbotGrantRecords {
  recordKey(address: string): string;
  erase(address: string): Promise<void>;
}

/** The read-back roots. `sources`: every connector source an address can have rows for. */
export function createEraseRoots(
  sources: readonly string[],
  trustbotGrants: readonly Pick<TrustbotGrantRecords, "recordKey">[] = [],
  loadTrustbotGrants?: EraseStepPorts["loadTrustbotGrants"],
): EraseRoot[] {
  const listed = (Object.keys(ROOT_PREFIXES) as RootName[]).map((name): EraseRoot => ({ name, prefixes: (address) => ROOT_PREFIXES[name](address, sources) }));
  return [
    ...listed,
    // The capture documents are keyed by meeting-URL hash and list their claimants inside: the read-back scans them.
    { name: "calendar-captures", prefixes: () => [], held: (address, kv) => capturesHoldClaimOf(kv, address) },
    {
      name: "trustbot-grants",
      prefixes: () => [],
      keys: (address) => trustbotGrants.map((grants) => grants.recordKey(address)),
      // With TrustBot reads off the stores are not running; the read-back reaches them the way the step does. Stores that cannot be
      // started count as holding data: the grants cannot be shown gone.
      ...(loadTrustbotGrants && trustbotGrants.length === 0 && {
        held: async (address: string, kv: EraseKv) => {
          const loaded = await loadTrustbotGrants();
          if (!loaded) return true;
          for (const grants of loaded) if ((await kv.get(grants.recordKey(address))) !== null) return true;
          return false;
        },
      }),
    },
  ];
}

async function deleteUnder(kv: EraseKv, prefix: string): Promise<void> {
  for (const key of await kv.list(prefix)) await kv.delete(key);
}

/** The bots service's answer to an owner-wide erase of Main: confirmed gone, accepted but not yet confirmed, or refused or unreachable. */
export type MainBotErase = "gone" | "pending" | "failed";

export interface EraseStepPorts {
  kv: EraseKv;
  /** Every connector source an address can have rows for: the registered and ledger-only sources. */
  sources: readonly string[];
  /** Absent while Calendar autojoin is off. */
  calendar?: {
    revokeForErase(address: string): Promise<"ok" | "not_applicable" | "failed">;
    /** The connection's own disconnect, without the Exo owner-space teardown. */
    disconnect(address: string): Promise<unknown>;
    /** Removes the connection, status, occurrence and sent-marker rows through the store's caches. */
    eraseTenant(address: string): Promise<void>;
  };
  /** The domain delete of one credential row. */
  deleteCredential(source: string, address: string): Promise<void>;
  /** Stops an in-flight drain for the address. */
  abortDrain?(address: string): void;
  tokens?: { revoke(address: string): Promise<void> };
  queue?: { clear(source: string, address: string): Promise<unknown> };
  control?: { clearLedger(source: string, address: string): Promise<void>; clearQuarantinedLedger(source: string, address: string): Promise<void> };
  /** Removes a stored delegation (the transcript-writer grant, the Exo sync grant, the Fireflies import grant). */
  removeGrants: Array<(address: string) => Promise<void>>;
  bots?: {
    registry: Pick<BotsRegistry, "read" | "beginDelete">;
    deletions: Pick<BotDeletions, "run">;
    /** The bots service's owner-wide erase of Main's data. Absent until the service offers one: the step then fails closed. */
    mainErase?: { erase(address: string): Promise<MainBotErase> };
  };
  /** Null when the transcriber service is not configured. */
  removeRecordings?: (address: string) => Promise<RemoveAllResult>;
  /** The delivery worker: drops the address's cached grant, staged state and queued work, after any in-flight delivery. */
  deliveryWorker?: { forget(address: string): Promise<void> };
  /** Drops the address's cached delivery state and deletes its row. */
  deliveryStore?: { remove(address: string): Promise<void> };
  /** Drops the address's cached index document and deletes its row. */
  transcriberIndex?: { forget(address: string): Promise<void>; entries(address: string): Promise<{ ids: string[] }> };
  /** The sealed TrustBot read-grant stores (the main one and the Telegram one). Absent while TrustBot reads are off. */
  trustbotGrants?: readonly TrustbotGrantRecords[];
  /**
   * Starts the sealed grant stores for the erase when TrustBot reads are off, so grants stored while they were on are still erased
   * and read back. Absent in a process that cannot start them (no enclave key): there the step has nothing it can reach.
   */
  loadTrustbotGrants?: () => Promise<readonly TrustbotGrantRecords[] | undefined>;
}

const lastResult = (results: readonly { step: string; status: string }[], step: string) => results.find((result) => result.step === step)?.status;

/**
 * The steps, in order. The Google revoke is FIRST: a token is revoked before anything that could lose track of it is removed.
 * Every step is idempotent and none touches owner-space data (no grant is exercised against an owner's space).
 */
export function createEraseSteps(ports: EraseStepPorts): EraseStep[] {
  const { kv, sources } = ports;
  const rows = (root: RootName, address: string, only?: (prefix: string) => boolean) =>
    Promise.all(ROOT_PREFIXES[root](address, sources).filter(only ?? (() => true)).map((prefix) => deleteUnder(kv, prefix)));

  return [
    {
      // 1. Revoke the Google token while the custody row still holds it; the connection's own disconnect then ends custody.
      name: "google-token",
      async run(address) {
        if (!ports.calendar) {
          // Without the calendar service nothing here can revoke a token. A stored one stays (and the erase stays pending)
          // until it can be revoked; deleting its row would lose it unrevoked.
          const stored = await kv.list(`${CREDENTIAL_KEY_PREFIX}${GOOGLE_CALENDAR_SOURCE}/${address}`);
          return stored.length > 0 ? { status: "failed", code: "google_revoke_unavailable" } : { status: "skipped", code: "calendar_off" };
        }
        const outcome = await ports.calendar.revokeForErase(address);
        if (outcome === "failed") return { status: "failed", code: "google_revoke_unconfirmed" };
        await ports.calendar.disconnect(address);
      },
    },
    {
      // 2. Stop intake: the webhook token (so deliveries stop resolving), then an in-flight drain.
      name: "webhook-intake",
      async run(address) {
        if (ports.tokens) {
          await ports.tokens.revoke(address);
        } else if ((await kv.list(`${WEBHOOK_CONFIG_KEY_PREFIX}${address}`)).length > 0) {
          // Webhooks are off in this process, so no token can be revoked here. The config row is the only index from the address to
          // its token: deleting it would orphan a token that resolves to the erased address if webhooks are turned back on.
          return { status: "failed", code: "webhook_tokens_unavailable" };
        }
        ports.abortDrain?.(address);
        await rows("webhook-token", address);
        await rows("webhook-disabled", address);
      },
    },
    {
      // 3. Pending, dead-letter, corrupt queues and purge ledgers, per source, then the deleted-meeting markers.
      name: "webhook-queues",
      async run(address) {
        for (const source of sources) {
          await ports.queue?.clear(source, address);
          await ports.control?.clearLedger(source, address);
          await ports.control?.clearQuarantinedLedger(source, address);
        }
        await rows("webhook-queue", address);
        await rows("webhook-ledger", address);
        await rows("deleted-markers", address);
      },
    },
    {
      // 4. Stored delegations and the Exo rows the backend holds in its own space.
      name: "grants-and-exo",
      async run(address) {
        // The worker's cached grant and staged work go first, so no delivery uses the grant that is about to be removed.
        await ports.deliveryWorker?.forget(address);
        for (const remove of ports.removeGrants) await remove(address);
        // A delivery between the two may have cached the grant again: forget it once the stored one is gone, so no envelope outlives it.
        await ports.deliveryWorker?.forget(address);
        await rows("grants", address);
        await rows("exo", address);
      },
    },
    {
      // 5. Credential rows. The Google one stays when its revoke is unconfirmed: it is what the retry revokes.
      name: "credentials",
      async run(address, context) {
        const googleUnconfirmed = lastResult(context.results, "google-token") === "failed";
        for (const source of new Set([...sources, GOOGLE_CALENDAR_SOURCE])) {
          if (source === GOOGLE_CALENDAR_SOURCE && googleUnconfirmed) continue;
          await ports.deleteCredential(source, address);
        }
        await rows("credentials", address, (prefix) => !(googleUnconfirmed && prefix.includes(`/${GOOGLE_CALENDAR_SOURCE}/`)));
      },
    },
    {
      // 6. Calendar autojoin: connection, status, scheduled occurrences and sent markers.
      name: "calendar-autojoin",
      async run(address) {
        if (ports.calendar) await ports.calendar.eraseTenant(address);
        else if (await capturesHoldClaimOf(kv, address)) return { status: "failed", code: "calendar_off_captures_remain" };
        await rows("calendar-autojoin", address);
      },
    },
    {
      // 7. Each sibling bot through the existing bot deletion (its working state on the bots service, then its stored permission),
      // then Main's owner-wide erase on the bots service. The registry and history-grant rows are the only handle to that data:
      // they go only once the service has confirmed it gone.
      name: "bots",
      async run(address) {
        if (!ports.bots) {
          // No bots service is configured in this process. Rows the service once made are the only handle to data held there:
          // they stay, and the erase stays pending, until the service is configured and can confirm it gone.
          const handles = [
            ...await kv.list(`${BOTS_REGISTRY_KEY_PREFIX}${address}`),
            ...await kv.list(`${BOT_HISTORY_GRANT_KEY_PREFIX}${address}`),
            ...await kv.list(`${BOT_STATE_GRANT_KEY_PREFIX}${address}`),
            ...await kv.list(`${BOT_STATE_REVOKED_KEY_PREFIX}${address}`),
          ];
          if (handles.length > 0) return { status: "failed", code: "bots_service_unavailable" };
          return { status: "skipped", code: "bots_off" };
        }
        const { registry, deletions, mainErase } = ports.bots;
        let pending = false;
        for (const bot of (await registry.read(address)).bots) {
          if (bot.key === MAIN_BOT_KEY) continue;
          const began = await registry.beginDelete(address, bot.key);
          if (!began.ok && began.error !== "not_found") {
            pending = true;
            continue;
          }
          const outcome = await deletions.run(address, bot.key);
          if (outcome !== "deleted" && outcome !== "not_deleting") pending = true;
        }
        for (const entry of (await registry.read(address)).deleted) {
          // A permission that came back after its bot was deleted is removed again by the same flow.
          if ((await deletions.run(address, entry.key)) !== "deleted") pending = true;
        }
        if ((await registry.read(address)).bots.some((bot) => bot.key !== MAIN_BOT_KEY)) pending = true;
        // Main cannot be deleted, so its data is removed by the service's owner-wide erase. Tried on every pass, siblings or not.
        let main: MainBotErase | "unavailable" = "unavailable";
        if (mainErase) main = await mainErase.erase(address);
        if (pending) return { status: "failed", code: "bot_deletion_pending" };
        if (main === "unavailable") return { status: "failed", code: "main_bot_erase_unavailable" };
        if (main !== "gone") return { status: "failed", code: main === "pending" ? "main_bot_erase_pending" : "main_bot_erase_failed" };
        await rows("bots", address);
      },
    },
    {
      // 8. TrustBot read grants and standing approvals. The read audit is left to its own 90-day purge.
      name: "trustbot",
      async run(address) {
        let grants = ports.trustbotGrants ?? [];
        if (grants.length === 0 && ports.loadTrustbotGrants) {
          const loaded = await ports.loadTrustbotGrants();
          // The stores could not be started, so a grant stored while reads were on cannot be shown gone: stay pending and retry.
          if (!loaded) return { status: "failed", code: "trustbot_grants_unavailable" };
          grants = loaded;
        }
        for (const store of grants) await store.erase(address);
        await rows("trustbot-standing", address);
      },
    },
    {
      // 9. Recordings at the capture provider and the private cloud, proven by the provider's own read-back.
      name: "recordings",
      async run(address) {
        if (!ports.removeRecordings) {
          // Nothing here can remove a recording, and the index is the only map to them: live entries mean the erase is not done.
          if (ports.transcriberIndex && (await ports.transcriberIndex.entries(address)).ids.length > 0) {
            return { status: "failed", code: "transcriber_unavailable" };
          }
          return { status: "skipped", code: "transcriber_off" };
        }
        const result = await ports.removeRecordings(address);
        if (result.privateCloud.failed) return { status: "failed", code: "private_cloud_failed" };
        if (result.deleting > 0 || result.failed > 0) return { status: "failed", code: "recordings_unconfirmed" };
      },
    },
    {
      // 10. The index and delivery rows go only after the recordings are confirmed gone: they are what the retry works from.
      name: "transcriber-rows",
      async run(address, context) {
        const recordings = lastResult(context.results, "recordings");
        if (recordings === "failed") return { status: "skipped", code: "recordings_unconfirmed" };
        // Whatever the worker staged since the grants step is dropped before the row it would be written to goes.
        await ports.deliveryWorker?.forget(address);
        await ports.transcriberIndex?.forget(address);
        await ports.deliveryStore?.remove(address);
        await rows("transcriber", address);
      },
    },
  ];
}
