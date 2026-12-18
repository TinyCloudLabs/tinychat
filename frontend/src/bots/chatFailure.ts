import { openKeyFailureOf } from "@/lib/authErrors";
import { BotsError } from "./botsApi";
import type { BotsErrorCode } from "./botsStrings";
import { isHistoryDeclined } from "./historyAuthorization";

const ended = new Set(["history_session_expired", "history_session_missing", "history_signed_out"]);

export function chatFailure(cause: unknown): BotsErrorCode {
  if (cause instanceof BotsError) return cause.code;
  if (cause instanceof Error && (cause.message === "history_unavailable" || cause.message === "history_grant_unavailable")) return "history_unavailable";
  if (isHistoryDeclined(cause)) return "history_declined";
  if (cause instanceof Error && ended.has(cause.message)) return "signed_out";
  return openKeyFailureOf(cause).kind === "session-ended" ? "signed_out" : "failed";
}

export function historyFailure(cause: unknown) {
  const code = chatFailure(cause);
  // SDK exceptions can contain session details. Only log the mapped category.
  const state = code === "signed_out" ? "signed_out" : code === "history_declined" ? "declined" : "failed";
  console.warn("[bots] Earlier messages did not load", state);
  return state;
}
