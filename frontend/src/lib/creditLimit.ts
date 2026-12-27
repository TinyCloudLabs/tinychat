import type { BillingPlan } from "./billingApi";

export interface CreditLimitContext {
  /** ISO reset time for the account's usage window. */
  resetsAt: string | null;
}

export const OUT_OF_CREDITS = "You've used all your credits, so this message got no reply.";
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_MS = 86_400_000;

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** A reset in the person's time zone, or no prediction for a missing or past reset. */
export function formatResetTime(resetsAt: string | null | undefined, now: number): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const date = new Date(at);
  const today = new Date(now);
  // Compare local calendar dates, not the elapsed hours across a daylight-saving change.
  const days = (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) -
    Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY_MS;
  const day = days === 0 ? "today" : days === 1 ? "tomorrow" : days < 7 ? WEEKDAYS[date.getDay()] : `on ${dateFormat.format(date)}`;
  return `${day} at ${clockFormat.format(date)}`;
}

export function outOfCreditsMessage(context: CreditLimitContext, now: number, noCreditsUsed = false): string {
  const base = noCreditsUsed ? "You've used all your credits, so this message got no reply and used no credits." : OUT_OF_CREDITS;
  const when = formatResetTime(context.resetsAt, now);
  return when ? `${base} You'll get new ones ${when}.` : base;
}

/** Normalise for comparison only. Calendar-month allowances use the current UTC month's actual length. */
export function creditsPerDay(credits: number, window: BillingPlan["period_anchor"], now = Date.now()): number {
  switch (window) {
    case "utc_day": return credits;
    case "anchored_week": return credits / 7;
    case "calendar_month": {
      const date = new Date(now);
      return credits / new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    }
  }
}
