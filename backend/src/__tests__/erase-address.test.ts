import { describe, expect, test } from "bun:test";
import { createEraseRoots, createEraseSteps, ROOT_PREFIXES, type EraseStepPorts, type RootName } from "../services/erase-steps.js";
import { DELETED_MEETING_KEY_PREFIX, deletedMeetingKey } from "../routes/connector-webhooks.js";
import { EraseService, type EraseStep } from "../services/erase-address.js";
import {
  addressHash, EraseStore, ERASED_KEY_PREFIX, ERASE_PENDING_KEY_PREFIX, ERASE_RECEIPT_KEY_PREFIX, receiptExpiry, SETTLE_DELAY_MS, TOMBSTONE_RETENTION_MS,
} from "../services/erase-store.js";
import type { RemoveAllResult } from "../services/recordings-erase.js";
import { BACKEND_KV_ROOTS } from "../backend-kv-roots.js";
import { assertBackendManifestCoversKvRoots, TINYCHAT_BACKEND_MANIFEST } from "../startup.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";
const SOURCES = ["fireflies", "granola"];
const HOUR = 60 * 60_000;
const ROOTS = Object.keys(ROOT_PREFIXES) as RootName[];
const BOT_KEY = "a".repeat(32);

const keyFor = (prefix: string) => (prefix.endsWith("/") ? `${prefix}row` : prefix);

/** One row under every prefix every root lists for the address. */
function seed(kv: MemoryEraseKv, address: string, extra: string[] = []) {
  for (const root of ROOTS) for (const prefix of ROOT_PREFIXES[root](address, SOURCES)) kv.rows.set(keyFor(prefix), JSON.stringify({ for: address }));
  for (const key of extra) kv.rows.set(key, "{}");
}

const erasedRoots = new Set(["erased/", "erasure/"]);
const dataRows = (kv: MemoryEraseKv) => [...kv.rows.keys()].filter((key) => ![...erasedRoots].some((root) => key.startsWith(root)));

const clean: RemoveAllResult = { removed: 0, deleting: 0, listOnly: 0, notDeleted: 0, failed: 0, privateCloud: { deleted: null, failed: false } };

function build(overrides: Partial<EraseStepPorts> = {}, options: { sources?: readonly string[] } = {}) {
  const kv = new MemoryEraseKv();
  let now = 1_800_000_000_000;
  const store = new EraseStore(kv, { now: () => now });
  const calls: string[] = [];
  const ports: EraseStepPorts = {
    kv,
    sources: options.sources ?? SOURCES,
    deleteCredential: async (source) => { calls.push(`credential:${source}`); },
    removeGrants: [async () => { calls.push("grant"); }],
    // The seeded rows include a Google custody row, so the calendar service is present unless a test removes it.
    calendar: { revokeForErase: async () => "ok", disconnect: async () => {}, eraseTenant: async () => {} },
    // Webhooks and the bots service are on, as the seeded rows need them: a stored webhook config or bots handle with the service
    // off keeps the erase pending (see erase-subsystems-off.test.ts).
    tokens: { revoke: async () => {} },
    bots: {
      registry: { read: async () => ({ bots: [], deleted: [] }), beginDelete: async () => ({ ok: true as const }) } as never,
      deletions: { run: async () => "deleted" as const } as never,
      mainErase: { erase: async () => "gone" as const },
    },
    ...overrides,
  };
  const roots = createEraseRoots(ports.sources, ports.trustbotGrants ?? []);
  const service = new EraseService({ store, kv, steps: createEraseSteps(ports), roots, now: () => now });
  return { kv, store, service, calls, ports, roots, advance: (ms: number) => { now += ms; }, get now() { return now; } };
}

const receipts = (kv: MemoryEraseKv) => [...kv.rows.entries()].filter(([key]) => key.startsWith(ERASE_RECEIPT_KEY_PREFIX)).map(([key, value]) => ({ key, ...JSON.parse(value) }));

describe("eraseAddress removes every server-held item of one address", () => {
  test("every root is emptied for the address and no other address is touched", async () => {
    const f = build();
    seed(f.kv, A);
    seed(f.kv, B);
    const before = dataRows(f.kv).filter((key) => key.includes(B)).length;
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("complete");
    expect(dataRows(f.kv).filter((key) => key.includes(A))).toEqual([]);
    expect(dataRows(f.kv).filter((key) => key.includes(B)).length).toBe(before);
    // Calendar rows are keyed by a hash of the address, not the address.
    expect(f.kv.deleted.every((key) => key.includes(A) || key.startsWith("calendar-autojoin/"))).toBe(true);
  });

  test("the roots it empties are exactly the roots it reads back", async () => {
    const f = build();
    seed(f.kv, A);
    // A single leftover row in any one root fails the read-back closed, whichever root it is.
    for (const root of ROOTS) {
      const only = build();
      for (const prefix of ROOT_PREFIXES[root](A, SOURCES)) only.kv.rows.set(keyFor(prefix), "{}");
      expect(await only.service.readBack(A)).toEqual([root]);
    }
  });

  test("the read-back fails closed on a key a step cannot remove, and the erase stays pending", async () => {
    const f = build();
    seed(f.kv, A);
    f.kv.failDelete = (key) => key.startsWith("bots/registry/");
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.find((step) => step.step === "read-back")).toEqual({ step: "read-back", status: "failed", code: "bots" });
    expect(f.store.isPending(A)).toBe(true);
    expect(f.kv.rows.has(`${ERASE_PENDING_KEY_PREFIX}${A}`)).toBe(true);
  });

  test("a read-back that cannot list is not clean", async () => {
    const f = build();
    f.kv.failList = (prefix) => prefix.startsWith("exo") || prefix.includes("/exo/");
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.at(-1)).toEqual({ step: "read-back", status: "failed", code: "listing_unavailable" });
  });

  test("a step that throws does not stop the others, and the erase is retried until it passes", async () => {
    let revokes = 0;
    const f = build({ tokens: { revoke: async () => { if (revokes++ === 0) throw new Error("boom"); } } });
    seed(f.kv, A);
    const first = await f.service.eraseAddress(A);
    expect(first.status).toBe("pending");
    expect(first.steps.find((step) => step.step === "webhook-intake")).toEqual({ step: "webhook-intake", status: "failed", code: "error" });
    // The later steps still ran.
    expect(f.kv.keysWith(`bots/registry/${A}`)).toEqual([]);
    f.advance(24 * HOUR);
    await f.service.tick();
    expect((await f.store.readPending(A))?.settleAt).not.toBeNull();
    expect((await f.store.readPending(A))?.attempts).toBe(2);
  });

  test("log lines carry a keyed hash of the address: not the address, not its plain sha256, and nothing without a salt", async () => {
    const lines: string[] = [];
    const warn = console.warn;
    const saved = process.env.LOG_HASH_SALT;
    console.warn = (line: string) => { lines.push(String(line)); };
    try {
      const run = async (salt: string | undefined) => {
        if (salt === undefined) delete process.env.LOG_HASH_SALT; else process.env.LOG_HASH_SALT = salt;
        lines.length = 0;
        const f = build({ tokens: { revoke: async () => { throw new Error("boom"); } } });
        seed(f.kv, A);
        await f.service.eraseAddress(A);
        return lines.filter((line) => line.includes("step_failed"));
      };
      const salted = await run("synthetic-log-salt");
      expect(salted.length).toBeGreaterThan(0);
      const aid = /aid=(\S+)/.exec(salted[0]!)?.[1];
      expect(aid).toMatch(/^[0-9a-f]{16}$/);
      expect(aid).not.toBe(addressHash(A).slice(0, 16));
      expect(salted.join("\n")).not.toContain(addressHash(A).slice(0, 12));
      expect(salted.join("\n")).not.toContain(A);
      expect((await run(undefined))[0]).toContain("aid=unavailable");
    } finally {
      console.warn = warn;
      if (saved === undefined) delete process.env.LOG_HASH_SALT; else process.env.LOG_HASH_SALT = saved;
    }
  });

  test("a second run over an erased address changes no data", async () => {
    const f = build();
    seed(f.kv, A);
    await f.service.eraseAddress(A);
    f.advance(2 * HOUR);
    await f.service.eraseAddress(A);
    const after = dataRows(f.kv);
    expect(after.filter((key) => key.includes(A))).toEqual([]);
    f.advance(2 * HOUR);
    const again = await f.service.eraseAddress(A);
    expect(again.status).toBe("complete");
    expect(dataRows(f.kv)).toEqual(after);
  });

  test("calls for one address in flight share one run", async () => {
    let revokes = 0;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const f = build({ tokens: { revoke: async () => { revokes++; started.resolve(); await gate.promise; } } });
    const first = f.service.eraseAddress(A);
    const second = f.service.eraseAddress(A.toUpperCase().replace("0X", "0x"));
    await started.promise;
    gate.resolve();
    await Promise.all([first, second]);
    expect(revokes).toBe(1);
  });

  test("only a well-formed address is accepted", async () => {
    const f = build();
    for (const bad of ["", "0x12", "not-an-address", `${A}00`, "../erased/x"]) await expect(f.service.eraseAddress(bad)).rejects.toThrow("erase_invalid_address");
    expect(f.kv.rows.size).toBe(0);
  });
});

describe("durable pending state and the second read-back", () => {
  test("the pending row and the tombstone are written ahead of any deletion", async () => {
    const f = build({
      tokens: { revoke: async () => {
        expect(f.kv.rows.has(`${ERASE_PENDING_KEY_PREFIX}${A}`)).toBe(true);
        expect(f.kv.rows.has(`${ERASED_KEY_PREFIX}${A}`)).toBe(true);
      } },
    });
    await f.service.eraseAddress(A);
  });

  test("a clean pass answers complete, but the receipt completes and the pending row goes only after the settle delay", async () => {
    const f = build();
    seed(f.kv, A);
    expect((await f.service.eraseAddress(A)).status).toBe("complete");
    const pending = await f.store.readPending(A);
    expect(pending?.settleAt).toBe(f.now + SETTLE_DELAY_MS);
    expect(receipts(f.kv)[0]?.completedAt).toBeNull();
    // Before the delay: another call reads back clean but does not finish.
    f.advance(SETTLE_DELAY_MS - 1);
    await f.service.eraseAddress(A);
    expect(f.store.isPending(A)).toBe(true);
    expect(receipts(f.kv)[0]?.completedAt).toBeNull();
    f.advance(1);
    expect((await f.service.eraseAddress(A)).status).toBe("complete");
    expect(f.store.isPending(A)).toBe(false);
    expect(f.kv.rows.has(`${ERASE_PENDING_KEY_PREFIX}${A}`)).toBe(false);
    expect(receipts(f.kv)).toHaveLength(1);
    expect(receipts(f.kv)[0]?.completedAt).toBe(f.now);
  });

  test("a write found at the second read-back is erased a second time and another wait follows", async () => {
    const f = build();
    seed(f.kv, A);
    await f.service.eraseAddress(A);
    // A late write from an operation that began before the erase.
    f.kv.rows.set(`webhooks/pending/fireflies/${A}/late`, "{}");
    f.advance(SETTLE_DELAY_MS);
    const second = await f.service.eraseAddress(A);
    expect(second.status).toBe("complete");
    expect(f.kv.keysWith(`webhooks/pending/fireflies/${A}`)).toEqual([]);
    // Not finished: a new wait started.
    const pending = await f.store.readPending(A);
    expect(pending).not.toBeNull();
    expect(pending?.settleAt).toBe(f.now + SETTLE_DELAY_MS);
    expect(pending?.attempts).toBe(2);
    expect(receipts(f.kv)[0]?.completedAt).toBeNull();
    f.advance(SETTLE_DELAY_MS);
    await f.service.eraseAddress(A);
    expect(f.store.isPending(A)).toBe(false);
    expect(receipts(f.kv)[0]?.completedAt).not.toBeNull();
  });

  test("the retrier finishes an erase that a restart interrupted, from the stored row alone", async () => {
    const f = build({ tokens: { revoke: async () => { throw new Error("down"); } } });
    seed(f.kv, A);
    expect((await f.service.eraseAddress(A)).status).toBe("pending");
    // A new process: new store and service over the same rows, with the step working now.
    const store = new EraseStore(f.kv, { now: () => f.now });
    const next = new EraseService({
      store, kv: f.kv, steps: createEraseSteps({ ...f.ports, tokens: { revoke: async () => {} } }), roots: f.roots, now: () => f.now,
    });
    await next.init();
    expect(store.isPending(A)).toBe(true);
    expect(store.deletedAt(A)).not.toBeNull();
    f.advance(24 * HOUR);
    await next.tick();
    expect((await store.readPending(A))?.settleAt).not.toBeNull();
    f.advance(SETTLE_DELAY_MS);
    await next.tick();
    expect(store.isPending(A)).toBe(false);
    expect(dataRows(f.kv).filter((key) => key.includes(A))).toEqual([]);
  });

  test("the retrier leaves a row that is not due", async () => {
    let runs = 0;
    const f = build({ tokens: { revoke: async () => { runs++; throw new Error("down"); } } });
    await f.service.eraseAddress(A);
    await f.service.tick();
    expect(runs).toBe(1);
  });

  test("a missing tombstone is written again from the pending row, with the original start", async () => {
    const f = build({ tokens: { revoke: async () => { throw new Error("down"); } } });
    await f.service.eraseAddress(A);
    const startedAt = (await f.store.readPending(A))!.startedAt;
    f.kv.rows.delete(`${ERASED_KEY_PREFIX}${A}`);
    const fresh = new EraseStore(f.kv, { now: () => f.now });
    await fresh.listPending();
    const service = new EraseService({ store: fresh, kv: f.kv, steps: [], roots: [], now: () => f.now });
    f.advance(HOUR);
    await service.eraseAddress(A);
    expect(fresh.deletedAt(A)).toBe(startedAt);
  });
});

describe("receipts", () => {
  test("hold the hash, the event id, step results and timestamps, and no content or raw address", async () => {
    const f = build();
    seed(f.kv, A);
    await f.service.eraseAddress(A, { eventId: "evt_123" });
    f.advance(SETTLE_DELAY_MS);
    await f.service.eraseAddress(A);
    const [receipt] = receipts(f.kv);
    expect(receipt.key.startsWith(`${ERASE_RECEIPT_KEY_PREFIX}${addressHash(A)}/`)).toBe(true);
    const { key: _key, ...body } = receipt;
    expect(Object.keys(body).sort()).toEqual(["addressHash", "attempts", "completedAt", "eventId", "startedAt", "steps", "v"]);
    expect(body.addressHash).toBe(addressHash(A));
    expect(body.eventId).toBe("evt_123");
    expect(typeof body.startedAt).toBe("number");
    expect(typeof body.completedAt).toBe("number");
    expect(body.steps.map((step: { step: string }) => step.step)).toEqual([
      "google-token", "webhook-intake", "webhook-queues", "grants-and-exo", "credentials", "calendar-autojoin", "bots", "trustbot", "recordings", "transcriber-rows", "read-back",
    ]);
    const stored = [...f.kv.rows.entries()].filter(([key]) => key.startsWith(ERASE_RECEIPT_KEY_PREFIX)).map(([key, value]) => key + value).join("\n");
    expect(stored.includes(A)).toBe(false);
  });

  test("an in-app erase has a null event id", async () => {
    const f = build();
    await f.service.eraseAddress(A);
    expect(receipts(f.kv)[0]?.eventId).toBeNull();
  });

  test("are removed twelve calendar months after the erase, and not earlier", async () => {
    const f = build();
    await f.service.eraseAddress(A);
    const started = (await f.store.readPending(A))!.startedAt;
    const expiry = receiptExpiry(started);
    expect(new Date(expiry).getUTCFullYear()).toBe(new Date(started).getUTCFullYear() + 1);
    expect(new Date(expiry).getUTCMonth()).toBe(new Date(started).getUTCMonth());
    f.advance(expiry - started - 1 - f.now + started);
    // `now` is one millisecond short of the expiry: kept.
    expect(f.now).toBe(expiry - 1);
    expect(await f.store.pruneReceipts()).toBe(0);
    f.advance(1);
    expect(await f.store.pruneReceipts()).toBe(1);
    expect(receipts(f.kv)).toEqual([]);
  });

  test("the retrier prunes receipts and expired tombstones, on its hourly pass", async () => {
    const f = build();
    await f.service.eraseAddress(A);
    f.advance(SETTLE_DELAY_MS);
    await f.service.eraseAddress(A);
    expect(f.kv.rows.has(`${ERASED_KEY_PREFIX}${A}`)).toBe(true);
    f.advance(TOMBSTONE_RETENTION_MS);
    await f.service.tick();
    expect(f.kv.rows.has(`${ERASED_KEY_PREFIX}${A}`)).toBe(false);
    expect(f.store.deletedAt(A)).toBeNull();
    f.advance(400 * 24 * HOUR);
    await f.service.tick();
    expect(receipts(f.kv)).toEqual([]);
  });
});

describe("what each step covers", () => {
  test("the Google token is revoked first, then the credential rows go", async () => {
    const order: string[] = [];
    const f = build({
      calendar: {
        revokeForErase: async () => { order.push("revoke"); return "ok"; },
        disconnect: async () => { order.push("disconnect"); },
        eraseTenant: async () => { order.push("eraseTenant"); },
      },
      deleteCredential: async (source) => { order.push(`credential:${source}`); },
      tokens: { revoke: async () => { order.push("webhook-token"); } },
    });
    await f.service.eraseAddress(A);
    expect(order[0]).toBe("revoke");
    expect(order.indexOf("revoke")).toBeLessThan(order.indexOf("webhook-token"));
    expect(order.indexOf("revoke")).toBeLessThan(order.findIndex((entry) => entry.startsWith("credential:")));
    expect(order).toContain("credential:google-calendar");
    expect(order).toContain("credential:fireflies");
    expect(order.indexOf("eraseTenant")).toBeGreaterThan(order.indexOf("disconnect"));
  });

  test("an unconfirmed Google revoke keeps the credential and its row, and the others are erased", async () => {
    const credentials: string[] = [];
    let outcome: "ok" | "failed" = "failed";
    const f = build({
      calendar: { revokeForErase: async () => outcome, disconnect: async () => {}, eraseTenant: async () => {} },
      deleteCredential: async (source) => { credentials.push(source); },
    });
    seed(f.kv, A);
    const first = await f.service.eraseAddress(A);
    expect(first.status).toBe("pending");
    expect(first.steps[0]).toEqual({ step: "google-token", status: "failed", code: "google_revoke_unconfirmed" });
    expect(credentials).not.toContain("google-calendar");
    expect(f.kv.keysWith(`credentials/google-calendar/${A}`)).toHaveLength(1);
    expect(f.kv.keysWith(`credentials/fireflies/${A}`)).toEqual([]);
    expect(f.kv.keysWith("calendar-autojoin")).toEqual([]);
    outcome = "ok";
    f.advance(24 * HOUR);
    await f.service.tick();
    expect(credentials).toContain("google-calendar");
    expect(f.kv.keysWith(`credentials/google-calendar/${A}`)).toEqual([]);
  });

  test("an erase with the optional features absent still completes", async () => {
    const f = build({ calendar: undefined });
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("complete");
    expect(outcome.steps.find((step) => step.step === "google-token")).toEqual({ step: "google-token", status: "skipped", code: "calendar_off" });
    expect(outcome.steps.find((step) => step.step === "recordings")).toEqual({ step: "recordings", status: "skipped", code: "transcriber_off" });
  });

  test("without the calendar service a stored Google token fails the step and its row stays, so the token is never lost unrevoked", async () => {
    const f = build({ calendar: undefined });
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.find((step) => step.step === "google-token")).toEqual({ step: "google-token", status: "failed", code: "google_revoke_unavailable" });
    expect(f.kv.keysWith(`credentials/google-calendar/${A}`)).toHaveLength(1);
    // The other connectors' credentials still go.
    expect(f.kv.keysWith(`credentials/fireflies/${A}`)).toEqual([]);
  });

  test("the retry revokes the kept Google token once the calendar service is present, then the row goes", async () => {
    const calls: string[] = [];
    const f = build({ calendar: undefined });
    seed(f.kv, A);
    await f.service.eraseAddress(A);
    const ports = { revokeForErase: async () => { calls.push("revoke"); return "ok" as const; }, disconnect: async () => {}, eraseTenant: async () => {} };
    const steps = createEraseSteps({ ...f.ports, calendar: ports });
    const retry = new EraseService({ store: f.store, kv: f.kv, steps, roots: f.roots, now: () => f.now });
    f.advance(24 * HOUR);
    await retry.tick();
    expect(calls).toEqual(["revoke"]);
    expect(f.kv.keysWith(`credentials/google-calendar/${A}`)).toEqual([]);
  });

  test("without the recordings service an address with recordings in the index fails the step and keeps the index row", async () => {
    const f = build({
      removeRecordings: undefined,
      transcriberIndex: { forget: async () => { f.kv.rows.delete(`transcriber/index/${A}`); }, entries: async () => ({ ids: ["m1"] }) },
    });
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.find((step) => step.step === "recordings")).toEqual({ step: "recordings", status: "failed", code: "transcriber_unavailable" });
    expect(outcome.steps.find((step) => step.step === "transcriber-rows")).toEqual({ step: "transcriber-rows", status: "skipped", code: "recordings_unconfirmed" });
    expect(f.kv.keysWith(`transcriber/index/${A}`).length).toBeGreaterThan(0);
  });

  test("the delivery worker forgets the address ahead of the grant removal, after it and ahead of the delivery row", async () => {
    const order: string[] = [];
    const f = build({
      deliveryWorker: { forget: async () => { order.push("forget"); } },
      removeGrants: [async () => { order.push("grant"); }],
      deliveryStore: { remove: async () => { order.push("row"); } },
    });
    await f.service.eraseAddress(A);
    expect(order).toEqual(["forget", "grant", "forget", "forget", "row"]);
  });

  test("the caches of the delivery state, the index and the credential custody are cleared", async () => {
    const forgotten: string[] = [];
    const f = build({
      deliveryStore: { remove: async (address) => { forgotten.push(`delivery:${address}`); } },
      transcriberIndex: { forget: async (address) => { forgotten.push(`index:${address}`); }, entries: async () => ({ ids: [] }) },
      removeRecordings: async () => clean,
    });
    await f.service.eraseAddress(A);
    expect(forgotten).toEqual([`index:${A}`, `delivery:${A}`]);
    expect(f.calls).toContain("credential:google-calendar");
  });

  test("webhook intake is stopped and its queues and ledgers cleared for every source", async () => {
    const cleared: string[] = [];
    const aborted: string[] = [];
    const f = build({
      tokens: { revoke: async (address) => { cleared.push(`token:${address}`); } },
      abortDrain: (address) => { aborted.push(address); },
      queue: { clear: async (source) => { cleared.push(`queue:${source}`); } },
      control: {
        clearLedger: async (source) => { cleared.push(`ledger:${source}`); },
        clearQuarantinedLedger: async (source) => { cleared.push(`quarantined:${source}`); },
      },
    });
    await f.service.eraseAddress(A);
    expect(aborted).toEqual([A]);
    expect(cleared).toEqual([
      `token:${A}`, "queue:fireflies", "ledger:fireflies", "quarantined:fireflies", "queue:granola", "ledger:granola", "quarantined:granola",
    ]);
  });

  test("the stored delegations, the Exo rows and the TrustBot standing approvals are removed", async () => {
    const f = build();
    seed(f.kv, A);
    await f.service.eraseAddress(A);
    expect(f.calls.filter((call) => call === "grant")).toHaveLength(1);
    expect(f.kv.keysWith(`delegations/`).filter((key) => key.includes(A))).toEqual([]);
    expect(f.kv.keysWith("xyz.tinycloud.tinychat/exo/v1/").filter((key) => key.includes(A))).toEqual([]);
    expect(f.kv.keysWith("trustbot/standing-read-approvals/")).toEqual([]);
  });

  test("the TrustBot read-audit rows are left to their own purge", async () => {
    const f = build();
    const audit = `trustbot/read-audit/did:pkh:eip155:1:${A}/2026-01-01/2026-01-01T00:00:00.000Z/abc`;
    seed(f.kv, A, [audit]);
    await f.service.eraseAddress(A);
    expect(f.kv.rows.has(audit)).toBe(true);
  });

  test("the TrustBot read grants are removed through their own stores and read back by their own key", async () => {
    const records = new Set([`trustbot/read-grants/v1/reader/${A}`, `trustbot/telegram-read-grants/v1/reader/${A}`]);
    const stores = [...records].map((key) => ({ recordKey: () => key, erase: async () => { records.delete(key); } }));
    const f = build({ trustbotGrants: stores });
    for (const key of records) f.kv.rows.set(key, "sealed");
    // The erase does not delete by a guessed key: a store that does not remove its record leaves the read-back failing.
    const lazy = build({ trustbotGrants: stores.map((store) => ({ ...store, erase: async () => {} })) });
    for (const key of records) lazy.kv.rows.set(key, "sealed");
    const stuck = await lazy.service.eraseAddress(A);
    expect(stuck.status).toBe("pending");
    expect(stuck.steps.at(-1)).toEqual({ step: "read-back", status: "failed", code: "trustbot-grants" });
    expect(lazy.kv.listed.some((prefix) => prefix.startsWith("trustbot/read-grants"))).toBe(false);
    // And the manifest gets no list on them: the erase never lists these prefixes.
    const real = build({ trustbotGrants: stores.map((store) => ({ ...store, erase: async () => { f.kv.rows.delete(store.recordKey()); } })) });
    expect(await real.service.readBack(A)).toEqual([]);
  });

  test("the deleted-meeting markers of every source are listed under the prefix the marker store writes", async () => {
    expect(DELETED_MEETING_KEY_PREFIX).toBe("webhooks/deleted");
    expect(ROOT_PREFIXES["deleted-markers"](A, SOURCES)).toEqual(SOURCES.map((source) => `${DELETED_MEETING_KEY_PREFIX}/${source}/${A}/`));
    const f = build();
    for (const source of SOURCES) {
      f.kv.rows.set(deletedMeetingKey(source, A, "01HZX0MEETING0000000001"), "{}");
      f.kv.rows.set(deletedMeetingKey(source, B, "01HZX0MEETING0000000001"), "{}");
    }
    await f.service.eraseAddress(A);
    expect(f.kv.keysWith(`${DELETED_MEETING_KEY_PREFIX}/`).sort()).toEqual(SOURCES.map((source) => deletedMeetingKey(source, B, "01HZX0MEETING0000000001")).sort());
  });

  test("a deleted-meeting marker written under its real key is gone after the erase, and another account's stays", async () => {
    const f = build();
    for (const meetingId of ["01HZX0MEETING0000000001", "meeting-with-dashes-2"]) f.kv.rows.set(deletedMeetingKey("fireflies", A, meetingId), JSON.stringify({ deletedAt: 1 }));
    f.kv.rows.set(deletedMeetingKey("fireflies", B, "01HZX0MEETING0000000001"), JSON.stringify({ deletedAt: 1 }));
    expect(deletedMeetingKey("fireflies", A, "meeting-with-dashes-2")).toMatch(/^webhooks\/deleted\/fireflies\/0x[0-9a-f]{40}\/[0-9a-f]{64}$/);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("complete");
    expect(f.kv.keysWith(`${DELETED_MEETING_KEY_PREFIX}/fireflies/${A}/`)).toEqual([]);
    expect(f.kv.keysWith(`${DELETED_MEETING_KEY_PREFIX}/`)).toEqual([deletedMeetingKey("fireflies", B, "01HZX0MEETING0000000001")]);
  });

  test("every prefix it lists and every key it deletes is granted that verb by the backend manifest", async () => {
    const f = build({
      calendar: { revokeForErase: async () => "ok", disconnect: async () => {}, eraseTenant: async () => {} },
    });
    seed(f.kv, A);
    await f.service.eraseAddress(A);
    const granted = (key: string, action: string) =>
      (TINYCHAT_BACKEND_MANIFEST.permissions ?? []).some((entry) => key.startsWith(entry.path) && entry.actions.includes(action));
    expect(f.kv.listed.length).toBeGreaterThan(0);
    for (const prefix of f.kv.listed) expect([prefix, granted(prefix, "list")]).toEqual([prefix, true]);
    for (const key of f.kv.deleted) expect([key, granted(key, "del")]).toEqual([key, true]);
  });

  test("the verbs the erase needs are on the manifest, and the TrustBot read-grant roots get no list", () => {
    const entry = (path: string) => (TINYCHAT_BACKEND_MANIFEST.permissions ?? []).find((candidate) => candidate.path === path);
    for (const path of ["transcriber/", "bots/registry/", "trustbot/standing-read-approvals/", "erased/", "erasure/pending/", "erasure/receipts/"]) {
      expect([path, entry(path)?.actions]).toEqual([path, ["get", "put", "del", "list"]]);
    }
    expect(entry("trustbot/read-grants/")?.actions).toEqual(["get", "put", "del"]);
    expect(entry("trustbot/telegram-read-grants/")?.actions).toEqual(["get", "put", "del"]);
    expect(() => assertBackendManifestCoversKvRoots(TINYCHAT_BACKEND_MANIFEST)).not.toThrow();
  });
});

describe("bots", () => {
  function botsFixture(outcomes: Array<"deleted" | "waiting" | "failed" | "busy">) {
    const bots = new Map<string, { key: string }>([["main", { key: "main" }], [BOT_KEY, { key: BOT_KEY }]]);
    const deleted: Array<{ key: string }> = [];
    const runs: string[] = [];
    const registry = {
      async read() { return { bots: [...bots.values()], deleted }; },
      async beginDelete(_address: string, key: string) {
        if (!bots.has(key)) return { ok: false as const, error: "not_found" as const };
        bots.delete(key);
        deleted.push({ key });
        return { ok: true as const };
      },
    };
    const deletions = {
      async run(_address: string, key: string) {
        const outcome = outcomes.shift() ?? "deleted";
        runs.push(`${key}:${outcome}`);
        if (outcome === "deleted") deleted.splice(deleted.findIndex((entry) => entry.key === key), 1);
        return outcome;
      },
    };
    return { registry, deletions, runs, bots, deleted };
  }

  const gone = { erase: async () => "gone" as const };
  const withMain = (b: ReturnType<typeof botsFixture>, mainErase?: { erase(address: string): Promise<"gone" | "pending" | "failed"> }) =>
    ({ bots: { registry: b.registry as never, deletions: b.deletions as never, ...(mainErase ? { mainErase } : {}) } });

  test("the existing deletion flow runs for each bot ahead of the registry rows", async () => {
    const b = botsFixture([]);
    const f = build(withMain(b, gone));
    seed(f.kv, A);
    let registryRowsAtRun: boolean | null = null;
    const run = b.deletions.run;
    b.deletions.run = async (address, key) => { registryRowsAtRun = f.kv.keysWith(`bots/registry/${A}`).length > 0; return run(address, key); };
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("complete");
    expect(b.runs).toEqual([`${BOT_KEY}:deleted`]);
    expect(registryRowsAtRun).toBe(true);
    expect(f.kv.keysWith(`bots/registry/${A}`)).toEqual([]);
    expect(f.kv.keysWith(`bot-history/grants/${A}`)).toEqual([]);
  });

  test("Main's data goes through the service's owner-wide erase, and the registry rows go only once it is confirmed", async () => {
    const b = botsFixture([]);
    const seen: string[] = [];
    let rowsAtErase: number | null = null;
    const f = build(withMain(b, { erase: async (address) => { seen.push(address); rowsAtErase = f.kv.keysWith(`bots/registry/${A}`).length + f.kv.keysWith(`bot-history/grants/${A}`).length; return "gone"; } }));
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("complete");
    expect(seen).toEqual([A]);
    expect(rowsAtErase).toBeGreaterThan(0);
    expect(b.runs.map((run) => run.split(":")[0])).not.toContain("main");
    expect(outcome.steps.find((step) => step.step === "bots")).toEqual({ step: "bots", status: "ok" });
    expect(f.kv.keysWith(`bots/registry/${A}`)).toEqual([]);
    expect(f.kv.keysWith(`bot-history/grants/${A}`)).toEqual([]);
  });

  test.each([
    ["accepted but not yet confirmed", "pending", "main_bot_erase_pending"],
    ["refused or unreachable", "failed", "main_bot_erase_failed"],
  ] as const)("a Main erase that is %s fails the step and keeps the registry and history-grant rows, the only handle to the data", async (_label, answer, code) => {
    const b = botsFixture([]);
    let answers: "gone" | "pending" | "failed" = answer;
    const f = build(withMain(b, { erase: async () => answers }));
    seed(f.kv, A);
    const first = await f.service.eraseAddress(A);
    expect(first.status).toBe("pending");
    expect(first.steps.find((step) => step.step === "bots")).toEqual({ step: "bots", status: "failed", code });
    expect(f.kv.keysWith(`bots/registry/${A}`).length).toBeGreaterThan(0);
    expect(f.kv.keysWith(`bot-history/grants/${A}`).length).toBeGreaterThan(0);
    answers = "gone";
    f.advance(24 * HOUR);
    await f.service.tick();
    expect(f.kv.keysWith(`bots/registry/${A}`)).toEqual([]);
    expect((await f.store.readPending(A))?.settleAt).not.toBeNull();
  });

  test("a Main erase that throws, as an unreachable service does, fails the step the same way", async () => {
    const b = botsFixture([]);
    const f = build(withMain(b, { erase: async () => { throw new Error("unreachable"); } }));
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.steps.find((step) => step.step === "bots")?.status).toBe("failed");
    expect(f.kv.keysWith(`bots/registry/${A}`).length).toBeGreaterThan(0);
  });

  test("with no Main erase available the step fails closed and the registry rows stay", async () => {
    const b = botsFixture([]);
    const f = build(withMain(b));
    seed(f.kv, A);
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.find((step) => step.step === "bots")).toEqual({ step: "bots", status: "failed", code: "main_bot_erase_unavailable" });
    expect(f.kv.keysWith(`bots/registry/${A}`).length).toBeGreaterThan(0);
  });

  test("a bot that cannot be reached fails the step, keeps the registry rows and is retried; Main's erase is tried on the same pass", async () => {
    const b = botsFixture(["failed"]);
    let mainCalls = 0;
    const f = build(withMain(b, { erase: async () => { mainCalls++; return "gone"; } }));
    seed(f.kv, A);
    const first = await f.service.eraseAddress(A);
    expect(first.status).toBe("pending");
    expect(first.steps.find((step) => step.step === "bots")).toEqual({ step: "bots", status: "failed", code: "bot_deletion_pending" });
    expect(mainCalls).toBe(1);
    expect(f.kv.keysWith(`bots/registry/${A}`)).toHaveLength(1);
    f.advance(24 * HOUR);
    await f.service.tick();
    expect(b.runs).toEqual([`${BOT_KEY}:failed`, `${BOT_KEY}:deleted`]);
    expect(f.kv.keysWith(`bots/registry/${A}`)).toEqual([]);
    expect((await f.store.readPending(A))?.settleAt).not.toBeNull();
  });

  test("a bot waiting on the service counts as not done", async () => {
    const b = botsFixture(["waiting"]);
    const f = build(withMain(b, gone));
    const outcome = await f.service.eraseAddress(A);
    expect(outcome.steps.find((step) => step.step === "bots")?.status).toBe("failed");
  });
});

describe("recordings", () => {
  test("an unconfirmed purge keeps the index row for the retry and fails the step", async () => {
    let result: RemoveAllResult = { ...clean, deleting: 1 };
    const forgotten: string[] = [];
    const f = build({
      removeRecordings: async () => result,
      transcriberIndex: { forget: async (address) => { forgotten.push(address); }, entries: async () => ({ ids: [] }) },
    });
    seed(f.kv, A);
    const first = await f.service.eraseAddress(A);
    expect(first.status).toBe("pending");
    expect(first.steps.find((step) => step.step === "recordings")).toEqual({ step: "recordings", status: "failed", code: "recordings_unconfirmed" });
    expect(first.steps.find((step) => step.step === "transcriber-rows")).toEqual({ step: "transcriber-rows", status: "skipped", code: "recordings_unconfirmed" });
    expect(forgotten).toEqual([]);
    expect(f.kv.keysWith(`transcriber/index/${A}`)).toHaveLength(1);
    result = clean;
    f.advance(24 * HOUR);
    await f.service.tick();
    expect(forgotten).toEqual([A]);
    expect(f.kv.keysWith(`transcriber/index/${A}`)).toEqual([]);
  });

  test("a private cloud failure is surfaced and retried", async () => {
    let failed = true;
    const f = build({ removeRecordings: async () => ({ ...clean, privateCloud: { deleted: null, failed } }) });
    const first = await f.service.eraseAddress(A);
    expect(first.steps.find((step) => step.step === "recordings")).toEqual({ step: "recordings", status: "failed", code: "private_cloud_failed" });
    failed = false;
    f.advance(24 * HOUR);
    await f.service.tick();
    expect((await f.store.readPending(A))?.settleAt).not.toBeNull();
  });
});

test("every key root of the erase's own rows is registered for the manifest check", () => {
  for (const root of [ERASED_KEY_PREFIX, ERASE_PENDING_KEY_PREFIX, ERASE_RECEIPT_KEY_PREFIX]) expect(BACKEND_KV_ROOTS).toContain(root);
});

test("a step list can be driven without the real steps", async () => {
  const f = build();
  const steps: EraseStep[] = [{ name: "one", run: async () => ({ status: "skipped", code: "x" }) }];
  const service = new EraseService({ store: f.store, kv: f.kv, steps, roots: [], now: () => f.now });
  expect((await service.eraseAddress(A)).steps).toEqual([{ step: "one", status: "skipped", code: "x" }, { step: "read-back", status: "ok" }]);
});
