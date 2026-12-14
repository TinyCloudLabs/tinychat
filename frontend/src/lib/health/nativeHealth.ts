// Apple Health (HealthKit) native plugin bridge for the iOS Exo shell.
//   iOS: mobile/ios/App/App/HealthPlugin.swift (compiled into Debug and Release iOS builds)
// Web, desktop, and Android builds either do not ship this plugin or return false from `nativeHealthAvailable()`
// in v1 (Android Health Connect is deferred to Phase 2).
//
// HealthKit privacy model:
//   - HealthKit never reports whether the user granted READ access for a type. A denied type returns no
//     samples, indistinguishable from a type with no data. The plugin only reports whether the app has asked
//     ("not_determined" vs "unknown").
//   - Hence `readStateKnowable` is false on iOS, and every null in a summary means "no data, or not allowed".

import { Capacitor, registerPlugin } from "@capacitor/core";

export type HealthDataType = "steps" | "sleep" | "heartRate" | "restingHeartRate" | "hrv";
export const HEALTH_DATA_TYPES: readonly HealthDataType[] = [
  "steps",
  "sleep",
  "heartRate",
  "restingHeartRate",
  "hrv",
];

export type HealthPlatform = "ios" | "android";
export type HealthSource = "healthkit" | "health_connect";

export interface HealthAvailability {
  platform: HealthPlatform;
  /**
   * `needs_update`: Android 9-13 with an outdated Health Connect app.
   * `unavailable`: no HealthKit (iOS: `device_unsupported`, e.g. some iPads) or no Health Connect.
   */
  status: "available" | "needs_update" | "unavailable";
  reason: string | null;
  /** Android API level when reported. */
  sdkInt?: number;
  /** Whether this build declares NSHealthShareUsageDescription (or Android manifest permissions). */
  permissionsDeclared: boolean;
  /** Background delivery is deferred to Phase 2 ("unavailable" in iOS v1). */
  backgroundRead: "available" | "unavailable" | "unknown";
  /** Historical HealthKit reads are unrestricted on iOS. */
  historyRead: "available" | "unavailable" | "unknown";
}

/**
 * What the app knows about reading one type:
 *  - `not_determined`: never asked.
 *  - `unknown`: iOS after asking. HealthKit hides the read grant answer from the app.
 *  - `unavailable`: HealthKit is unavailable on this device.
 *  - `granted` / `denied`: platform states reserved for platforms with queryable read grants.
 */
export type ReadAuthorization = "granted" | "denied" | "not_determined" | "unknown" | "unavailable";

export interface HealthAuthorization {
  /** false on iOS: read states are never `granted` or `denied` there. */
  readStateKnowable: boolean;
  types: Partial<Record<HealthDataType, ReadAuthorization>>;
  /** Background read status (`not_applicable` on iOS v1 foreground-only sync). */
  background: "granted" | "denied" | "not_determined" | "unavailable" | "not_applicable";
}

export interface HealthHeartRate {
  min: number;
  avg: number;
  max: number;
}

/** One local calendar day. A field is present only when its type was requested. */
export interface HealthDaySummary {
  /** YYYY-MM-DD in the device's time zone. */
  date: string;
  steps?: number | null;
  /** Asleep minutes of the night ending that day (ends 18:00 the day before to 18:00), overlaps merged. */
  sleepMinutes?: number | null;
  /** Separate asleep stretches in that night after merging overlaps. */
  sleepBlocks?: number;
  /** Core (light) sleep stage duration in minutes when reported by the watch/platform. */
  coreSleepMinutes?: number | null;
  /** Deep sleep stage duration in minutes when reported by the watch/platform. */
  deepSleepMinutes?: number | null;
  /** REM sleep stage duration in minutes when reported by the watch/platform. */
  remSleepMinutes?: number | null;
  /** Beats per minute over the day. */
  heartRate?: HealthHeartRate | null;
  /** Resting heart rate in bpm (HealthKit restingHeartRate). */
  restingHeartRateBpm?: number | null;
  /** Heart rate variability SDNN in milliseconds. */
  hrvMs?: number | null;
  /** HealthKit source bundle ids (or platform package names) that recorded the day's data. */
  sources: string[];
}

export interface HealthDailySummaries {
  platform: HealthPlatform;
  source: HealthSource;
  timeZone: string;
  /** Epoch ms. */
  readAt: number;
  readStateKnowable: boolean;
  /** Types not requested / not authorized (`not_determined` on iOS). */
  notGranted: HealthDataType[];
  /** Oldest first. */
  days: HealthDaySummary[];
}

export interface HealthPlugin {
  availability(): Promise<HealthAvailability>;
  authorizationStatus(options?: { types?: HealthDataType[] }): Promise<HealthAuthorization>;
  /** Shows Apple Health's read-only authorization sheet, then reports status. */
  requestAuthorization(options?: { types?: HealthDataType[] }): Promise<HealthAuthorization>;
  /** Use `readHealthDailySummaries`, which validates the result. */
  readDailySummaries(options?: { days?: number; types?: HealthDataType[] }): Promise<unknown>;
  /** Opens the Apple Health app on iOS. */
  openSettings(): Promise<void>;
}

export const Health = registerPlugin<HealthPlugin>("Health");

/** Apple Health v1 runs only on the native iOS shell when the Health plugin is registered. */
export function nativeHealthAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("Health");
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function nullableNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`health summary: ${field} is not a non-negative number`);
  }
  return value;
}

function heartRate(value: unknown): HealthHeartRate | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") throw new Error("health summary: heartRate is not an object");
  const v = value as Record<string, unknown>;
  const avg = nullableNumber(v.avg, "heartRate.avg");
  if (avg === null) return null;
  return {
    min: nullableNumber(v.min, "heartRate.min") ?? avg,
    avg,
    max: nullableNumber(v.max, "heartRate.max") ?? avg,
  };
}

function isHealthDataType(value: unknown): value is HealthDataType {
  return typeof value === "string" && (HEALTH_DATA_TYPES as readonly string[]).includes(value);
}

/**
 * Validates the plugin's readDailySummaries result. Fields the request did not include stay absent; a
 * requested field omitted by an older shell becomes null.
 */
export function parseDailySummaries(raw: unknown, requested: readonly HealthDataType[] = HEALTH_DATA_TYPES): HealthDailySummaries {
  if (!raw || typeof raw !== "object") throw new Error("health summary: not an object");
  const r = raw as Record<string, unknown>;
  if (r.platform !== "ios" && r.platform !== "android") throw new Error("health summary: unknown platform");
  if (r.source !== "healthkit" && r.source !== "health_connect") throw new Error("health summary: unknown source");
  if (!Array.isArray(r.days)) throw new Error("health summary: days is not an array");
  const days = r.days.map((item, index): HealthDaySummary => {
    if (!item || typeof item !== "object") throw new Error(`health summary: day ${index} is not an object`);
    const d = item as Record<string, unknown>;
    if (typeof d.date !== "string" || !DATE.test(d.date)) throw new Error(`health summary: day ${index} has no YYYY-MM-DD date`);
    const day: HealthDaySummary = {
      date: d.date,
      sources: Array.isArray(d.sources) ? d.sources.filter((s): s is string => typeof s === "string") : [],
    };
    if (requested.includes("steps")) day.steps = nullableNumber(d.steps, "steps");
    if (requested.includes("sleep")) {
      day.sleepMinutes = nullableNumber(d.sleepMinutes, "sleepMinutes");
      day.sleepBlocks = nullableNumber(d.sleepBlocks, "sleepBlocks") ?? 0;
      if ("coreSleepMinutes" in d) day.coreSleepMinutes = nullableNumber(d.coreSleepMinutes, "coreSleepMinutes");
      if ("deepSleepMinutes" in d) day.deepSleepMinutes = nullableNumber(d.deepSleepMinutes, "deepSleepMinutes");
      if ("remSleepMinutes" in d) day.remSleepMinutes = nullableNumber(d.remSleepMinutes, "remSleepMinutes");
    }
    if (requested.includes("heartRate")) day.heartRate = heartRate(d.heartRate);
    if (requested.includes("restingHeartRate")) {
      day.restingHeartRateBpm = nullableNumber(d.restingHeartRateBpm, "restingHeartRateBpm");
    }
    if (requested.includes("hrv")) {
      day.hrvMs = nullableNumber(d.hrvMs, "hrvMs");
    }
    return day;
  });
  return {
    platform: r.platform,
    source: r.source,
    timeZone: typeof r.timeZone === "string" ? r.timeZone : "UTC",
    readAt: typeof r.readAt === "number" ? r.readAt : Date.now(),
    // Android always knows; an iOS shell says so explicitly.
    readStateKnowable: typeof r.readStateKnowable === "boolean" ? r.readStateKnowable : r.platform === "android",
    notGranted: Array.isArray(r.notGranted) ? r.notGranted.filter(isHealthDataType) : [],
    days,
  };
}

export async function readHealthDailySummaries(
  options: { days?: number; types?: HealthDataType[] } = {},
  plugin: Pick<HealthPlugin, "readDailySummaries"> = Health,
): Promise<HealthDailySummaries> {
  const types = options.types ?? [...HEALTH_DATA_TYPES];
  return parseDailySummaries(await plugin.readDailySummaries({ days: options.days ?? 7, types }), types);
}

/** Plain words for a read state, true to what the platform actually reports. */
export function describeReadAuthorization(state: ReadAuthorization | undefined): string {
  switch (state) {
    case "granted":
      return "Allowed";
    case "denied":
      return "Not allowed (asked; turned off or refused)";
    case "not_determined":
      return "Not asked yet";
    case "unknown":
      return "Asked. iOS does not tell apps whether reading is allowed: a refusal looks like no data";
    case "unavailable":
      return "Not available on this device";
    default:
      return "Unknown";
  }
}

/** What a null in a summary means on this platform. */
export function describeMissing(readStateKnowable: boolean): string {
  return readStateKnowable ? "no data" : "no data, or not allowed";
}

export const HEALTH_TYPE_LABELS: Record<HealthDataType, string> = {
  steps: "Steps",
  sleep: "Sleep",
  heartRate: "Heart rate",
  hrv: "HRV",
  restingHeartRate: "Resting heart rate",
};
