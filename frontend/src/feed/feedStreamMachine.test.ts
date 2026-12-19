import { expect, test } from "bun:test";
import { initialFeedStreamState, transitionFeedStream, type FeedStreamConfig } from "./feedStreamMachine";

const CONFIG: FeedStreamConfig = {
  retryMs: [2_000, 5_000, 15_000, 30_000, 60_000],
  stableMs: 30_000,
  freshMs: 60_000,
};

test("connects once per key, enters ready, resets backoff after stableMs", () => {
  const s0 = initialFeedStreamState();
  const c1 = transitionFeedStream(s0, {
    type: "connect_attempt",
    force: false,
    streamKey: "k1",
    sameHooks: true,
    hasActiveStream: false,
    canConnect: true,
  }, CONFIG);
  expect(c1.state.phase).toBe("connecting");
  expect(c1.effects.map((e) => e.type)).toEqual(["abort_stream", "clear_retry_timer", "open_stream"]);

  const dup = transitionFeedStream(c1.state, {
    type: "connect_attempt",
    force: false,
    streamKey: "k1",
    sameHooks: true,
    hasActiveStream: true,
    canConnect: true,
  }, CONFIG);
  expect(dup.effects).toEqual([]);

  const r1 = transitionFeedStream(c1.state, { type: "stream_ready", now: 1_000 }, CONFIG);
  expect(r1.state.phase).toBe("ready");
  expect(r1.state.readyAt).toBe(1_000);
  expect(r1.state.streamError).toBeUndefined();

  // Short failure (< stableMs) climbs backoff step 0 -> 1.
  const e1 = transitionFeedStream(r1.state, { type: "stream_error", error: new Error("drop"), now: 5_000, hasListeners: true }, CONFIG);
  expect(e1.state.phase).toBe("backoff");
  expect(e1.state.retries).toBe(1);
  expect(e1.effects).toEqual([{ type: "wake" }, { type: "schedule_retry", delayMs: 2_000 }]);

  // Back online + retry stays climbing if ready lasted < stableMs.
  const r2 = transitionFeedStream(e1.state, { type: "stream_ready", now: 8_000 }, CONFIG);
  const e2 = transitionFeedStream(r2.state, { type: "stream_error", error: new Error("drop2"), now: 10_000, hasListeners: true }, CONFIG);
  expect(e2.state.retries).toBe(2);
  expect(e2.effects).toEqual([{ type: "wake" }, { type: "schedule_retry", delayMs: 5_000 }]);

  // Stable ready (>= stableMs) resets backoff back to first step.
  const r3 = transitionFeedStream(e2.state, { type: "stream_ready", now: 20_000 }, CONFIG);
  const e3 = transitionFeedStream(r3.state, { type: "stream_error", error: new Error("drop3"), now: 55_000, hasListeners: true }, CONFIG);
  expect(e3.state.retries).toBe(1);
  expect(e3.effects).toEqual([{ type: "wake" }, { type: "schedule_retry", delayMs: 2_000 }]);
});

test("hidden grace stops stream after freshMs; idle grace keeps ready stream across short tab switch", () => {
  const ready = transitionFeedStream(
    transitionFeedStream(initialFeedStreamState(), {
      type: "connect_attempt",
      force: false,
      streamKey: "k1",
      sameHooks: true,
      hasActiveStream: false,
      canConnect: true,
    }, CONFIG).state,
    { type: "stream_ready", now: 1_000 },
    CONFIG,
  ).state;

  const hidden = transitionFeedStream(ready, { type: "visibility_hidden", now: 2_000 }, CONFIG);
  expect(hidden.state.phase).toBe("hidden_grace");
  expect(hidden.effects).toEqual([
    { type: "clear_hidden_timer" },
    { type: "schedule_hidden_stop", delayMs: 60_000 },
  ]);

  const expired = transitionFeedStream(hidden.state, { type: "hidden_grace_expired", isHidden: true }, CONFIG);
  expect(expired.state.phase).toBe("paused_hidden");
  expect(expired.effects.map((e) => e.type)).toEqual(["clear_hidden_timer", "abort_stream", "clear_retry_timer"]);

  const grace = transitionFeedStream(ready, { type: "last_listener_left" }, CONFIG);
  expect(grace.state.phase).toBe("idle_grace");
  expect(grace.effects).toEqual([{ type: "schedule_idle_release", delayMs: 60_000 }]);

  const back = transitionFeedStream(grace.state, { type: "first_listener_joined" }, CONFIG);
  expect(back.state.phase).toBe("ready");
  expect(back.effects).toEqual([{ type: "clear_idle_timer" }]);

  const released = transitionFeedStream(grace.state, { type: "idle_grace_expired" }, CONFIG);
  expect(released.state.phase).toBe("idle");
  expect(released.effects.map((e) => e.type)).toContain("release_subscriptions");
});

test("visibility_visible distinguishes short vs long absences and stream errors", () => {
  const hiddenShort = transitionFeedStream(initialFeedStreamState(), { type: "visibility_hidden", now: 1_000 }, CONFIG).state;
  const visibleShort = transitionFeedStream(hiddenShort, { type: "visibility_visible", now: 30_000 }, CONFIG);
  expect(visibleShort.state.hiddenAt).toBeUndefined();
  // Because idle state moved to paused_hidden when hidden, check an active hidden_grace stream too.
  const activeHidden = { ...initialFeedStreamState(), phase: "hidden_grace" as const, hiddenAt: 1_000, readyAt: 500 };
  expect(transitionFeedStream(activeHidden, { type: "visibility_visible", now: 30_000 }, CONFIG).effects).toEqual([
    { type: "clear_hidden_timer" },
    { type: "reconnect_check", force: false },
  ]);
  expect(transitionFeedStream(activeHidden, { type: "visibility_visible", now: 62_000 }, CONFIG).effects).toEqual([
    { type: "clear_hidden_timer" },
    { type: "reconnect_check", force: true },
  ]);
  expect(transitionFeedStream({ ...activeHidden, streamError: new Error("lost") }, { type: "visibility_visible", now: 2_000 }, CONFIG).effects).toEqual([
    { type: "clear_hidden_timer" },
    { type: "reconnect_check", force: true },
  ]);
});

test("retry timer reschedules when blocked by guard", () => {
  const s0 = { ...initialFeedStreamState(), phase: "backoff" as const, retries: 1, streamKey: "k1" };
  const skipped = transitionFeedStream(s0, {
    type: "retry_timer_fired",
    isHidden: false,
    canConnect: false,
    hasActiveStream: false,
  }, CONFIG);
  expect(skipped.state.retries).toBe(2);
  expect(skipped.effects).toEqual([{ type: "clear_retry_timer" }, { type: "schedule_retry", delayMs: 5_000 }]);
});
