import { afterEach, beforeEach, expect, test } from "bun:test";
import { bootMarks, markBoot, resetBootMarksForTests } from "./bootMarks";

const clear = () => {
  resetBootMarksForTests();
  performance.clearMarks();
};
beforeEach(clear);
afterEach(clear);

test("each milestone is marked once per page load, and read back in ms since navigation", () => {
  markBoot("tc:boot");
  markBoot("tc:feed_first_card");
  markBoot("tc:feed_first_card");
  const marks = performance.getEntriesByType("mark").filter((entry) => entry.name.startsWith("tc:"));
  expect(marks.map((entry) => entry.name)).toEqual(["tc:boot", "tc:feed_first_card"]);
  const read = bootMarks();
  expect(Object.keys(read)).toEqual(["tc:boot", "tc:feed_first_card"]);
  expect(read["tc:feed_first_card"]!).toBeGreaterThanOrEqual(read["tc:boot"]!);
});

test("a runtime without the User Timing API marks nothing and never throws", () => {
  const original = globalThis.performance;
  Object.defineProperty(globalThis, "performance", { configurable: true, value: undefined });
  try {
    expect(() => markBoot("tc:ask_box")).not.toThrow();
    expect(bootMarks()).toEqual({});
  } finally {
    Object.defineProperty(globalThis, "performance", { configurable: true, value: original });
  }
});
