// Deterministic 1:1 person-name extraction from a linked calendar event's title when Google omits `attendees[].displayName`.
//
// Only strict 1:1 person patterns qualify ("Call with X", "… between A and B", "A <> B", "A and B"), and generic
// topic/company words are rejected so raw event titles never reach the naming model or appear as speaker suggestions.
import { CALENDAR_LINK_KEY, calendarLinkInviteeNames, calendarLinkState, CONNECTORS_SQL_DB_NAME, type CalendarLink } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { cleanSpeakerName } from "@/capture/library/speakerNames";
import { isPersonName } from "@/lib/meetingTitle";

import { flatText } from "./namingPrompt";

const NON_PERSON_WORDS = new Set([
  "sync", "team", "meeting", "call", "chat", "intro", "demo", "review", "standup", "weekly",
  "monthly", "daily", "catchup", "catch", "planning", "interview", "onboarding", "follow",
  "followup", "touchbase", "check", "checkin", "session", "workshop", "kickoff", "all", "hands",
  "product", "engineering", "design", "sales", "investor", "board", "hr", "ops", "finance",
  "min", "minute", "minutes", "hour", "quick", "brief", "coffee", "lunch", "dinner", "1:1", "1-1",
  "quarterly", "pricing", "project", "sprint", "retro", "kick-off", "status", "update", "updates",
]);

const NAME_PARTICLE = /^(?:van|von|de|du|da|di|la|le|el|al|del|der|den|ter|ten|dos|das)$/i;
const CAPITALIZED_WORD = /^\p{Lu}[\p{L}'’-]*$/u;

function titlePersonName(raw: string): string | null {
  const cleaned = cleanSpeakerName(raw.replace(/[()[\]]/g, " ").replace(/\s+/g, " ").trim());
  if (!cleaned || !isPersonName(cleaned)) return null;
  const words = cleaned.split(/\s+/);
  if (words.length === 0 || words.length > 4) return null;
  if (words.some((word) => NON_PERSON_WORDS.has(word.toLowerCase()))) return null;
  if (!words.every((word) => CAPITALIZED_WORD.test(word) || NAME_PARTICLE.test(word))) return null;
  // Reject all-caps acronyms or CamelCase brand names (e.g. "TinyCloud", "API").
  if (words.some((word) => /[\p{Ll}][\p{Lu}]/u.test(word) || (word.length >= 2 && word === word.toUpperCase()))) return null;
  return cleaned;
}

function matchesSelf(candidate: string, selfNames: readonly string[]): boolean {
  const target = flatText(candidate);
  if (!target) return false;
  const targetFirst = target.split(" ")[0] ?? "";
  return selfNames.some((self) => {
    const normalized = flatText(self);
    if (!normalized) return false;
    const selfFirst = normalized.split(" ")[0] ?? "";
    return normalized === target || (targetFirst !== "" && targetFirst === selfFirst);
  });
}

/** Own-side names known from the link's `self` invitee plus any extra names (e.g. `speaker_names["Me"]`). */
export function selfNamesFromLink(link: CalendarLink | null, extra: readonly string[] = []): string[] {
  const out: string[] = [];
  if (link) {
    for (const invitee of link.invitees) {
      if (invitee.self && invitee.name) out.push(invitee.name);
    }
  }
  for (const name of extra) {
    if (name) out.push(name);
  }
  return out;
}

const MEETING_WRAP = "(?:call|chat|meeting|intro|sync|coffee|1:1|1-1|catch[\\s-]?up)";
const LEADING_WRAP = new RegExp(`^(?:(?:quick|weekly|monthly)\\s+)?${MEETING_WRAP}(?:\\s*[:\\-–—]\\s*|\\s+)`, "i");
const TRAILING_WRAP = new RegExp(`(?:\\s*[:\\-–—]\\s*|\\s+)${MEETING_WRAP}$`, "i");
const PAIR_SPLIT = /^(.+?)\s*(?:<>|<->|\/|&|\band\b|\bx\b)\s*(.+?)$/i;

function stripMeetingWrap(title: string): string {
  return title.trim().replace(LEADING_WRAP, "").replace(TRAILING_WRAP, "").trim();
}

/** Two valid person names from a two-sided 1:1 title ("between A and B", "A <> B", "A and B"), or null. */
function twoSidedTitlePeople(title: string | undefined): [string, string] | null {
  if (!title) return null;
  const trimmed = title.trim();
  if (!trimmed) return null;
  const unwrapped = stripMeetingWrap(trimmed);
  const match = trimmed.match(/\bbetween\s+(.+?)\s+and\s+(.+?)$/i) ?? unwrapped.match(PAIR_SPLIT);
  if (!match) return null;
  const left = titlePersonName(match[1]!);
  const right = titlePersonName(match[2]!);
  if (!left || !right) return null;
  const leftFirst = flatText(left).split(" ")[0] ?? "";
  const rightFirst = flatText(right).split(" ")[0] ?? "";
  if (!leftFirst || !rightFirst || leftFirst === rightFirst) return null;
  return [left, right];
}

/**
 * Infers the calendar owner's own name from a set of 2-invitee calendar titles: the single person paired with at
 * least 2 distinct partners (and at least twice as many distinct partners as anyone else). Null when ambiguous.
 */
export function inferOwnerNameFromCalendarTitles(titles: readonly string[]): string | null {
  const partners = new Map<string, Set<string>>();
  const bestLabel = new Map<string, string>();
  for (const title of titles) {
    const pair = twoSidedTitlePeople(title);
    if (!pair) continue;
    const [left, right] = pair;
    const leftKey = flatText(left).split(" ")[0]!;
    const rightKey = flatText(right).split(" ")[0]!;
    let leftSet = partners.get(leftKey);
    if (!leftSet) { leftSet = new Set(); partners.set(leftKey, leftSet); }
    leftSet.add(rightKey);
    let rightSet = partners.get(rightKey);
    if (!rightSet) { rightSet = new Set(); partners.set(rightKey, rightSet); }
    rightSet.add(leftKey);
    if (!bestLabel.has(leftKey) || (left.includes(" ") && !bestLabel.get(leftKey)!.includes(" "))) bestLabel.set(leftKey, left);
    if (!bestLabel.has(rightKey) || (right.includes(" ") && !bestLabel.get(rightKey)!.includes(" "))) bestLabel.set(rightKey, right);
  }
  const ranked = [...partners.entries()]
    .map(([key, set]) => ({ key, count: set.size }))
    .sort((a, b) => b.count - a.count);
  const top = ranked[0];
  if (!top || top.count < 2) return null;
  const second = ranked[1];
  if (second && top.count < second.count * 2) return null;
  return bestLabel.get(top.key) ?? null;
}

/**
 * Extracts the single other person's name from a 1:1 calendar event title, or null when the title is not an explicit
 * 1:1 person pattern or cannot unambiguously separate self from the other person.
 */
export function extractOneOnOneTitleName(title: string | undefined, selfNames: readonly string[] = []): string | null {
  if (!title) return null;
  const trimmed = title.trim();
  if (!trimmed) return null;

  const withPerson = trimmed.match(/^(?:(?:\d+\s*min(?:ute)?s?\s+)?(?:quick\s+)?)?(?:call|chat|meeting|intro|sync|coffee|1:1|1-1|catch-?up)\s+with\s+(.+?)$/i);
  if (withPerson) {
    const person = titlePersonName(withPerson[1]!);
    if (person && !matchesSelf(person, selfNames)) return person;
  }

  const pair = twoSidedTitlePeople(trimmed);
  if (pair) {
    const others = pair.filter((name) => !matchesSelf(name, selfNames));
    if (others.length === 1) return others[0]!;
  }
  const split = stripMeetingWrap(trimmed).match(PAIR_SPLIT);
  if (split && selfNames.length > 0) {
    const [rawLeft, rawRight] = [split[1]!.trim(), split[2]!.trim()];
    const leftPerson = titlePersonName(rawLeft);
    const rightPerson = titlePersonName(rawRight);
    if (leftPerson && !matchesSelf(leftPerson, selfNames) && matchesSelf(rawRight, selfNames)) return leftPerson;
    if (rightPerson && !matchesSelf(rightPerson, selfNames) && matchesSelf(rawLeft, selfNames)) return rightPerson;
  }
  return null;
}

/**
 * Display names of people invited to a linked event, falling back on a 2-invitee (1:1) event whose other invitee has
 * no Google `displayName` to strictly extracted 1:1 person name(s) from the event title.
 */
export function calendarLinkPersonNames(link: CalendarLink | null, selfNames: readonly string[] = []): string[] {
  const names = calendarLinkInviteeNames(link);
  if (link === null || calendarLinkState(link) !== "linked" || link.attendees_omitted) return names;
  if (!link.invitees.some((invitee) => invitee.self)) return names;
  const others = link.invitees.filter((invitee) => !invitee.self && invitee.response !== "declined");
  if (others.length !== 1) return names;
  if (isPersonName(cleanSpeakerName(others[0]!.name))) return names;
  const resolvedSelf = selfNamesFromLink(link, selfNames);
  const fromTitle = extractOneOnOneTitleName(link.title, resolvedSelf);
  if (fromTitle) return [...names, fromTitle];
  // Even when self is unknown on a brand-new account, both person names on a two-sided 1:1 title are valid spellings for the model.
  const pair = twoSidedTitlePeople(link.title);
  return pair ? [...names, ...pair] : names;
}

const ownerNameCache = new WeakMap<object, Promise<string | null>>();

/**
 * Reads and caches the calendar owner's own name from their 2-invitee linked calendar titles (at most once per space
 * session). Returns null when the space has fewer than 2 distinct 1:1 partners or cannot be read.
 */
export function readCalendarOwnerName(space: Pick<TinyCloudWeb, "sql">): Promise<string | null> {
  const cached = ownerNameCache.get(space);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const result = await space.sql.db(CONNECTORS_SQL_DB_NAME).query(
        `SELECT DISTINCT json_extract(metadata, '$.${CALENDAR_LINK_KEY}.title') FROM connector_meeting
          WHERE json_valid(metadata)
            AND json_extract(metadata, '$.${CALENDAR_LINK_KEY}.event_id') IS NOT NULL
            AND json_array_length(metadata, '$.${CALENDAR_LINK_KEY}.invitees') = 2
          LIMIT 50`,
        [],
      );
      if (!result.ok) return null;
      const titles = (result.data.rows as unknown[][])
        .map((row) => row[0])
        .filter((title): title is string => typeof title === "string");
      return inferOwnerNameFromCalendarTitles(titles);
    } catch {
      return null;
    }
  })();
  ownerNameCache.set(space, pending);
  return pending;
}
