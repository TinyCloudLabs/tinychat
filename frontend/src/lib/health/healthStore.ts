// Apple Health v1 storage: encrypted daily summaries in the owner's isolated `:health` space.
//
//   Space: `tinycloud:pkh:eip155:<chainId>:<checksumAddress>:health` (lazily provisioned on first write)
//   KV key: `sources/healthkit/daily/{YYYY-MM-DD}` -> NamedKeyEnvelope (v: 2, keyPath: "health/v1")
//   AAD: `JSON.stringify({ owner: canonicalOwnerDid, spaceId, path: key })`
//
// Completely isolated from `:applications` (`connectors/` transcript grants) and `:biometrics`.
// One record per day with at least one metric value, written sequentially so writes never race.

import { canonicalizeDid, makePkhSpaceId, pkhDid } from "@tinycloud/sdk-core";
import type { KeyDescriptor, NamedKeyEnvelope } from "@tinycloud/sdk-services/encryption/named-keys";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { encryptionNetworkId } from "../connectors/encryptionGrant";
import type { HealthDailySummaries, HealthHeartRate, HealthPlatform, HealthSource } from "./nativeHealth";

export const HEALTH_SPACE_NAME = "health";
export const HEALTH_KEY_PATH = "health/v1";
export const HEALTH_RECORD_SCHEMA = "xyz.tinycloud.exo.health.daily/v1";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type HealthStoreError = {
  code: string;
  message: string;
};

export type HealthStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HealthStoreError };

export interface HealthDailyRecord {
  schema: typeof HEALTH_RECORD_SCHEMA;
  /** YYYY-MM-DD in `timeZone`. */
  date: string;
  timeZone: string;
  platform: HealthPlatform;
  source: HealthSource;
  /** null = no data or not allowed on iOS (see `readStateKnowable`). Absent = not read. */
  steps?: number | null;
  sleepMinutes?: number | null;
  sleepBlocks?: number;
  coreSleepMinutes?: number | null;
  deepSleepMinutes?: number | null;
  remSleepMinutes?: number | null;
  heartRate?: HealthHeartRate | null;
  restingHeartRateBpm?: number | null;
  hrvMs?: number | null;
  /** Source bundle identifiers (or packages) that recorded the day's samples. */
  dataSources: string[];
  /** false on iOS, where HealthKit hides whether a read permission was granted or denied. */
  readStateKnowable: boolean;
  /** When the device read the values (ISO 8601). */
  readAt: string;
}

export interface HealthSaveOutcome {
  saved: string[];
  /** Days read with no metric values at all (not written). */
  skipped: number;
  spaceId: string;
}

export function healthDailyKvPrefix(source: HealthSource = "healthkit"): string {
  return `sources/${source}/daily/`;
}

export function healthDailyKvKey(date: string, source: HealthSource = "healthkit"): string {
  if (!ISO_DATE_RE.test(date)) {
    throw new Error(`healthStore: invalid YYYY-MM-DD date "${date}"`);
  }
  return `${healthDailyKvPrefix(source)}${date}`;
}

export function healthOwnerDid(address: string, chainId = 1): string {
  return pkhDid(address, chainId);
}

export function healthSpaceId(address: string, chainId = 1): string {
  return makePkhSpaceId(address, chainId, HEALTH_SPACE_NAME);
}

export function healthSpaceIdFromContext(spaceId: string): string {
  const match = /^tinycloud:pkh:eip155:([1-9]\d*):(0x[a-fA-F0-9]{40}):[^:]+$/.exec(spaceId);
  if (match) return makePkhSpaceId(match[2]!, Number(match[1]!), HEALTH_SPACE_NAME);
  if (/^tinycloud:.+:[^:]+$/.test(spaceId)) return spaceId.replace(/:[^:]+$/, `:${HEALTH_SPACE_NAME}`);
  throw new Error(`Invalid TinyCloud space URI for health space: "${spaceId}"`);
}

export function ownerDidFromHealthSpace(healthSpaceUri: string): string {
  const match = /^tinycloud:pkh:eip155:([1-9]\d*):(0x[a-fA-F0-9]{40}):health$/.exec(healthSpaceUri);
  if (!match) throw new Error(`Invalid TinyCloud health space URI: "${healthSpaceUri}"`);
  return canonicalizeDid(`did:pkh:eip155:${match[1]!}:${match[2]!}`);
}

export function healthRecordAadJson(ownerDid: string, spaceId: string, key: string): string {
  return JSON.stringify({ owner: ownerDid, spaceId, path: key });
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function healthRecordAadBase64(ownerDid: string, spaceId: string, key: string): string {
  return encodeBase64Utf8(healthRecordAadJson(ownerDid, spaceId, key));
}

function hasValue(record: HealthDailyRecord): boolean {
  return (
    (record.steps !== undefined && record.steps !== null)
    || (record.sleepMinutes !== undefined && record.sleepMinutes !== null)
    || (record.coreSleepMinutes !== undefined && record.coreSleepMinutes !== null)
    || (record.deepSleepMinutes !== undefined && record.deepSleepMinutes !== null)
    || (record.remSleepMinutes !== undefined && record.remSleepMinutes !== null)
    || (record.heartRate !== undefined && record.heartRate !== null)
    || (record.restingHeartRateBpm !== undefined && record.restingHeartRateBpm !== null)
    || (record.hrvMs !== undefined && record.hrvMs !== null)
  );
}

/** One v1 record per day that has at least one metric value. */
export function toHealthDailyRecords(summaries: HealthDailySummaries): HealthDailyRecord[] {
  const readAt = new Date(summaries.readAt).toISOString();
  const records: HealthDailyRecord[] = [];
  for (const day of summaries.days) {
    if (!ISO_DATE_RE.test(day.date)) continue;
    const record: HealthDailyRecord = {
      schema: HEALTH_RECORD_SCHEMA,
      date: day.date,
      timeZone: summaries.timeZone,
      platform: summaries.platform,
      source: summaries.source,
      dataSources: [...day.sources].sort(),
      readStateKnowable: summaries.readStateKnowable,
      readAt,
    };
    if (day.steps !== undefined) record.steps = day.steps;
    if (day.sleepMinutes !== undefined) {
      record.sleepMinutes = day.sleepMinutes;
      record.sleepBlocks = day.sleepBlocks ?? 0;
    }
    if (day.coreSleepMinutes !== undefined) record.coreSleepMinutes = day.coreSleepMinutes;
    if (day.deepSleepMinutes !== undefined) record.deepSleepMinutes = day.deepSleepMinutes;
    if (day.remSleepMinutes !== undefined) record.remSleepMinutes = day.remSleepMinutes;
    if (day.heartRate !== undefined) record.heartRate = day.heartRate;
    if (day.restingHeartRateBpm !== undefined) record.restingHeartRateBpm = day.restingHeartRateBpm;
    if (day.hrvMs !== undefined) record.hrvMs = day.hrvMs;
    if (hasValue(record)) records.push(record);
  }
  return records;
}

interface OwnerScope {
  ownerDid: string;
  spaceId: string;
  networkId: string;
}

function resolveOwnerScope(tcw: Pick<TinyCloudWeb, "session">): HealthStoreResult<OwnerScope> {
  const session = tcw.session?.();
  if (!session?.address) {
    return { ok: false, error: { code: "SESSION_MISSING", message: "Sign in to access your health space." } };
  }
  const chainId = session.chainId ?? 1;
  return {
    ok: true,
    data: {
      ownerDid: healthOwnerDid(session.address, chainId),
      spaceId: healthSpaceId(session.address, chainId),
      networkId: encryptionNetworkId(session.address, chainId),
    },
  };
}

function isSpaceNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; status?: unknown };
  if (e.status === 404) return true;
  if (typeof e.code === "string" && /(?:SPACE_NOT_FOUND|NOT_FOUND)/i.test(e.code)) return true;
  if (typeof e.message === "string" && /space not found|not found|\b404\b/i.test(e.message)) return true;
  return false;
}

function isKvNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown };
  return e.code === "KV_NOT_FOUND";
}

function toStoreError(err: unknown, fallbackCode = "STORE_ERROR"): HealthStoreError {
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; message?: unknown };
    return {
      code: typeof e.code === "string" && e.code.length > 0 ? e.code : fallbackCode,
      message: typeof e.message === "string" && e.message.length > 0 ? e.message : String(err),
    };
  }
  return { code: fallbackCode, message: err instanceof Error ? err.message : String(err) };
}

/**
 * Validates that a stored health KV payload is a v2 NamedKeyEnvelope bound to `health/v1`,
 * the owner's encryption network, and canonical AAD `{owner, spaceId, path}`. Fails closed on plaintext
 * or mismatched metadata.
 */
export function validateHealthKeyEnvelope(
  raw: unknown,
  expected: { networkId: string; ownerDid: string; spaceId: string; key: string },
): NamedKeyEnvelope | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const env = candidate as Record<string, unknown>;
  if (env.v !== 2) return null;
  if (env.keyPath !== HEALTH_KEY_PATH) return null;
  if (env.networkId !== expected.networkId) return null;
  const expectedAad = healthRecordAadBase64(expected.ownerDid, expected.spaceId, expected.key);
  if (env.aad !== expectedAad) return null;
  if (typeof env.encryptedSymmetricKey !== "string" || env.encryptedSymmetricKey.length === 0) return null;
  if (typeof env.ciphertext !== "string" || env.ciphertext.length === 0) return null;
  return env as unknown as NamedKeyEnvelope;
}

function parseHealthDailyRecord(raw: unknown, expectedDate: string, expectedSource: HealthSource): HealthDailyRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== HEALTH_RECORD_SCHEMA) return null;
  if (r.date !== expectedDate || !ISO_DATE_RE.test(expectedDate)) return null;
  if (r.source !== expectedSource) return null;
  if (r.platform !== "ios" && r.platform !== "android") return null;
  if (typeof r.timeZone !== "string" || typeof r.readAt !== "string") return null;
  if (!Array.isArray(r.dataSources)) return null;
  return r as unknown as HealthDailyRecord;
}

/** Minimal surface used by the health store so unit tests can pass lightweight doubles. */
export type HealthStoreClient = Pick<TinyCloudWeb, "session" | "kvForSpace" | "keys"> & {
  ensureOwnedSpaceHosted?: TinyCloudWeb["ensureOwnedSpaceHosted"];
};

async function ensureActiveHealthDescriptor(tcw: HealthStoreClient, networkId: string): Promise<KeyDescriptor> {
  const describe = tcw.keys.describeKey;
  if (typeof describe === "function") {
    const existing = await describe.call(tcw.keys, HEALTH_KEY_PATH, { networkId });
    if (existing !== null) {
      if (existing.state !== "active" || existing.kind !== "deterministic") {
        throw new Error(`health_key_descriptor_invalid: state=${existing.state} kind=${existing.kind}`);
      }
      return existing;
    }
  }
  const descriptor = await tcw.keys.ensureKey(HEALTH_KEY_PATH, { networkId });
  if (descriptor.state !== "active" || descriptor.kind !== "deterministic") {
    throw new Error(`health_key_descriptor_invalid: state=${descriptor.state} kind=${descriptor.kind}`);
  }
  return descriptor;
}

/**
 * Encrypts each non-empty day with named key `health/v1` + canonical AAD and writes sequentially
 * to `:health` at `sources/{source}/daily/{YYYY-MM-DD}`. Lazily calls `ensureOwnedSpaceHosted("health")`
 * only if the first write receives a space-not-found error.
 */
export async function saveHealthDailySummaries(
  tcw: HealthStoreClient,
  summaries: HealthDailySummaries,
): Promise<HealthStoreResult<HealthSaveOutcome>> {
  const scopeResult = resolveOwnerScope(tcw);
  if (!scopeResult.ok) return scopeResult;
  const { ownerDid, spaceId, networkId } = scopeResult.data;

  const records = toHealthDailyRecords(summaries);
  const skipped = summaries.days.length - records.length;
  if (records.length === 0) {
    return { ok: true, data: { saved: [], skipped, spaceId } };
  }

  let descriptor: KeyDescriptor;
  try {
    descriptor = await ensureActiveHealthDescriptor(tcw, networkId);
  } catch (err) {
    return { ok: false, error: toStoreError(err, "HEALTH_KEY_ERROR") };
  }

  const kv = tcw.kvForSpace(spaceId);
  const saved: string[] = [];
  let hostedEnsured = false;

  for (const record of records) {
    const key = healthDailyKvKey(record.date, record.source);
    const aadBytes = new TextEncoder().encode(healthRecordAadJson(ownerDid, spaceId, key));
    const plaintext = new TextEncoder().encode(JSON.stringify(record));

    let envelope: NamedKeyEnvelope;
    try {
      envelope = await tcw.keys.encrypt(HEALTH_KEY_PATH, plaintext, {
        networkId,
        aad: aadBytes,
        descriptor,
      });
    } catch (err) {
      return { ok: false, error: toStoreError(err, "HEALTH_ENCRYPT_ERROR") };
    }

    let put = await kv.put(key, envelope);
    if (!put.ok && !hostedEnsured && isSpaceNotFoundError(put.error) && typeof tcw.ensureOwnedSpaceHosted === "function") {
      hostedEnsured = true;
      try {
        await tcw.ensureOwnedSpaceHosted(HEALTH_SPACE_NAME);
        put = await kv.put(key, envelope);
      } catch (hostErr) {
        return { ok: false, error: toStoreError(hostErr, "HEALTH_HOST_ERROR") };
      }
    }

    if (!put.ok) {
      return {
        ok: false,
        error: {
          code: put.error.code ?? "STORE_ERROR",
          message: `saveHealthDailySummaries(${record.date}): ${put.error.message} (${saved.length} saved before)`,
        },
      };
    }
    saved.push(record.date);
  }

  return { ok: true, data: { saved, skipped, spaceId } };
}

/**
 * Loads, authenticates, and decrypts one daily record from `:health` (`null` if missing or space unprovisioned).
 * Rejects unencrypted or tampered payloads fail-closed.
 */
export async function loadHealthDailyRecord(
  tcw: HealthStoreClient,
  date: string,
  source: HealthSource = "healthkit",
): Promise<HealthStoreResult<HealthDailyRecord | null>> {
  const scopeResult = resolveOwnerScope(tcw);
  if (!scopeResult.ok) return scopeResult;
  const { ownerDid, spaceId, networkId } = scopeResult.data;

  let key: string;
  try {
    key = healthDailyKvKey(date, source);
  } catch (err) {
    return { ok: false, error: toStoreError(err, "INVALID_DATE") };
  }

  const kv = tcw.kvForSpace(spaceId);
  const res = await kv.get(key);
  if (!res.ok) {
    if (isKvNotFoundError(res.error) || isSpaceNotFoundError(res.error)) {
      return { ok: true, data: null };
    }
    return {
      ok: false,
      error: {
        code: res.error.code ?? "STORE_ERROR",
        message: `loadHealthDailyRecord(${date}): ${res.error.message}`,
      },
    };
  }

  const envelope = validateHealthKeyEnvelope(res.data.data, { networkId, ownerDid, spaceId, key });
  if (!envelope) {
    return {
      ok: false,
      error: { code: "HEALTH_ENVELOPE_INVALID", message: `loadHealthDailyRecord(${date}): invalid health/v1 envelope` },
    };
  }

  let plaintext: Uint8Array;
  try {
    plaintext = await tcw.keys.decrypt(envelope);
  } catch (err) {
    return { ok: false, error: toStoreError(err, "HEALTH_DECRYPT_ERROR") };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
  } catch {
    parsed = null;
  }

  const record = parseHealthDailyRecord(parsed, date, source);
  if (!record) {
    return {
      ok: false,
      error: { code: "STORE_CORRUPT_HEALTH", message: `loadHealthDailyRecord(${date}): malformed daily health record` },
    };
  }
  return { ok: true, data: record };
}

async function listAllHealthKeys(
  tcw: HealthStoreClient,
  spaceId: string,
  prefix: string,
): Promise<HealthStoreResult<string[]>> {
  const kv = tcw.kvForSpace(spaceId);
  const allKeys: string[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  do {
    const page = await kv.list({ path: prefix, source: "network", ...(cursor ? { cursor } : {}) });
    if (!page.ok) {
      if (isKvNotFoundError(page.error) || isSpaceNotFoundError(page.error)) {
        return { ok: true, data: [] };
      }
      return {
        ok: false,
        error: {
          code: page.error.code ?? "STORE_ERROR",
          message: `listHealthKeys(${prefix}): ${page.error.message}`,
        },
      };
    }
    for (const k of page.data.keys ?? []) {
      if (k.startsWith(prefix)) allKeys.push(k);
    }
    const meta = page.data as {
      cursor?: unknown;
      nextCursor?: unknown;
      pagination?: { hasMore?: unknown; nextCursor?: unknown };
    };
    const nextRaw = meta.pagination?.hasMore ? meta.pagination.nextCursor : (meta.nextCursor ?? meta.cursor);
    const next = typeof nextRaw === "string" && nextRaw.length > 0 && !seenCursors.has(nextRaw) ? nextRaw : undefined;
    if (next) seenCursors.add(next);
    cursor = next;
  } while (cursor);

  return { ok: true, data: allKeys };
}

/** Loads up to `limit` most recent encrypted daily health records (returned oldest-first). */
export async function loadRecentHealthDailyRecords(
  tcw: HealthStoreClient,
  options: { limit?: number; source?: HealthSource } = {},
): Promise<HealthStoreResult<HealthDailyRecord[]>> {
  const scopeResult = resolveOwnerScope(tcw);
  if (!scopeResult.ok) return scopeResult;
  const { spaceId } = scopeResult.data;
  const source = options.source ?? "healthkit";
  const limit = Math.max(1, options.limit ?? 7);
  const prefix = healthDailyKvPrefix(source);

  const listed = await listAllHealthKeys(tcw, spaceId, prefix);
  if (!listed.ok) return listed;

  const recentKeys = [...listed.data].sort().slice(-limit);
  const records: HealthDailyRecord[] = [];
  for (const key of recentKeys) {
    const date = key.slice(prefix.length);
    if (!ISO_DATE_RE.test(date)) continue;
    const loaded = await loadHealthDailyRecord(tcw, date, source);
    if (!loaded.ok) return loaded;
    if (loaded.data) records.push(loaded.data);
  }
  return { ok: true, data: records };
}

/** Deletes all daily health records stored under `sources/{source}/daily/` in `:health`. */
export async function deleteAllHealthDailyRecords(
  tcw: HealthStoreClient,
  options: { source?: HealthSource } = {},
): Promise<HealthStoreResult<{ deleted: number }>> {
  const scopeResult = resolveOwnerScope(tcw);
  if (!scopeResult.ok) return scopeResult;
  const { spaceId } = scopeResult.data;
  const source = options.source ?? "healthkit";
  const prefix = healthDailyKvPrefix(source);

  const listed = await listAllHealthKeys(tcw, spaceId, prefix);
  if (!listed.ok) return listed;

  const kv = tcw.kvForSpace(spaceId);
  let deleted = 0;
  for (const key of listed.data) {
    const del = await kv.delete(key);
    if (!del.ok && !isKvNotFoundError(del.error) && !isSpaceNotFoundError(del.error)) {
      return {
        ok: false,
        error: {
          code: del.error.code ?? "STORE_ERROR",
          message: `deleteAllHealthDailyRecords(${key}): ${del.error.message} (${deleted} deleted before)`,
        },
      };
    }
    deleted++;
  }
  return { ok: true, data: { deleted } };
}
