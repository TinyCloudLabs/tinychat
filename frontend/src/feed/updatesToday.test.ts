import { expect, test } from "bun:test";
import { arrivalMs, updatesToday } from "./updatesToday";

// Local times, so the calendar day is the same one the header uses in any time zone.
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = at(7, 9, 28);
const card = (createdAt: number, notBefore?: number) => ({ state: { card: { createdAt: iso(createdAt), payload: notBefore === undefined ? {} : { display: { windows: ["morning"], notBefore: iso(notBefore) } } } } });

test("a card reaches the Feed when it is published, or at its notBefore while scheduling is on", () => {
  expect(arrivalMs(card(at(6, 21, 40)).state.card, NOW, true)).toBe(at(6, 21, 40));
  expect(arrivalMs(card(at(6, 21, 40), at(7, 5, 30)).state.card, NOW, true)).toBe(at(7, 5, 30));
  expect(arrivalMs(card(at(6, 21, 40), at(7, 5, 30)).state.card, NOW, false)).toBe(at(6, 21, 40));
  // A notBefore before publication changes nothing; one still ahead means not on the Feed yet.
  expect(arrivalMs(card(at(7, 6, 10), at(7, 5, 30)).state.card, NOW, true)).toBe(at(7, 6, 10));
  expect(arrivalMs(card(at(7, 6, 10), at(7, 18)).state.card, NOW, true)).toBeNaN();
});

test("last night's digest scheduled for this morning is one of today's updates; this evening's is not yet", () => {
  const morning = [card(at(6, 21, 40), at(7, 5, 30)), card(at(6, 22, 15), at(7, 5, 30)), card(at(7, 6, 10))];
  const evening = card(at(7, 8), at(7, 18));
  const yesterday = card(at(6, 20));
  expect(updatesToday([...morning, evening, yesterday], NOW, true, () => true)).toBe(3);
  // Without the adaptive gate notBefore schedules nothing: each card counts by its publication (and the evening one shows now).
  expect(updatesToday([...morning, evening, yesterday], NOW, false, () => true)).toBe(2);
  // Only what the caller counts (nothing to answer, not expired).
  expect(updatesToday(morning, NOW, true, (entry) => entry !== morning[0])).toBe(2);
});
