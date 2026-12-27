import { expect, test } from "bun:test";
import { creditsPerDay, formatResetTime, outOfCreditsMessage } from "./creditLimit";

const now = new Date(2030, 0, 2, 20).getTime();
const tomorrow = new Date(2030, 0, 3, 9).toISOString();
const base = "You've used all your credits, so this message got no reply.";

test("uses the person's calendar and clock for the reset", () => {
  expect(outOfCreditsMessage({ resetsAt: tomorrow }, now)).toBe(`${base} You'll get new ones tomorrow at 09:00.`);
  expect(formatResetTime(new Date(2030, 0, 2, 23).toISOString(), now)).toBe("today at 23:00");
  expect(formatResetTime(new Date(2030, 0, 5, 14, 7).toISOString(), now)).toBe("Saturday at 14:07");
});

test("omits unknown or past times and only mentions unused credits when confirmed", () => {
  for (const resetsAt of [null, "not a time", new Date(now - 1000).toISOString()]) {
    expect(outOfCreditsMessage({ resetsAt }, now)).toBe(base);
  }
  expect(outOfCreditsMessage({ resetsAt: null }, now, true)).toBe("You've used all your credits, so this message got no reply and used no credits.");
});

test("calendar months use their actual UTC length, including leap day", () => {
  expect(creditsPerDay(87, "calendar_month", Date.UTC(2032, 1, 25))).toBe(3);
  expect(creditsPerDay(87, "calendar_month", Date.UTC(2031, 1, 25))).toBe(87 / 28);
  expect(creditsPerDay(147, "anchored_week", now)).toBe(21);
});
