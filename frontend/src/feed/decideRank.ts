// The Decide view's order (Sam): one fixed, explainable rule, the same on every device and for every owner. No
// engagement signals, no learning, nothing hidden: only the card's own deadline, priority and age, as its agent set them.

/** A deadline within this window counts as due soon. */
export const DECIDE_SOON_MS = 24 * 60 * 60 * 1000;

export interface DecideKey {
  /** When an answer is due (`payload.deadline`, or a typed card's deadline). */
  deadline?: string;
  /** 0 (highest) to 5; unset sorts after 5. */
  priority?: number;
  /** When the card was posted: older waits longer. */
  createdAt: string;
  /** A stable last resort, so equal cards keep one order. */
  tieBreak: string;
}

export type DecideTier = "overdue" | "due-soon" | "rest";

const ms = (iso?: string) => {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
};

/** Overdue (deadline passed), due soon (within DECIDE_SOON_MS), or the rest (later or no deadline). */
export function decideTier(key: Pick<DecideKey, "deadline">, now: number): DecideTier {
  const due = ms(key.deadline);
  if (!Number.isFinite(due)) return "rest";
  if (due <= now) return "overdue";
  return due - now <= DECIDE_SOON_MS ? "due-soon" : "rest";
}

const TIER_ORDER: Record<DecideTier, number> = { overdue: 0, "due-soon": 1, rest: 2 };

/**
 * 1. Overdue first, then due within 24 hours, each earliest deadline first.
 * 2. Then priority, P0 first (unset last).
 * 3. Then the card that has waited longest (oldest first).
 * 4. Then a stable tie-break.
 */
export function compareDecide(a: DecideKey, b: DecideKey, now: number): number {
  const tierA = decideTier(a, now);
  const tierB = decideTier(b, now);
  if (tierA !== tierB) return TIER_ORDER[tierA] - TIER_ORDER[tierB];
  if (tierA !== "rest") {
    const dueDiff = ms(a.deadline) - ms(b.deadline);
    if (dueDiff !== 0) return dueDiff;
  }
  const priority = (value?: number) => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 5 ? value : 6);
  const priorityDiff = priority(a.priority) - priority(b.priority);
  if (priorityDiff !== 0) return priorityDiff;
  const createdA = ms(a.createdAt);
  const createdB = ms(b.createdAt);
  if (Number.isFinite(createdA) && Number.isFinite(createdB) && createdA !== createdB) return createdA - createdB;
  if (Number.isFinite(createdA) !== Number.isFinite(createdB)) return Number.isFinite(createdA) ? -1 : 1;
  return a.tieBreak.localeCompare(b.tieBreak);
}

/** The items in Decide order; the first is the next thing to decide. Never reorders its input. */
export function rankDecisions<T>(items: readonly T[], keyOf: (item: T) => DecideKey, now: number): T[] {
  const keyed = items.map((item) => ({ item, key: keyOf(item) }));
  keyed.sort((a, b) => compareDecide(a.key, b.key, now));
  return keyed.map(({ item }) => item);
}

/** "3 decisions", "1 decision", "No decisions". */
export const decisionsCount = (count: number) => count === 0 ? "No decisions" : `${count} ${count === 1 ? "decision" : "decisions"}`;

export const DECIDE_COPY = {
  toggle: "Decide",
  /** One fixed name; aria-pressed says whether it is on. */
  toggleLabel: "Decide view: only decisions, next one first",
  heading: "Decide",
  howSorted: "How this is sorted",
  rules: [
    "Overdue first, then anything due within 24 hours, earliest deadline first.",
    "Then by priority, P0 first. Cards with no priority come after P5.",
    "Then the card that has waited longest.",
  ],
  footnote: "Only the deadline, priority and posting time each agent set. Expired and resolved cards are left out.",
  empty: "No decisions waiting. Updates are below.",
  hidden: "Pending and History are hidden while Decide is on.",
  left: (count: number) => count === 0 ? "No decisions left" : `${decisionsCount(count)} left`,
} as const;
