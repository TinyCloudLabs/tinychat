/**
 * Pure finite state machine for the Home Feed live-update stream lifecycle.
 *
 * Transitions emit explicit effect descriptors so timer scheduling, aborting,
 * backoff resets, and visibility grace periods live in one auditable table
 * instead of scattered mutable flags inside `feedStore.ts`.
 */

export type FeedStreamPhase =
  | "idle"
  | "connecting"
  | "ready"
  | "backoff"
  | "hidden_grace"
  | "paused_hidden"
  | "idle_grace";

export interface FeedStreamConfig {
  readonly retryMs: readonly number[];
  readonly stableMs: number;
  readonly freshMs: number;
}

export interface FeedStreamState {
  readonly phase: FeedStreamPhase;
  readonly retries: number;
  readonly readyAt?: number;
  readonly streamError?: Error;
  readonly hiddenAt?: number;
  readonly streamKey: string;
}

export type FeedStreamEvent =
  | { type: "connect_attempt"; force: boolean; streamKey: string; sameHooks: boolean; hasActiveStream: boolean; canConnect: boolean }
  | { type: "stream_ready"; now: number }
  | { type: "stream_error"; error: Error; now: number; hasListeners: boolean }
  | { type: "retry_timer_fired"; isHidden: boolean; canConnect: boolean; hasActiveStream: boolean }
  | { type: "visibility_hidden"; now: number }
  | { type: "visibility_visible"; now: number }
  | { type: "hidden_grace_expired"; isHidden: boolean }
  | { type: "reconnect"; now: number }
  | { type: "last_listener_left" }
  | { type: "idle_grace_expired" }
  | { type: "first_listener_joined" }
  | { type: "stop" };

export type FeedStreamEffect =
  | { type: "clear_retry_timer" }
  | { type: "clear_hidden_timer" }
  | { type: "clear_idle_timer" }
  | { type: "abort_stream" }
  | { type: "open_stream"; streamKey: string }
  | { type: "schedule_retry"; delayMs: number }
  | { type: "schedule_hidden_stop"; delayMs: number }
  | { type: "schedule_idle_release"; delayMs: number }
  | { type: "release_subscriptions" }
  | { type: "reconnect_check"; force: boolean }
  | { type: "wake" };

export interface FeedStreamTransition {
  state: FeedStreamState;
  effects: FeedStreamEffect[];
}

export function initialFeedStreamState(): FeedStreamState {
  return {
    phase: "idle",
    retries: 0,
    readyAt: undefined,
    streamError: undefined,
    hiddenAt: undefined,
    streamKey: "",
  };
}

function nextRetryStep(retries: number, retryMs: readonly number[]): { retries: number; delayMs: number } {
  const index = Math.min(retries, retryMs.length - 1);
  return { retries: retries + 1, delayMs: retryMs[index] ?? 60_000 };
}

export function transitionFeedStream(
  state: FeedStreamState,
  event: FeedStreamEvent,
  config: FeedStreamConfig,
): FeedStreamTransition {
  switch (event.type) {
    case "connect_attempt": {
      if (!event.canConnect) return { state, effects: [] };
      if (!event.force && event.hasActiveStream && state.streamKey === event.streamKey && event.sameHooks) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          phase: "connecting",
          readyAt: undefined,
          streamKey: event.streamKey,
        },
        effects: [
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
          { type: "open_stream", streamKey: event.streamKey },
        ],
      };
    }

    case "stream_ready": {
      return {
        state: {
          ...state,
          phase: state.phase === "hidden_grace" ? "hidden_grace" : "ready",
          streamError: undefined,
          readyAt: state.readyAt ?? event.now,
        },
        effects: [],
      };
    }

    case "stream_error": {
      const resetRetries = state.readyAt !== undefined && event.now - state.readyAt >= config.stableMs;
      const baseRetries = resetRetries ? 0 : state.retries;
      const effects: FeedStreamEffect[] = [{ type: "wake" }];
      if (!event.hasListeners) {
        return {
          state: {
            ...state,
            phase: "idle",
            retries: baseRetries,
            readyAt: undefined,
            streamError: event.error,
          },
          effects,
        };
      }
      const next = nextRetryStep(baseRetries, config.retryMs);
      effects.push({ type: "schedule_retry", delayMs: next.delayMs });
      return {
        state: {
          ...state,
          phase: "backoff",
          retries: next.retries,
          readyAt: undefined,
          streamError: event.error,
        },
        effects,
      };
    }

    case "retry_timer_fired": {
      if (event.isHidden) {
        return {
          state: { ...state, phase: "paused_hidden" },
          effects: [{ type: "clear_retry_timer" }],
        };
      }
      if (!event.canConnect) {
        const next = nextRetryStep(state.retries, config.retryMs);
        return {
          state: { ...state, phase: "backoff", retries: next.retries },
          effects: [{ type: "clear_retry_timer" }, { type: "schedule_retry", delayMs: next.delayMs }],
        };
      }
      return {
        state: { ...state, phase: "connecting", readyAt: undefined },
        effects: [
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
          { type: "open_stream", streamKey: state.streamKey },
        ],
      };
    }

    case "visibility_hidden": {
      return {
        state: {
          ...state,
          phase: state.phase === "idle" ? "paused_hidden" : "hidden_grace",
          hiddenAt: state.hiddenAt ?? event.now,
        },
        effects: [
          { type: "clear_hidden_timer" },
          { type: "schedule_hidden_stop", delayMs: config.freshMs },
        ],
      };
    }

    case "hidden_grace_expired": {
      if (!event.isHidden) return { state, effects: [{ type: "clear_hidden_timer" }] };
      return {
        state: {
          ...state,
          phase: "paused_hidden",
          retries: 0,
          readyAt: undefined,
        },
        effects: [
          { type: "clear_hidden_timer" },
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
        ],
      };
    }

    case "visibility_visible": {
      const away = state.hiddenAt === undefined ? 0 : event.now - state.hiddenAt;
      const force = away > config.freshMs || state.streamError !== undefined || state.phase === "paused_hidden";
      return {
        state: {
          ...state,
          hiddenAt: undefined,
        },
        effects: [
          { type: "clear_hidden_timer" },
          { type: "reconnect_check", force },
        ],
      };
    }

    case "reconnect": {
      return {
        state: {
          ...state,
          retries: 0,
        },
        effects: [{ type: "reconnect_check", force: true }],
      };
    }

    case "first_listener_joined": {
      return {
        state: { ...state, phase: state.phase === "idle_grace" && state.readyAt !== undefined ? "ready" : state.phase },
        effects: [{ type: "clear_idle_timer" }],
      };
    }

    case "last_listener_left": {
      if (state.readyAt !== undefined && !state.streamError) {
        return {
          state: { ...state, phase: "idle_grace" },
          effects: [{ type: "schedule_idle_release", delayMs: config.freshMs }],
        };
      }
      return {
        state: {
          ...state,
          phase: "idle",
          retries: 0,
          readyAt: undefined,
          hiddenAt: undefined,
        },
        effects: [
          { type: "clear_idle_timer" },
          { type: "clear_hidden_timer" },
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
          { type: "release_subscriptions" },
        ],
      };
    }

    case "idle_grace_expired": {
      return {
        state: {
          ...state,
          phase: "idle",
          retries: 0,
          readyAt: undefined,
          hiddenAt: undefined,
        },
        effects: [
          { type: "clear_idle_timer" },
          { type: "clear_hidden_timer" },
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
          { type: "release_subscriptions" },
        ],
      };
    }

    case "stop": {
      return {
        state: {
          ...state,
          phase: "idle",
          retries: 0,
          readyAt: undefined,
        },
        effects: [
          { type: "abort_stream" },
          { type: "clear_retry_timer" },
        ],
      };
    }
  }
}
