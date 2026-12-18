// TC-4019. Revocation cases adapted from Sam Gbafa’s PR #1005 (8c573bd64).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotManager } from "../bot";
import { HistoryJournal, type HistoryGrantUpdate, readHistoryRevocation, updateHistoryPermission } from "../history";
import { OwnerManifests } from "../manifest";
import { createApp } from "../server";
import { signedCallHeader } from "../signed-call";
import { botLayout } from "../layout";
import { botIdFor } from "../owner";

const tmp = mkdtempSync(join(tmpdir(), "bot-history-revoke-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const owner = "did:pkh:eip155:1:0x" + "22".repeat(20);
const options = { signerDid: "did:pkh:eip155:1:0x" + "11".repeat(20), host: "https://node.test", policy: "notice-then-expiry-30-days" as const };
const DAY = 86_400_000;
const revoke = (cid: string, revision: number): HistoryGrantUpdate => ({ kind: "revoke", cid, revision });
const extend = (cid: string, revision: number): HistoryGrantUpdate => ({ kind: "extend", cid, revision });

function setup() {
  const root = mkdtempSync(join(tmp, "case-"));
  const layout = botLayout(botIdFor(owner), { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") });
  return { layout, journal: new HistoryJournal(layout, options) };
}

test("a journal revoked before it was ever tagged accepts the signed revoke and keeps it across a restart", () => {
  const { layout, journal } = setup();
  const now = Date.now();
  journal.begin(owner, 0);
  journal.permissionActive(now + DAY, now);
  expect(journal.permission).toEqual({ validUntil: now + DAY, grant: undefined });

  journal.permissionExpired(now, owner, now, revoke("grant-a", 1));
  expect(journal.permission).toMatchObject({ revoked: true, grant: { cid: "grant-a", revision: 1 } });
  expect(new HistoryJournal(layout, options).permission?.revoked).toBe(true);
});

test("a revoke for a newer generation ends the grant an older generation holds, and a repeat changes nothing", () => {
  const now = Date.now();
  const held = updateHistoryPermission(undefined, now + DAY, extend("grant-a", 1), now);
  expect(held).toEqual({ validUntil: now + DAY, grant: extend("grant-a", 1) });

  const revoked = updateHistoryPermission(held, now, revoke("grant-b", 2), now);
  expect(revoked).toEqual({ validUntil: now, grant: revoke("grant-b", 2), revoked: true });
  expect(updateHistoryPermission(revoked, now, revoke("grant-b", 2), now)).toBe(revoked);
});

test("a revoke for the same or an older generation still leaves a different grant in place", () => {
  const now = Date.now();
  const held = updateHistoryPermission(undefined, now + DAY, extend("grant-b", 2), now);
  expect(updateHistoryPermission(held, now, revoke("grant-a", 2), now)).toBe(held);
  expect(updateHistoryPermission(held, now, revoke("grant-a", 1), now)).toBe(held);
});

test("a revoke that jumps far past the held generation is ignored, so later grants still apply", () => {
  const now = Date.now();
  const held = updateHistoryPermission(undefined, now + DAY, extend("grant-a", 3), now);
  expect(updateHistoryPermission(held, now, revoke("grant-z", 19), now)?.revoked).toBe(true);
  expect(updateHistoryPermission(held, now, revoke("grant-z", 20), now)).toBe(held);
  expect(updateHistoryPermission(held, now, revoke("grant-z", Number.MAX_SAFE_INTEGER), now)).toBe(held);

  const next = updateHistoryPermission(held, now + 2 * DAY, extend("grant-b", 4), now);
  expect(next).toEqual({ validUntil: now + 2 * DAY, grant: extend("grant-b", 4) });
});

test("an untagged journal bounds a revoke at revision 1024", () => {
  const { journal } = setup();
  const now = Date.now();
  journal.begin(owner, 0);
  journal.permissionActive(now + DAY, now);

  journal.permissionExpired(now, owner, now, revoke("grant-z", 1025));
  expect(journal.permission).toEqual({ validUntil: now + DAY, grant: undefined });
  journal.permissionExpired(now, owner, now, revoke("grant-a", 1024));
  expect(journal.permission).toMatchObject({ revoked: true, grant: { cid: "grant-a", revision: 1024 } });
});

test("a revoke alone does not start a Main journal or its retention clock", () => {
  const { layout, journal } = setup();
  const now = Date.now();
  journal.permissionExpired(now, owner, now, revoke("unknown", 1));
  expect(journal.notice()).toBeUndefined();
  expect(journal.everGranted).toBe(false);
  expect(existsSync(layout.dataDir)).toBe(false);
});

test("a later revoke blocks a delayed extend across restart without moving the deletion deadline", () => {
  const { layout, journal } = setup();
  const now = Date.now();
  journal.begin(owner, 0);
  journal.permissionActive(now + DAY, now, extend("grant-a", 1));
  journal.permissionExpired(now, owner, now, revoke("grant-a", 1));
  journal.acknowledgeNotice(journal.notice()!.id, now, now);
  const original = journal.notice();
  journal.permissionExpired(now + 1000, owner, now + 1000, revoke("grant-b", 2));

  const reopened = new HistoryJournal(layout, options);
  reopened.permissionActive(now + DAY, now + 2000, extend("grant-b", 2));
  expect(reopened.permission).toMatchObject({ grant: revoke("grant-b", 2), revoked: true });
  expect(reopened.notice()).toEqual(original);
  reopened.permissionActive(now + DAY, now + 2000, extend("grant-c", 3));
  expect(reopened.permission).toEqual({ grant: extend("grant-c", 3), validUntil: now + DAY });
  expect(reopened.notice()).toBeUndefined();
});

test("signed history updates bind the revoke to one owner and bot even when an extend was missed", async () => {
  const root = mkdtempSync(join(tmp, "signed-"));
  const secret = "s".repeat(64);
  const key = "ab".repeat(16);
  const bots = new BotManager({
    hasState: () => false, leftover: () => false, mountPoints: () => [],
    launch: async () => { throw new Error("unexpected launch"); },
  }, { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") },
  { idleMs: 60_000, turnTimeoutMs: 5000, maxTurnBytes: 512, history: options }, 1);
  const manifest = new OwnerManifests(join(root, "owners"));
  manifest.announce(owner, key, "active", 1);
  const app = createApp({ secret, accounts: "*", bots, manifest, acceptLegacyOwnerHeader: false });
  const push = (bot: string, revision: number) => {
    const path = `/v1/bots/${bot}/history/permission?kind=revoke&cid=grant-${revision}&revision=${revision}`;
    const body = JSON.stringify({ expiresAt: Date.now() });
    const authorization = signedCallHeader(secret, {
      direction: "to-service", environment: "private", owner, bot, method: "PUT", path, body,
    });
    return app(new Request("http://bots.test" + path, { method: "PUT", headers: { authorization }, body }));
  };
  try {
    const main = bots.forOwner(owner);
    const sibling = bots.forBot(owner, key);
    await main.historyPermission(owner, undefined, Date.now() + DAY);
    expect((await push(key, 1025)).status).toBe(204);
    expect(readHistoryRevocation(sibling.layout)).toBeUndefined();
    await sibling.historyPermission(owner, undefined, Date.now() + DAY, extend("grant-1", 1));
    expect((await push(key, 2)).status).toBe(204);
    expect(readHistoryRevocation(sibling.layout)?.grant).toEqual(revoke("grant-2", 2));
    expect(existsSync(sibling.layout.dataDir)).toBe(false);
    expect(main.historyNeedsGrantTag()).toBe(true);
    expect((await push("main", 0)).status).toBe(204);
    expect(new HistoryJournal(main.layout, options).permission?.grant).toEqual(revoke("grant-0", 0));
    expect(main.historyNeedsGrantTag()).toBe(false);
  } finally { await bots.stopAll(); }
});
