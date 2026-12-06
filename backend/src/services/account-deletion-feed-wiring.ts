import { createFeedClient } from "./account-deletion-feed-client.js";
import { FEED_ENV, feedConfigFromEnv } from "./account-deletion-feed-config.js";
import { AccountDeletionFeedReader, type FeedErasePort } from "./account-deletion-feed.js";
import { addressHash, type EraseKv, type EraseStore } from "./erase-store.js";

export interface AccountDeletionFeedDeps {
  env: Record<string, string | undefined>;
  /** The backend space's key-value, through the storage lane every writer shares. */
  kv: EraseKv;
  store: EraseStore;
  /** Null while the account erase is switched off (ACCOUNT_ERASE_ENABLED): only a dry run can be built then. */
  erase: { eraseAddress(address: string, options: { eventId: string }): Promise<unknown> } | null;
  fetch?: typeof fetch;
  now?: () => number;
  /** How many accounts are known, when that is available; the feed itself does not say. */
  knownAccounts?: () => Promise<number | null>;
}

/**
 * The reader, or null. Null without `ACCOUNT_DELETION_FEED_ENABLED=true`, and when enabled with a setting that is missing or
 * invalid: either way nothing is constructed, so there is no timer and no request. One log line says which.
 */
export function createAccountDeletionFeedReader(deps: AccountDeletionFeedDeps): AccountDeletionFeedReader | null {
  const config = feedConfigFromEnv(deps.env);
  if (config.state === "disabled") {
    console.log("[account-deletion-feed] disabled");
    return null;
  }
  if (config.state === "invalid") {
    console.error(`[account-deletion-feed] not_started reason=invalid_config settings=${config.problems.join(",")} alert=true`);
    return null;
  }
  const eraseService = deps.erase;
  if (config.execute && eraseService === null) {
    // The erase's retrier and tombstone load run only with the erase on: a real erase handed to nothing would be lost.
    console.error(`[account-deletion-feed] not_started reason=erase_switch_off setting=${FEED_ENV.execute} alert=true`);
    return null;
  }
  const now = deps.now ?? Date.now;
  const erase: FeedErasePort = {
    // Unreachable in a dry run, the only mode built without the erase.
    eraseAddress: (address, options) => (eraseService ? eraseService.eraseAddress(address, options) : Promise.reject(new Error("erase_off"))),
    erasedAt: (address) => deps.store.deletedAt(address),
    writeSkipReceipt: async (address, eventId, code) => {
      const at = now();
      await deps.store.writeReceipt(deps.store.newReceiptId(), {
        v: 1,
        addressHash: addressHash(address),
        eventId,
        startedAt: at,
        completedAt: at,
        attempts: 0,
        steps: [{ step: "feed", status: "skipped", code }],
      });
    },
  };
  console.log(`[account-deletion-feed] enabled mode=${config.execute ? "execute" : "dry_run"} poll_interval_ms=${config.pollIntervalMs} max_events=${config.maxEvents}`);
  return new AccountDeletionFeedReader({
    kv: deps.kv,
    client: createFeedClient({ origin: config.origin, token: config.token, environment: config.environment, fetch: deps.fetch }),
    erase,
    execute: config.execute,
    pollIntervalMs: config.pollIntervalMs,
    maxEvents: config.maxEvents,
    knownAccounts: deps.knownAccounts,
    now: deps.now,
  });
}
