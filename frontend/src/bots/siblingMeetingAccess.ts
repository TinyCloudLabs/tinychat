import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { withDeadline } from "@/lib/abortTimeout";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { SIBLING_BOT_KEY } from "./botHistoryPath";

export interface MeetingChoice {
  allowed: boolean;
  effective: "off" | "on" | "ended" | "unavailable";
  revision: number;
}
export type MeetingRefusal = "meetings_off" | "meetings_ended" | "meetings_unavailable";

const base = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;

function tokenFor(owner: string) {
  const session = getAppSessionStore();
  const address = session.getAddress();
  return address && owner.toLowerCase() === `did:pkh:eip155:1:${address.toLowerCase()}` ? session.getToken() : null;
}

// Only the app's per-bot choice crosses this endpoint. Never request or forward an owner grant.
export function siblingMeetingAccess(
  owner: string, key: string, parent: AbortSignal, change?: { allowed: boolean; expectedRevision: number },
): Promise<MeetingChoice | "missing" | "conflict" | MeetingRefusal> {
  return withDeadline(15_000, async signal => {
    const token = tokenFor(owner);
    if (!SIBLING_BOT_KEY.test(key) || !token || signal.aborted) throw new Error("invalid_scope");
    const response = await fetch(`${base.replace(/\/$/, "")}/api/bots/${key}/reads/meetings`, {
      method: change ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
        ...(change ? { "Content-Type": "application/json" } : {}),
      },
      body: change ? JSON.stringify({ allowed: change.allowed, expectedRevision: change.expectedRevision }) : undefined,
      signal, cache: "no-store", redirect: "error",
    });
    if (tokenFor(owner) !== token) throw new Error("session_changed");
    if (response.status === 404) return "missing";
    if (response.status === 409 && change) {
      const refusal: unknown = await response.json().catch(() => null);
      if (tokenFor(owner) !== token) throw new Error("session_changed");
      const error = refusal && typeof refusal === "object" && "error" in refusal ? refusal.error : null;
      if (change.allowed && (error === "meetings_off" || error === "meetings_ended" || error === "meetings_unavailable")) return error;
      return "conflict";
    }
    if (!response.ok) throw new Error("meetings_unavailable");
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || tokenFor(owner) !== token) throw new Error("invalid_response");
    const { allowed, effective, revision } = data as Partial<MeetingChoice>;
    if (typeof allowed !== "boolean" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      (effective !== "off" && effective !== "on" && effective !== "ended" && effective !== "unavailable") ||
      (!allowed && effective !== "off") || (change && (change.allowed !== allowed || revision <= change.expectedRevision))) {
      throw new Error("invalid_response");
    }
    return { allowed, effective, revision };
  }, parent);
}
