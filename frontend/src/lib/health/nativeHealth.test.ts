// Apple Health (iOS v1) native JS bridge tests.

import { afterEach, describe, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";

import {
  HEALTH_DATA_TYPES,
  describeMissing,
  describeReadAuthorization,
  nativeHealthAvailable,
  parseDailySummaries,
  readHealthDailySummaries,
} from "./nativeHealth";

const savedCapacitor = {
  isNativePlatform: Capacitor.isNativePlatform,
  getPlatform: Capacitor.getPlatform,
  isPluginAvailable: Capacitor.isPluginAvailable,
};

afterEach(() => {
  Capacitor.isNativePlatform = savedCapacitor.isNativePlatform;
  Capacitor.getPlatform = savedCapacitor.getPlatform;
  Capacitor.isPluginAvailable = savedCapacitor.isPluginAvailable;
});

const iosPayload = {
  platform: "ios",
  source: "healthkit",
  timeZone: "Europe/Paris",
  readAt: 1_791_000_000_000,
  readStateKnowable: false,
  notGranted: [],
  days: [
    {
      date: "2026-12-12",
      steps: 8420,
      sleepMinutes: 462,
      sleepBlocks: 1,
      coreSleepMinutes: 260,
      deepSleepMinutes: 94,
      remSleepMinutes: 108,
      heartRate: { min: 49, avg: 66, max: 132 },
      restingHeartRateBpm: 54,
      hrvMs: 68,
      sources: ["com.apple.health.watch"],
    },
    {
      date: "2026-12-13",
      sleepBlocks: 0,
      sources: [],
    },
  ],
};

describe("nativeHealthAvailable", () => {
  test("is true only on native iOS when the Health plugin is registered", () => {
    Capacitor.isNativePlatform = () => false;
    Capacitor.getPlatform = () => "web";
    Capacitor.isPluginAvailable = () => true;
    expect(nativeHealthAvailable()).toBe(false);

    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "android";
    Capacitor.isPluginAvailable = () => true;
    expect(nativeHealthAvailable()).toBe(false);

    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "ios";
    Capacitor.isPluginAvailable = () => false;
    expect(nativeHealthAvailable()).toBe(false);

    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "ios";
    Capacitor.isPluginAvailable = (name) => name === "Health";
    expect(nativeHealthAvailable()).toBe(true);
  });
});

describe("parseDailySummaries", () => {
  test("parses all 5 v1 HealthKit metrics including core, deep, and REM sleep stages", () => {
    const parsed = parseDailySummaries(iosPayload);
    expect(parsed.readStateKnowable).toBe(false);
    expect(parsed.days[0]).toEqual({
      date: "2026-12-12",
      steps: 8420,
      sleepMinutes: 462,
      sleepBlocks: 1,
      coreSleepMinutes: 260,
      deepSleepMinutes: 94,
      remSleepMinutes: 108,
      heartRate: { min: 49, avg: 66, max: 132 },
      restingHeartRateBpm: 54,
      hrvMs: 68,
      sources: ["com.apple.health.watch"],
    });
    expect(parsed.days[1]).toEqual({
      date: "2026-12-13",
      steps: null,
      sleepMinutes: null,
      sleepBlocks: 0,
      heartRate: null,
      restingHeartRateBpm: null,
      hrvMs: null,
      sources: [],
    });
  });

  test("unrequested metrics remain absent and unknown notGranted entries are dropped", () => {
    const parsed = parseDailySummaries(
      { ...iosPayload, notGranted: ["sleep", "blood", 99] },
      ["steps"],
    );
    expect(parsed.notGranted).toEqual(["sleep"]);
    expect(parsed.days[0]).toEqual({
      date: "2026-12-12",
      steps: 8420,
      sources: ["com.apple.health.watch"],
    });
  });

  test("malformed plugin payloads fail closed", () => {
    expect(() => parseDailySummaries(null)).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, platform: "web" })).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, source: "fitbit" })).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, days: "bad" })).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, days: [{ date: "12 Dec", sources: [] }] })).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, days: [{ date: "2026-12-12", steps: -1, sources: [] }] })).toThrow();
    expect(() => parseDailySummaries({ ...iosPayload, days: [{ date: "2026-12-12", hrvMs: -5, sources: [] }] })).toThrow();
  });
});

describe("readHealthDailySummaries", () => {
  test("requests 7 days and all 5 v1 health data types by default", async () => {
    const calls: unknown[] = [];
    const parsed = await readHealthDailySummaries({}, {
      readDailySummaries: async (options) => {
        calls.push(options);
        return iosPayload;
      },
    });
    expect(calls).toEqual([{ days: 7, types: [...HEALTH_DATA_TYPES] }]);
    expect(HEALTH_DATA_TYPES).toEqual(["steps", "sleep", "heartRate", "restingHeartRate", "hrv"]);
    expect(parsed.days).toHaveLength(2);
  });
});

describe("read status descriptions", () => {
  test("describes hidden iOS read permissions honestly", () => {
    expect(describeReadAuthorization("unknown")).toContain("does not tell");
    expect(describeReadAuthorization("unknown")).not.toContain("Allowed");
    expect(describeReadAuthorization("not_determined")).toBe("Not asked yet");
    expect(describeMissing(false)).toBe("no data, or not allowed");
    expect(describeMissing(true)).toBe("no data");
  });
});
