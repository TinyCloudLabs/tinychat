// The fixed top of "For you". Nothing learned can move a card into or out of it.
import type { RankableItem } from "./types";

export type UrgentTier = "overdue" | "p0" | "sev1" | "p1" | "reply";

const TIER_ORDER: Record<UrgentTier, number> = { overdue: 0, p0: 1, sev1: 1, p1: 2, reply: 3 };

/** Why an item is pinned on top, or null when it takes its place in the learned order. */
export function urgentTier(item: RankableItem, nowMs: number): UrgentTier | null {
  const due = item.deadline ? Date.parse(item.deadline) : Number.NaN;
  if (Number.isFinite(due) && due <= nowMs) return "overdue";
  if (item.priority !== undefined && item.priority <= 0) return "p0";
  if (item.severity === "sev1") return "sev1";
  if (item.priority !== undefined && item.priority <= 1) return "p1";
  if (item.unreadReply) return "reply";
  return null;
}

/** Overdue (earliest deadline first), P0 and sev1, P1, unread replies; then the item that has waited longest. */
export function compareUrgent(a: { item: RankableItem; tier: UrgentTier }, b: { item: RankableItem; tier: UrgentTier }): number {
  const tier = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
  if (tier !== 0) return tier;
  if (a.tier === "overdue") {
    const due = Date.parse(a.item.deadline!) - Date.parse(b.item.deadline!);
    if (due !== 0) return due;
  }
  const createdA = Date.parse(a.item.createdAt);
  const createdB = Date.parse(b.item.createdAt);
  if (Number.isFinite(createdA) && Number.isFinite(createdB) && createdA !== createdB) return createdA - createdB;
  return a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0;
}

export function urgentReason(item: RankableItem, tier: UrgentTier): string {
  if (tier === "overdue") return "Overdue";
  if (tier === "sev1") return "Urgent · sev1 incident";
  if (tier === "reply") return `${shortName(item.agentLabel ?? item.agent)} replied to you`;
  return `Urgent · ${tier.toUpperCase()}`;
}

/** An agent's name cut to fit the one-line reason. */
export function shortName(name: string, max = 28): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}
