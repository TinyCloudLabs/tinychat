import { describe, expect, test } from "bun:test";
import type { NamedKeyEnvelope } from "@tinycloud/sdk-services/encryption/named-keys";
import { validateAdaptivePayload } from "../../frontend/src/feed/adaptive/index";
import {
  HEALTH_KEY_PATH,
  HEALTH_RECORD_SCHEMA,
  healthDailyKvKey,
  healthRecordAadBase64,
} from "../../frontend/src/lib/health/healthStore";
import {
  healthSpaceIdFromContext,
  loadRecentHealthDays,
  ownerDidFromHealthSpace,
  synthesizeEveningMeditationCard,
  synthesizeGeneKeysCarouselCard,
  synthesizeHealthMetricsCard,
  synthesizeOvernightDigestCard,
  synthesizeScheduleCard,
} from "./curate";

const DATE = "2026-12-06";
const NOW_ISO = "2026-12-06T07:30:00.000Z";
const LOWER_ADDR = "0x1234567890abcdef1234567890abcdef12345678";
const APP_SPACE = `tinycloud:pkh:eip155:1:${LOWER_ADDR}:applications`;

describe("Curator health space derivation and fail-closed encrypted reading", () => {
  test("derives canonical :health space URI and owner DID regardless of input address casing", () => {
    const healthSpace = healthSpaceIdFromContext(APP_SPACE);
    expect(healthSpace).toBe("tinycloud:pkh:eip155:1:0x1234567890AbcdEF1234567890aBcdef12345678:health");
    expect(ownerDidFromHealthSpace(healthSpace)).toBe(
      "did:pkh:eip155:1:0x1234567890AbcdEF1234567890aBcdef12345678",
    );
  });

  test("reads and decrypts encrypted health/v1 daily records strictly from :health sources/healthkit/daily/", () => {
    const healthSpace = healthSpaceIdFromContext(APP_SPACE);
    const ownerDid = ownerDidFromHealthSpace(healthSpace);
    const networkId = `urn:tinycloud:encryption:${ownerDid}:default`;

    const makeEnvelope = (date: string, innerDate = date, overrides: Record<string, unknown> = {}): NamedKeyEnvelope => {
      const key = healthDailyKvKey(date, "healthkit");
      const record = {
        schema: HEALTH_RECORD_SCHEMA,
        date: innerDate,
        timeZone: "Europe/Paris",
        platform: "ios",
        source: "healthkit",
        sleepMinutes: 452,
        coreSleepMinutes: 245,
        deepSleepMinutes: 94,
        remSleepMinutes: 113,
        hrvMs: 68,
        restingHeartRateBpm: 54,
        steps: 8100,
        dataSources: ["com.apple.health.watch"],
        readStateKnowable: false,
        readAt: "2026-12-14T08:00:00.000Z",
        ...overrides,
      };
      return {
        v: 2,
        networkId,
        keyPath: HEALTH_KEY_PATH,
        alg: "x25519-aes256gcm/v1",
        keyVersion: 1,
        encryptedSymmetricKey: "wrapped",
        encryptedSymmetricKeyHash: "hash",
        ciphertext: JSON.stringify(record),
        aad: healthRecordAadBase64(ownerDid, healthSpace, key),
      };
    };

    const validKey = healthDailyKvKey("2026-12-14", "healthkit");
    const plaintextKey = healthDailyKvKey("2026-12-12", "healthkit");
    const badKeyPathKey = healthDailyKvKey("2026-12-11", "healthkit");
    const badInnerDateKey = healthDailyKvKey("2026-12-13", "healthkit");
    const listCalls: Array<{ space: string; prefix: string }> = [];

    const values = new Map<string, unknown>([
      [validKey, makeEnvelope("2026-12-14")],
      [plaintextKey, { schema: HEALTH_RECORD_SCHEMA, date: "2026-12-12", steps: 1000 }],
      [badKeyPathKey, { ...makeEnvelope("2026-12-11"), keyPath: "apps/wrong" }],
      [badInnerDateKey, makeEnvelope("2026-12-13", "2026-12-01")],
    ]);

    const days = loadRecentHealthDays("tinycloud", "feed-discovery", APP_SPACE, {
      list: (space, prefix) => {
        listCalls.push({ space, prefix });
        return [...values.keys()];
      },
      get: (space, key) => {
        expect(space).toBe(healthSpace);
        return values.get(key) ?? null;
      },
      decrypt: (env) => (env as NamedKeyEnvelope).ciphertext,
    });

    expect(listCalls).toEqual([{ space: healthSpace, prefix: "sources/healthkit/daily/" }]);
    expect(days).toHaveLength(1);
    expect(days[0]?.date).toBe("2026-12-14");
    expect(days[0]?.sleepMinutes).toBe(452);
    expect(days[0]?.coreSleepMinutes).toBe(245);
  });
});

describe("Live Curator card synthesizers", () => {
  test("synthesizes and validates Today's meetings schedule card from 48h upcoming snapshot", () => {
    const card = synthesizeScheduleCard(
      [
        {
          id: "e1",
          title: "Acme Contract Review",
          start: "2026-12-06T13:00:00.000Z",
          end: "2026-12-06T13:45:00.000Z",
          joinUrl: "https://meet.google.com/abc-defg-hij",
          attendeeCount: 4,
        },
        {
          id: "e2",
          title: "1:1 with Alex",
          start: "2026-12-06T15:00:00.000Z",
          end: "2026-12-06T15:30:00.000Z",
        },
      ],
      DATE,
      NOW_ISO,
    );
    expect(card).not.toBeNull();
    const validation = validateAdaptivePayload(card!.payload);
    expect(validation.ok).toBe(true);
    expect(validation.blocks[0]?.type).toBe("schedule");
    expect(validation.display?.slot).toBe("meetings");
  });

  test("synthesizes and validates Sleep & HRV metrics card with 7-day sparklines and deltas", () => {
    const card = synthesizeHealthMetricsCard(
      [
        { date: "2026-12-04", sleepMinutes: 420, hrvMs: 61, restingHeartRateBpm: 56 },
        { date: "2026-12-05", sleepMinutes: 432, hrvMs: 64, restingHeartRateBpm: 55 },
        { date: "2026-12-06", sleepMinutes: 462, deepSleepMinutes: 94, hrvMs: 68, restingHeartRateBpm: 54 },
      ],
      DATE,
      NOW_ISO,
    );
    expect(card).not.toBeNull();
    const validation = validateAdaptivePayload(card!.payload);
    expect(validation.ok).toBe(true);
    expect(validation.blocks[0]?.type).toBe("metrics");
    if (validation.blocks[0]?.type === "metrics") {
      expect(validation.blocks[0].items.map((i) => i.label)).toEqual(["Sleep", "HRV", "Resting HR"]);
      expect(validation.blocks[0].items[0]!.value).toBe("7h 42m");
      expect(validation.blocks[0].items[1]!.value).toBe("68 ms");
      expect(validation.blocks[0].items[2]!.value).toBe("54 bpm");
    }
  });

  test("synthesizes and validates Gene Keys carousel, Overnight Digest, and Evening Meditation Timer", () => {
    const gk = synthesizeGeneKeysCarouselCard(
      {
        person: "sam",
        sequence: "Activation",
        sphere: "Life's Work",
        key: 6,
        line: 4,
        shadow: "Conflict",
        gift: "Diplomacy",
        siddhi: "Peace",
        repressive_nature: "Over-Attentive",
        reactive_nature: "Tactless",
        reading: "Learning diplomacy in tense rooms.",
      },
      { key: 6, title: "The Path to Peace", shadow: "Conflict", gift: "Diplomacy", siddhi: "Peace", codon_ring: "Ring of Alchemy" },
      [{ title: "Design Sync", startedAt: NOW_ISO, source: "fireflies" }],
      DATE,
      NOW_ISO,
    );
    expect(validateAdaptivePayload(gk.payload).ok).toBe(true);

    const digest = synthesizeOvernightDigestCard(
      [{ agent: "Holden", summary: "2 needing your input", status: "needs_you" }],
      DATE,
      NOW_ISO,
    );
    expect(validateAdaptivePayload(digest!.payload).ok).toBe(true);

    const timer = synthesizeEveningMeditationCard(600, DATE, NOW_ISO);
    expect(validateAdaptivePayload(timer.payload).ok).toBe(true);
  });
});
