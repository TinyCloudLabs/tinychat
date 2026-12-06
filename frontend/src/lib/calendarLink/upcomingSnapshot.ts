// Rolling 48-hour upcoming Google Calendar snapshot persisted in the owner's TinyCloud KV space
// so the Adaptive Feed Curator can synthesize live "Today's meetings" schedule cards without
// needing direct Google OAuth access.
//
//   KV  {APP_ID}/calendar/upcoming  -> UpcomingCalendarSnapshot (JSON)
//
// Privacy: stores only event title, ISO start/end, attendee count (no email addresses), and a
// validated safe HTTPS video-call join link (never tokens or secret-bearing query strings).
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { APP_ID, parseCalendarInstant, type GoogleCalendarEvent } from "@tinyboilerplate/core";
import { findSecrets } from "@tinyboilerplate/core/feed/sitrep";
import { safeUrl } from "@/feed/feedData";
import { listCalendarLinkEvents, readCalendarLinkStatus, type CalendarLinkDeps } from "@/lib/connectors/googleCalendarLink";
import { scheduledSpace } from "@/lib/spaceQueue";

export const UPCOMING_CALENDAR_KV_KEY = `${APP_ID}/calendar/upcoming`;
export const UPCOMING_CALENDAR_SCHEMA = "xyz.tinycloud.exo.calendar.upcoming/v1";
export const UPCOMING_CALENDAR_WINDOW_HOURS = 48;
const RECENT_GRACE_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
const MAX_UPCOMING_EVENTS = 40;

export interface UpcomingCalendarEvent {
  id: string;
  title: string;
  /** ISO 8601 timestamp (or YYYY-MM-DD for all-day events). */
  start: string;
  end?: string;
  /** Validated safe https:// Meet/Zoom/video join link (no secrets). */
  joinUrl?: string;
  attendeeCount?: number;
  allDay?: boolean;
}

export interface UpcomingCalendarSnapshot {
  schema: typeof UPCOMING_CALENDAR_SCHEMA;
  updatedAt: string;
  windowHours: number;
  events: UpcomingCalendarEvent[];
}

function cleanJoinUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !safeUrl(trimmed) || findSecrets(trimmed).length > 0) return undefined;
  return trimmed;
}

function extractJoinUrl(event: GoogleCalendarEvent): string | undefined {
  const direct = cleanJoinUrl(event.hangoutLink);
  if (direct) return direct;
  const entryPoints = event.conferenceData?.entryPoints;
  if (Array.isArray(entryPoints)) {
    const video = entryPoints.find((ep) => ep?.entryPointType === "video" && cleanJoinUrl(ep.uri));
    if (video) return cleanJoinUrl(video.uri);
  }
  return undefined;
}

/**
 * Converts raw Google Calendar events into a clean, bounded, chronological 48h snapshot.
 * Drops cancelled events, events already finished before `nowMs - 15m`, and unsafe links.
 */
export function toUpcomingCalendarSnapshot(
  rawEvents: readonly GoogleCalendarEvent[],
  nowMs: number,
  windowHours = UPCOMING_CALENDAR_WINDOW_HOURS,
): UpcomingCalendarSnapshot {
  const horizonEnd = nowMs + windowHours * HOUR_MS;
  const recentFloor = nowMs - RECENT_GRACE_MS;
  const items: { sortMs: number; event: UpcomingCalendarEvent }[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawEvents) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.status === "cancelled") continue;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
    if (!id || seenIds.has(id)) continue;

    const startDt = typeof raw.start?.dateTime === "string" ? raw.start.dateTime.trim() : "";
    const endDt = typeof raw.end?.dateTime === "string" ? raw.end.dateTime.trim() : "";
    const startDate = typeof raw.start?.date === "string" ? raw.start.date.trim() : "";
    const endDate = typeof raw.end?.date === "string" ? raw.end.date.trim() : "";

    let startMs: number;
    let endMs: number;
    let allDay = false;
    let start: string;
    let end: string | undefined;

    if (startDt) {
      startMs = parseCalendarInstant(startDt);
      endMs = endDt ? parseCalendarInstant(endDt) : startMs;
      start = startDt;
      if (endDt && Number.isFinite(endMs)) end = endDt;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      allDay = true;
      startMs = Date.parse(`${startDate}T00:00:00Z`);
      endMs = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? Date.parse(`${endDate}T00:00:00Z`) : startMs + 24 * HOUR_MS;
      start = startDate;
      if (endDate) end = endDate;
    } else {
      continue;
    }

    if (!Number.isFinite(startMs) || startMs > horizonEnd) continue;
    if (Number.isFinite(endMs) ? endMs < recentFloor : startMs < recentFloor) continue;

    seenIds.add(id);
    const title = (typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : "Untitled meeting").slice(0, 140);
    const joinUrl = extractJoinUrl(raw);
    const attendeeCount = Array.isArray(raw.attendees) && raw.attendees.length > 0 ? raw.attendees.length : undefined;

    items.push({
      sortMs: startMs,
      event: {
        id,
        title,
        start,
        ...(end ? { end } : {}),
        ...(joinUrl ? { joinUrl } : {}),
        ...(attendeeCount !== undefined ? { attendeeCount } : {}),
        ...(allDay ? { allDay: true } : {}),
      },
    });
  }

  items.sort((a, b) => a.sortMs - b.sortMs || a.event.id.localeCompare(b.event.id));

  return {
    schema: UPCOMING_CALENDAR_SCHEMA,
    updatedAt: new Date(nowMs).toISOString(),
    windowHours,
    events: items.slice(0, MAX_UPCOMING_EVENTS).map((x) => x.event),
  };
}

/** Validates an untrusted stored KV payload into an `UpcomingCalendarSnapshot`, or `null` if malformed. */
export function parseUpcomingCalendarSnapshot(raw: unknown): UpcomingCalendarSnapshot | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (obj.schema !== UPCOMING_CALENDAR_SCHEMA) return null;
  if (typeof obj.updatedAt !== "string" || !Number.isFinite(Date.parse(obj.updatedAt))) return null;
  if (typeof obj.windowHours !== "number" || !Number.isFinite(obj.windowHours) || obj.windowHours <= 0) return null;
  if (!Array.isArray(obj.events)) return null;

  const events: UpcomingCalendarEvent[] = [];
  for (const item of obj.events.slice(0, MAX_UPCOMING_EVENTS)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id.trim() || typeof e.title !== "string" || !e.title.trim() || typeof e.start !== "string" || !e.start.trim()) {
      continue;
    }
    const joinUrl = cleanJoinUrl(e.joinUrl);
    events.push({
      id: e.id.trim(),
      title: e.title.trim().slice(0, 140),
      start: e.start.trim(),
      ...(typeof e.end === "string" && e.end.trim() ? { end: e.end.trim() } : {}),
      ...(joinUrl ? { joinUrl } : {}),
      ...(typeof e.attendeeCount === "number" && Number.isInteger(e.attendeeCount) && e.attendeeCount > 0 ? { attendeeCount: e.attendeeCount } : {}),
      ...(e.allDay === true ? { allDay: true } : {}),
    });
  }

  return {
    schema: UPCOMING_CALENDAR_SCHEMA,
    updatedAt: obj.updatedAt,
    windowHours: obj.windowHours,
    events,
  };
}

/**
 * Fetches the next 48 hours of Google Calendar events (when Calendar Linking is connected)
 * and persists the sanitized snapshot into TinyCloud KV at `{APP_ID}/calendar/upcoming`.
 * Returns `null` quietly when disconnected, locked, or offline.
 */
export async function syncUpcomingCalendarSnapshot(
  deps: CalendarLinkDeps,
  options?: { nowMs?: number; windowHours?: number; signal?: AbortSignal },
): Promise<UpcomingCalendarSnapshot | null> {
  const nowMs = options?.nowMs ?? Date.now();
  const windowHours = options?.windowHours ?? UPCOMING_CALENDAR_WINDOW_HOURS;
  try {
    const status = await readCalendarLinkStatus(deps.tcw);
    if (status.state !== "connected") return null;

    const listed = await listCalendarLinkEvents(
      deps,
      { timeMin: nowMs - RECENT_GRACE_MS, timeMax: nowMs + windowHours * HOUR_MS },
      { signal: options?.signal, maxPages: 4 },
    );
    if (!listed.ok) return null;

    const snapshot = toUpcomingCalendarSnapshot(listed.data.events, nowMs, windowHours);
    const space = scheduledSpace(deps.tcw);
    const put = await space.kv.put(UPCOMING_CALENDAR_KV_KEY, JSON.stringify(snapshot));
    if (!put.ok) return null;
    return snapshot;
  } catch {
    return null;
  }
}

/** Loads and validates the stored 48-hour upcoming calendar snapshot, or `null` if absent/corrupt. */
export async function loadUpcomingCalendarSnapshot(tcw: TinyCloudWeb): Promise<UpcomingCalendarSnapshot | null> {
  try {
    const res = await scheduledSpace(tcw).kv.get(UPCOMING_CALENDAR_KV_KEY);
    if (!res.ok) return null;
    return parseUpcomingCalendarSnapshot(res.data.data);
  } catch {
    return null;
  }
}
