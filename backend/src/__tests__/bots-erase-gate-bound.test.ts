import { expect, test } from "bun:test";
import { BotsCallGate } from "../routes/bots.js";

test("by default the erase waits at most 60 seconds for a call in flight, and gives up with false", async () => {
  const waits: number[] = [];
  const gate = new BotsCallGate({
    pending: () => false,
    erasedSince: () => false,
    // Elapses at once, whatever the bound: only the bound asked for is recorded.
    timer: (ms) => { waits.push(ms); return { elapsed: Promise.resolve(), cancel: () => {} }; },
  });
  const release = gate.enter("0xabc");
  expect(release).toBeDefined();
  expect(await gate.settle("0xabc")).toBe(false);
  expect(waits).toEqual([60_000]);
  release!();
  expect(await gate.settle("0xabc")).toBe(true);
});
