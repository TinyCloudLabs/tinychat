import { expect, test } from "bun:test";
import { BACKEND_KV_ROOTS } from "../backend-kv-roots.js";
import { ROOT_PREFIXES } from "../services/erase-steps.js";
import { ERASED_KEY_PREFIX, ERASE_PENDING_KEY_PREFIX, ERASE_RECEIPT_KEY_PREFIX } from "../services/erase-store.js";
import { HOSTED_IDENTITY_KEY } from "../services/assemblyai-hosted.js";
import { TRUSTBOT_READ_AUDIT_KEY_PREFIX } from "../trustbot-reads/audit.js";
import { TRUSTBOT_READ_GRANT_KEY_PREFIX, TRUSTBOT_TELEGRAM_READ_GRANT_KEY_PREFIX } from "../trustbot-reads/grants.js";
import { WEBHOOK_TOKEN_KEY_PREFIX } from "../services/webhook-tokens.js";

const ADDRESS = "0x7d033300000000000000000000000000000073f2";
const SOURCES = ["fireflies", "granola"];

/**
 * The roots the erase does not list by prefix, and why. A key root a store adds to the backend's own space has to be erased by a
 * prefix in `ROOT_PREFIXES` or be named here with the reason it is not, so a new per-address store cannot be left out unnoticed.
 */
const NOT_LISTED_BY_PREFIX: Record<string, string> = {
  [WEBHOOK_TOKEN_KEY_PREFIX]: "token-keyed rows: the token store revokes the address's tokens",
  [TRUSTBOT_READ_GRANT_KEY_PREFIX]: "sealed record named by its own store, removed and read back by exact key",
  [TRUSTBOT_TELEGRAM_READ_GRANT_KEY_PREFIX]: "sealed record named by its own store, removed and read back by exact key",
  [TRUSTBOT_READ_AUDIT_KEY_PREFIX]: "kept for its own 90-day purge",
  [HOSTED_IDENTITY_KEY]: "the service's own identity, not an address's data",
  [ERASED_KEY_PREFIX]: "the erase's own tombstones",
  [ERASE_PENDING_KEY_PREFIX]: "the erase's own pending rows",
  [ERASE_RECEIPT_KEY_PREFIX]: "the erase's own receipts",
};

test("every key root the backend writes is erased by a prefix or named as not listed by prefix", () => {
  const listed = Object.values(ROOT_PREFIXES).flatMap((prefixes) => prefixes(ADDRESS, SOURCES));
  const unaccounted = BACKEND_KV_ROOTS.filter((root) => !(root in NOT_LISTED_BY_PREFIX) && !listed.some((prefix) => prefix.startsWith(root)));
  expect(unaccounted).toEqual([]);
});

test("a root named as not listed is still a root the backend writes", () => {
  for (const root of Object.keys(NOT_LISTED_BY_PREFIX)) expect(BACKEND_KV_ROOTS).toContain(root);
});
