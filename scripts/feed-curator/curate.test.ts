import { describe, expect, test } from "bun:test";
import { validateAdaptivePayload } from "../../frontend/src/feed/adaptive/index";
import {
  synthesizeEveningMeditationCard,
  synthesizeGeneKeysCarouselCard,
  synthesizeHealthMetricsCard,
  synthesizeOvernightDigestCard,
  synthesizeScheduleCard,
} from "./curate";

const DATE = "2026-12-06";
const NOW_ISO = "2026-12-06T07:30:00.000Z";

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
