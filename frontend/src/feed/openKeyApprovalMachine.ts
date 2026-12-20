export type OpenKeyModalPhase =
  | { phase: "connecting"; requestId: string; frameHeight: number }
  | { phase: "slow"; requestId: string; frameHeight: number }
  | { phase: "ready"; requestId: string; frameHeight: number }
  | { phase: "settled"; requestId: string; frameHeight: number; outcome: "approved" | "declined"; code?: string }
  | { phase: "closed"; requestId: string; frameHeight: number };

export type OpenKeyModalEvent =
  | { type: "reset"; requestId: string; defaultHeight: number }
  | { type: "ready_timeout" }
  | { type: "ready" }
  | { type: "resize"; height: number }
  | { type: "result"; outcome: "approved" | "declined"; code?: string }
  | { type: "close" };

export function initialOpenKeyModalState(requestId: string, defaultHeight = 480): OpenKeyModalPhase {
  return { phase: "connecting", requestId, frameHeight: defaultHeight };
}

/**
 * Pure finite state machine for an embedded OpenKey approval modal.
 * Guarantees single-shot settlement, ignores late timeouts after ready/settled/closed,
 * and keeps height updates bounded across open states.
 */
export function transitionOpenKeyModal(
  state: OpenKeyModalPhase,
  event: OpenKeyModalEvent,
): OpenKeyModalPhase {
  if (event.type === "reset") {
    return initialOpenKeyModalState(event.requestId, event.defaultHeight);
  }
  if (state.phase === "closed") return state;

  switch (event.type) {
    case "resize":
      if (state.phase === "settled") return state;
      return { ...state, frameHeight: event.height };
    case "ready_timeout":
      return state.phase === "connecting" ? { ...state, phase: "slow" } : state;
    case "ready":
      if (state.phase === "settled") return state;
      return { ...state, phase: "ready" };
    case "result":
      if (state.phase === "settled") return state;
      return {
        phase: "settled",
        requestId: state.requestId,
        frameHeight: state.frameHeight,
        outcome: event.outcome,
        ...(event.outcome === "approved" && event.code !== undefined ? { code: event.code } : {}),
      };
    case "close":
      return {
        phase: "closed",
        requestId: state.requestId,
        frameHeight: state.frameHeight,
      };
  }
}
