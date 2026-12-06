import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BOT_HISTORY_GRANT_KEY_PREFIX } from "../bot-history.js";
import { BOTS_REGISTRY_KEY_PREFIX } from "../bots-registry.js";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { MemoryCalendarAutojoinStore, capturesHoldClaimOf, type CaptureClaim } from "../services/calendar-autojoin-store.js";
import { createAccountEraseService, type AccountEraseDeps } from "../services/erase-wiring.js";
import { EraseStore } from "../services/erase-store.js";
import { MemoryTranscriberIndexStore } from "../services/transcriber-index.js";
import { WEBHOOK_CONFIG_KEY_PREFIX } from "../services/webhook-tokens.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

// TC-4416: a subsystem that is off in this process must not let the erase report "complete" while its data stays.
const A = "0x7d033300000000000000000000000000000073f2";
const B = "0x00000000000000000000000000000000000000b2";
const CAPTURE_A = "calendar-autojoin/v1/captures/aaa";
const CAPTURE_SHARED = "calendar-autojoin/v1/captures/bbb";

const claim = (tenant: string, occurrenceId: string): CaptureClaim => ({ tenant, occurrenceId, start: Date.now(), end: Date.now() + 3_600_000, updatedAt: Date.now() });

function wire(overrides: Partial<AccountEraseDeps> | ((kv: MemoryEraseKv) => Partial<AccountEraseDeps>) = {}) {
  const kv = new MemoryEraseKv();
  const store = new EraseStore(kv);
  const node = { kv: { get: async () => ({ ok: true, data: null }), put: async () => ({ ok: true }), delete: async () => ({ ok: true }), list: async () => ({ ok: true, data: { keys: [] } }) } } as unknown as TinyCloudNode;
  const service = createAccountEraseService({
    node, lane: new BackendStorageLane(), state: { kv, store }, transcriberIndex: new MemoryTranscriberIndexStore(), abortDrain: () => {}, removeGrants: [], ...(typeof overrides === "function" ? overrides(kv) : overrides),
  });
  return { kv, service };
}

const stepOf = (outcome: { steps: Array<{ step: string }> }, name: string) => outcome.steps.find((step) => step.step === name);

describe("webhooks off", () => {
  test("a stored webhook config is kept and the erase stays pending: its token cannot be revoked here", async () => {
    const { kv, service } = wire();
    await kv.put(`${WEBHOOK_CONFIG_KEY_PREFIX}${A}`, { token: "t" });
    const outcome = await service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(stepOf(outcome, "webhook-intake")).toMatchObject({ status: "failed", code: "webhook_tokens_unavailable" });
    expect(await kv.get(`${WEBHOOK_CONFIG_KEY_PREFIX}${A}`)).not.toBeNull();
  });

  test("with the token service the token is revoked and the config goes", async () => {
    const revoked: string[] = [];
    const { kv, service } = wire({ tokens: { revoke: async (address) => { revoked.push(address); } } });
    await kv.put(`${WEBHOOK_CONFIG_KEY_PREFIX}${A}`, { token: "t" });
    const outcome = await service.eraseAddress(A);
    expect(revoked).toEqual([A]);
    expect(stepOf(outcome, "webhook-intake")).toMatchObject({ status: "ok" });
    expect(await kv.get(`${WEBHOOK_CONFIG_KEY_PREFIX}${A}`)).toBeNull();
  });

  test("an address that never had a webhook config is erased without the token service", async () => {
    const outcome = await wire().service.eraseAddress(A);
    expect(stepOf(outcome, "webhook-intake")).toMatchObject({ status: "ok" });
  });
});

describe("the bots service not configured", () => {
  test("registry and history-grant rows are kept and the erase stays pending: they are the only handle to data held there", async () => {
    for (const key of [`${BOTS_REGISTRY_KEY_PREFIX}${A}`, `${BOT_HISTORY_GRANT_KEY_PREFIX}${A}`]) {
      const { kv, service } = wire();
      await kv.put(key, { v: 1 });
      const outcome = await service.eraseAddress(A);
      expect(outcome.status).toBe("pending");
      expect(stepOf(outcome, "bots")).toMatchObject({ status: "failed", code: "bots_service_unavailable" });
      expect(await kv.get(key)).not.toBeNull();
    }
  });

  test("with no such rows there is nothing to confirm and the step is skipped", async () => {
    const outcome = await wire().service.eraseAddress(A);
    expect(stepOf(outcome, "bots")).toMatchObject({ status: "skipped", code: "bots_off" });
  });
});

describe("TrustBot reads off", () => {
  const recordKey = (address: string) => `trustbot/read-grants/v1/reader/${address}`;

  test("grants stored while they were on are erased and read back through the stores started for the erase", async () => {
    const { kv, service } = wire((wired) => ({
      loadTrustbotGrants: async () => [{ recordKey, erase: async (address: string) => { await wired.delete(recordKey(address)); } }],
    }));
    await kv.put(recordKey(A), "sealed");
    expect(await service.readBack(A)).toEqual(["trustbot-grants"]);
    const outcome = await service.eraseAddress(A);
    expect(stepOf(outcome, "trustbot")).toMatchObject({ status: "ok" });
    expect(await kv.get(recordKey(A))).toBeNull();
    expect(await service.readBack(A)).toEqual([]);
  });

  test("the read-back sees a grant record left in place and the erase is not complete", async () => {
    const { kv, service } = wire({ loadTrustbotGrants: async () => [{ recordKey, erase: async () => {} }] });
    await kv.put(recordKey(A), "sealed");
    expect(await service.readBack(A)).toEqual(["trustbot-grants"]);
  });

  test("the stores that run with reads on are used as they were, and the loader is not asked", async () => {
    let asked = 0;
    const erased: string[] = [];
    const { service } = wire({
      trustbotGrants: [{ recordKey, erase: async (address) => { erased.push(address); } }],
      loadTrustbotGrants: async () => { asked++; return []; },
    });
    await service.eraseAddress(A);
    expect(erased).toEqual([A]);
    expect(asked).toBe(0);
  });

  test("stores that cannot be started hold the erase pending, and the read-back counts them as holding data", async () => {
    const { service } = wire({ loadTrustbotGrants: async () => undefined });
    const outcome = await service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(stepOf(outcome, "trustbot")).toMatchObject({ status: "failed", code: "trustbot_grants_unavailable" });
    expect(await service.readBack(A)).toContain("trustbot-grants");
  });

  test("once the stores start, the retry erases the grant and the erase passes", async () => {
    let available = false;
    const { kv, service } = wire((wired) => ({
      loadTrustbotGrants: async () => available ? [{ recordKey, erase: async (address: string) => { await wired.delete(recordKey(address)); } }] : undefined,
    }));
    await kv.put(recordKey(A), "sealed");
    expect((await service.eraseAddress(A)).status).toBe("pending");
    expect(await kv.get(recordKey(A))).not.toBeNull();
    available = true;
    const retry = await service.eraseAddress(A);
    expect(stepOf(retry, "trustbot")).toMatchObject({ status: "ok" });
    expect(await kv.get(recordKey(A))).toBeNull();
  });
});

describe("calendar capture claims", () => {
  test("the erase removes the address's claims from every capture document and keeps other accounts' claims", async () => {
    const store = new MemoryCalendarAutojoinStore();
    await store.updateCaptureClaims("https://meet.google.com/aaa-bbbb-ccc", () => [claim(A, "one")]);
    await store.updateCaptureClaims("https://meet.google.com/ddd-eeee-fff", () => [claim(A, "two"), claim(B, "three")]);
    await store.updateCaptureClaims("https://meet.google.com/ggg-hhhh-iii", () => [claim(A.toUpperCase().replace("0X", "0x"), "four")]);
    await store.eraseTenant(A);
    expect(await store.getCaptureClaims("https://meet.google.com/aaa-bbbb-ccc")).toEqual([]);
    expect(await store.getCaptureClaims("https://meet.google.com/ggg-hhhh-iii")).toEqual([]);
    expect((await store.getCaptureClaims("https://meet.google.com/ddd-eeee-fff")).map((entry) => entry.tenant)).toEqual([B]);
  });

  test("the read-back holds the erase while a capture document still lists the address, and not for another account's claim", async () => {
    const kv = new MemoryEraseKv();
    await kv.put(CAPTURE_A, { claims: [claim(A, "one")] });
    await kv.put(CAPTURE_SHARED, { claims: [claim(B, "two")] });
    expect(await capturesHoldClaimOf(kv, A)).toBe(true);
    expect(await capturesHoldClaimOf(kv, B)).toBe(true);
    expect(await capturesHoldClaimOf(kv, "0x0000000000000000000000000000000000000c3")).toBe(false);
    await kv.delete(CAPTURE_A);
    expect(await capturesHoldClaimOf(kv, A)).toBe(false);
  });

  test("with the calendar service off, a capture claim of the address keeps the erase pending and is not deleted from here", async () => {
    const { kv, service } = wire();
    await kv.put(CAPTURE_A, { claims: [claim(A, "one"), claim(B, "two")] });
    const outcome = await service.eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(stepOf(outcome, "calendar-autojoin")).toMatchObject({ status: "failed", code: "calendar_off_captures_remain" });
    expect(await service.readBack(A)).toContain("calendar-captures");
  });

  test("with the calendar service off and no claim of the address the step passes", async () => {
    const { kv, service } = wire();
    await kv.put(CAPTURE_SHARED, { claims: [claim(B, "two")] });
    const outcome = await service.eraseAddress(A);
    expect(stepOf(outcome, "calendar-autojoin")).toMatchObject({ status: "ok" });
  });
});
