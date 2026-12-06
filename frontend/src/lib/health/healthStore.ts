// Health spike (TC-525): daily health summaries in the user's own TinyCloud space.
//
//   KV  {APP_ID}/connectors/exo-health/{source}/daily/{YYYY-MM-DD}  → HealthDailyRecord (JSON)
//        source = "healthkit" | "health_connect", so an iPhone and an Android phone never overwrite each other.
//
// PROTOTYPE STORAGE. It sits under the `connectors/` KV grant the manifest already has, so the spike needs no
// manifest change, the same way voice notes do. That grant is wider than health data should be: the private
// agent's transcript delegation (lib/agentDelegation.ts, TRANSCRIPT_PERMISSIONS) may get and list everything
// under `connectors/`, so a user who lets the agent read meeting transcripts would also be letting it read these
// summaries. Shipping needs its own `health/` permission with its own consent line (mobile/docs/health-spike.md,
// "Storage and permissions").
//
// One record per day, overwritten on every save: today's grows during the day, and a late sync from a watch
// changes earlier days. Only days with at least one value are written. Writes are sequential (TinyCloud drops
// concurrent responses on one space).

import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { APP_ID } from "@tinyboilerplate/core";

import { CONNECTORS_KV_PREFIX, type StoreResult } from "../connectors/connectorStore";
import type { HealthDailySummaries, HealthHeartRate, HealthPlatform, HealthSource } from "./nativeHealth";

/** The KV "source" segment under connectors/ (legacy spike path). */
export const HEALTH_KV_SOURCE = "exo-health";

/** Dedicated health/ KV prefix isolated from connectors/ transcript grants. */
export const HEALTH_DEDICATED_KV_PREFIX = `${APP_ID}/health`;

/** Legacy v0 schema (connectors/exo-health/). */
export const HEALTH_RECORD_SCHEMA = "xyz.tinycloud.exo.health.daily/v0";

/** Graduated v1 schema stored under dedicated `health/{source}/daily/{YYYY-MM-DD}` with sleep stages, resting HR & HRV. */
export const HEALTH_RECORD_SCHEMA_V1 = "xyz.tinycloud.exo.health.daily/v1";

export function healthDailyKvPrefix(source: HealthSource): string {
  return `${CONNECTORS_KV_PREFIX}/${HEALTH_KV_SOURCE}/${source}/daily/`;
}

export function healthDailyKvKey(source: HealthSource, date: string): string {
  return `${healthDailyKvPrefix(source)}${date}`;
}

export function healthDedicatedDailyKvPrefix(source: HealthSource): string {
  return `${HEALTH_DEDICATED_KV_PREFIX}/${source}/daily/`;
}

export function healthDedicatedDailyKvKey(source: HealthSource, date: string): string {
  return `${healthDedicatedDailyKvPrefix(source)}${date}`;
}

export interface HealthDailyRecord {
  schema: typeof HEALTH_RECORD_SCHEMA | typeof HEALTH_RECORD_SCHEMA_V1;
  /** YYYY-MM-DD in `timeZone`. */
  date: string;
  timeZone: string;
  platform: HealthPlatform;
  source: HealthSource;
  /** null = no data (Android), or no data or not allowed (iOS: see `readStateKnowable`). Absent = not read. */
  steps?: number | null;
  sleepMinutes?: number | null;
  sleepBlocks?: number;
  deepSleepMinutes?: number | null;
  remSleepMinutes?: number | null;
  heartRate?: HealthHeartRate | null;
  restingHeartRateBpm?: number | null;
  hrvMs?: number | null;
  /** Apps or devices that recorded the values. */
  dataSources: string[];
  /** false on iOS, where HealthKit hides whether a read was allowed. */
  readStateKnowable: boolean;
  /** When the phone read the values (ISO 8601). */
  readAt: string;
}

function hasValue(record: HealthDailyRecord): boolean {
  return (
    (record.steps !== undefined && record.steps !== null)
    || (record.sleepMinutes !== undefined && record.sleepMinutes !== null)
    || (record.deepSleepMinutes !== undefined && record.deepSleepMinutes !== null)
    || (record.remSleepMinutes !== undefined && record.remSleepMinutes !== null)
    || (record.heartRate !== undefined && record.heartRate !== null)
    || (record.restingHeartRateBpm !== undefined && record.restingHeartRateBpm !== null)
    || (record.hrvMs !== undefined && record.hrvMs !== null)
  );
}

/** One record per day that has at least one value. */
export function toHealthDailyRecords(
  summaries: HealthDailySummaries,
  schema: typeof HEALTH_RECORD_SCHEMA | typeof HEALTH_RECORD_SCHEMA_V1 = HEALTH_RECORD_SCHEMA,
): HealthDailyRecord[] {
  const readAt = new Date(summaries.readAt).toISOString();
  const records: HealthDailyRecord[] = [];
  for (const day of summaries.days) {
    const record: HealthDailyRecord = {
      schema,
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
    if (day.deepSleepMinutes !== undefined) record.deepSleepMinutes = day.deepSleepMinutes;
    if (day.remSleepMinutes !== undefined) record.remSleepMinutes = day.remSleepMinutes;
    if (day.heartRate !== undefined) record.heartRate = day.heartRate;
    if (day.restingHeartRateBpm !== undefined) record.restingHeartRateBpm = day.restingHeartRateBpm;
    if (day.hrvMs !== undefined) record.hrvMs = day.hrvMs;
    if (hasValue(record)) records.push(record);
  }
  return records;
}

export interface HealthSaveOutcome {
  saved: string[];
  /** Days read with no value at all (not written). */
  skipped: number;
}

/** Writes each day with a value, in order; stops at the first failed write. */
export async function saveHealthDailySummaries(
  tcw: TinyCloudWeb,
  summaries: HealthDailySummaries,
): Promise<StoreResult<HealthSaveOutcome>> {
  const records = toHealthDailyRecords(summaries);
  const saved: string[] = [];
  for (const record of records) {
    const key = healthDailyKvKey(record.source, record.date);
    const put = await tcw.kv.put(key, JSON.stringify(record));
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
  return { ok: true, data: { saved, skipped: summaries.days.length - records.length } };
}

/** The stored record for one day, or null when there is none. */
export async function loadHealthDailyRecord(
  tcw: TinyCloudWeb,
  source: HealthSource,
  date: string,
): Promise<StoreResult<HealthDailyRecord | null>> {
  const res = await tcw.kv.get(healthDailyKvKey(source, date));
  if (!res.ok) {
    if (res.error.code === "KV_NOT_FOUND") return { ok: true, data: null };
    return { ok: false, error: { code: res.error.code ?? "STORE_ERROR", message: `loadHealthDailyRecord: ${res.error.message}` } };
  }
  const raw = res.data.data;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object" || ((parsed as HealthDailyRecord).schema !== HEALTH_RECORD_SCHEMA && (parsed as HealthDailyRecord).schema !== HEALTH_RECORD_SCHEMA_V1)) {
    return { ok: false, error: { code: "STORE_CORRUPT_HEALTH", message: "loadHealthDailyRecord: stored record is malformed" } };
  }
  return { ok: true, data: parsed as HealthDailyRecord };
}

/** Writes graduated v1 daily records under the dedicated `{APP_ID}/health/{source}/daily/{date}` namespace. */
export async function saveDedicatedHealthDailySummaries(
  tcw: TinyCloudWeb,
  summaries: HealthDailySummaries,
): Promise<StoreResult<HealthSaveOutcome>> {
  const records = toHealthDailyRecords(summaries, HEALTH_RECORD_SCHEMA_V1);
  const saved: string[] = [];
  for (const record of records) {
    const key = healthDedicatedDailyKvKey(record.source, record.date);
    const put = await tcw.kv.put(key, JSON.stringify(record));
    if (!put.ok) {
      return {
        ok: false,
        error: {
          code: put.error.code ?? "STORE_ERROR",
          message: `saveDedicatedHealthDailySummaries(${record.date}): ${put.error.message} (${saved.length} saved before)`,
        },
      };
    }
    saved.push(record.date);
  }
  return { ok: true, data: { saved, skipped: summaries.days.length - records.length } };
}

/** Loads a graduated v1 daily record from `{APP_ID}/health/{source}/daily/{date}`, or `null` if absent. */
export async function loadDedicatedHealthDailyRecord(
  tcw: TinyCloudWeb,
  source: HealthSource,
  date: string,
): Promise<StoreResult<HealthDailyRecord | null>> {
  const res = await tcw.kv.get(healthDedicatedDailyKvKey(source, date));
  if (!res.ok) {
    if (res.error.code === "KV_NOT_FOUND") return { ok: true, data: null };
    return { ok: false, error: { code: res.error.code ?? "STORE_ERROR", message: `loadDedicatedHealthDailyRecord: ${res.error.message}` } };
  }
  const raw = res.data.data;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object" || (parsed as HealthDailyRecord).schema !== HEALTH_RECORD_SCHEMA_V1) {
    return { ok: false, error: { code: "STORE_CORRUPT_HEALTH", message: "loadDedicatedHealthDailyRecord: stored record is malformed" } };
  }
  return { ok: true, data: parsed as HealthDailyRecord };
}
