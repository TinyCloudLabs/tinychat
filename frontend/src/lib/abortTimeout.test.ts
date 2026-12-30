import { expect, test } from "bun:test";
import { DeadlineExceededError, deadlineSignal, readUntilCancelled, withDeadline } from "./abortTimeout";

test("a read that rejects after cancellation is handled", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const read = Promise.withResolvers<never>();
  const result = readUntilCancelled(controller.signal, async () => {
    started.resolve();
    await read.promise;
  });
  await started.promise;
  const reason = new Error("cancelled");
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  read.reject(new Error("late read failure"));
  // Rejection tracking runs at the event-loop boundary, not on the promise continuation.
  await new Promise<void>(setImmediate);
});

test("a read failure before cancellation reaches the caller", async () => {
  const reason = new Error("read failure");
  await expect(readUntilCancelled(new AbortController().signal, () => Promise.reject(reason))).rejects.toBe(reason);
});

test("withDeadline resolves with the call's value and leaves its signal unaborted", async () => {
  let seen: AbortSignal | undefined;
  expect(await withDeadline(50, async (signal) => { seen = signal; return 7; })).toBe(7);
  expect(seen?.aborted).toBe(false);
});

test("a call that ignores its signal still rejects at the deadline with a TimeoutError", async () => {
  let seen: AbortSignal | undefined;
  const caught = await withDeadline(10, (signal) => { seen = signal; return new Promise<never>(() => {}); }).catch((e: unknown) => e);
  expect(caught).toBeInstanceOf(DeadlineExceededError);
  expect((caught as Error).name).toBe("TimeoutError");
  expect(seen?.aborted).toBe(true);
});

test("a parent abort wins over the deadline and carries the parent's reason", async () => {
  const parent = new AbortController();
  const pending = withDeadline(10_000, () => new Promise<never>(() => {}), parent.signal).catch((e: unknown) => e);
  parent.abort(new Error("left the screen"));
  expect(((await pending) as Error).message).toBe("left the screen");
});

test("an already-aborted parent stops the call at once", async () => {
  const parent = new AbortController();
  parent.abort(new Error("gone"));
  const caught = await withDeadline(10_000, async () => 1, parent.signal).catch((e: unknown) => e);
  expect((caught as Error).message).toBe("gone");
});

test("deadlineSignal.clear stops the timer and unhooks the parent", async () => {
  const parent = new AbortController();
  const deadline = deadlineSignal(10, parent.signal);
  deadline.clear();
  parent.abort();
  await Bun.sleep(20);
  expect(deadline.signal.aborted).toBe(false);
});
