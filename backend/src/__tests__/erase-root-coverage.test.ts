import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BACKEND_KV_ROOTS } from "../backend-kv-roots.js";
import { ACCOUNT_DELETION_FEED_KEY_PREFIX } from "../services/account-deletion-feed.js";
import { createEraseRoots, ROOT_PREFIXES } from "../services/erase-steps.js";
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
  [ACCOUNT_DELETION_FEED_KEY_PREFIX]: "the feed reader's own cursor, held events (addresses dropped when closed), cancel keys and breaker latch",
};

/**
 * Roots whose children are keyed differently, so a prefix listed under one child says nothing about the others: each child is
 * covered on its own. `null`: a prefix in `ROOT_PREFIXES` lists it for the address. A reason: it is keyed by something else and the
 * erase reaches it another way. The children are read from the store's source, so a new one cannot be left out unnoticed.
 */
const SPLIT_ROOTS: Record<string, { source: string; children: Record<string, string | null> }> = {
  "calendar-autojoin/v1/": {
    source: new URL("../services/calendar-autojoin-store.ts", import.meta.url).pathname,
    children: {
      "connections/": null,
      "status/": null,
      "occurrences/": null,
      "sent/": null,
      "captures/": "keyed by meeting-URL hash; the store removes the address's claims and the read-back scans the documents",
    },
  },
};

test("every key root the backend writes is erased by a prefix or named as not listed by prefix", () => {
  const listed = Object.values(ROOT_PREFIXES).flatMap((prefixes) => prefixes(ADDRESS, SOURCES));
  const unaccounted = BACKEND_KV_ROOTS.filter(
    (root) => !(root in NOT_LISTED_BY_PREFIX) && !(root in SPLIT_ROOTS) && !listed.some((prefix) => prefix.startsWith(root)),
  );
  expect(unaccounted).toEqual([]);
});

test("a root named as not listed is still a root the backend writes", () => {
  for (const root of [...Object.keys(NOT_LISTED_BY_PREFIX), ...Object.keys(SPLIT_ROOTS)]) expect(BACKEND_KV_ROOTS).toContain(root);
});

test("a split root is covered child by child: every child the store writes is listed or reached another way", () => {
  const listed = Object.values(ROOT_PREFIXES).flatMap((prefixes) => prefixes(ADDRESS, SOURCES));
  const reachedAnotherWay = createEraseRoots(SOURCES).filter((root) => root.held).length;
  for (const [root, { source, children }] of Object.entries(SPLIT_ROOTS)) {
    const written = new Set([...readFileSync(source, "utf8").matchAll(new RegExp("\\$\\{CALENDAR_AUTOJOIN_KEY_PREFIX\\}([a-z]+/)", "g"))].map((match) => match[1]));
    expect([...written].sort()).toEqual(Object.keys(children).sort());
    for (const [child, reason] of Object.entries(children)) {
      if (reason === null) expect(listed.some((prefix) => prefix.startsWith(`${root}${child}`))).toBe(true);
      else expect(reachedAnotherWay).toBeGreaterThan(0);
    }
  }
});
