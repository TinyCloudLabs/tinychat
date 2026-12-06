import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { getAppSessionStore } from "../lib/androidSessionStore";
import type { ReadArea } from "./trustbotReadAreas";

/** Telegram has its own grant and consent; a standing read never covers it. */
type StandingArea = Exclude<ReadArea, "telegram">;

export interface StandingReadsView {
  areas: StandingArea[];
  active: { originalCid: string; areas: StandingArea[]; validUntil: number | null } | null;
  pending: { approveUrl: string } | null;
  previousOriginalCid: string | null;
  outcome: "declined" | "expired" | "failed" | null;
}

export interface ReadSummary {
  days: { day: string; area: StandingArea; tool: string; ok: number; refused: number }[];
}

const backend = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;
const route = `${backend}/api/bots/main/reads/standing`;

async function request(method: "GET" | "POST" | "DELETE", suffix = ""): Promise<Response> {
  const token = getAppSessionStore().getToken();
  if (!token) throw new Error("signed_out");
  const response = await fetch(`${route}${suffix}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
    },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok && response.status !== 404) throw new Error("standing_reads_unavailable");
  return response;
}

export async function standingReadsView(method: "GET" | "POST" = "GET"): Promise<StandingReadsView | null> {
  const response = await request(method);
  return response.status === 404 ? null : response.json();
}

export async function standingReadSummary(): Promise<ReadSummary> {
  const response = await request("GET", "/summary");
  if (!response.ok) throw new Error("standing_reads_unavailable");
  return response.json();
}

export async function stopStandingReads(cid: string, revoke: (originalCid: string) => Promise<void>): Promise<void> {
  await revoke(cid);
  const response = await request("DELETE", `/${encodeURIComponent(cid)}`);
  if (!response.ok) throw new Error("standing_reads_unavailable");
}

export async function stopStandingArea(area: ReadArea, revoke: (originalCid: string) => Promise<void>): Promise<void> {
  const saved = await standingReadsView();
  if (!saved?.active?.areas.some(covered => covered === area)) return;
  if (saved.previousOriginalCid) await stopStandingReads(saved.previousOriginalCid, revoke);
  await stopStandingReads(saved.active.originalCid, revoke);
}
