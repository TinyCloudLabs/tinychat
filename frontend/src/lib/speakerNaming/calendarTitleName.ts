// Deterministic 1:1 person-name extraction from a linked calendar event's title when Google omits `attendees[].displayName`.
//
// Only strict 1:1 person patterns qualify ("Call with X", "… between A and B", "A <> B", "A and B"), and generic
// topic/company words are rejected so raw event titles never reach the naming model or appear as speaker suggestions.
import { calendarLinkInviteeNames, calendarLinkState, type CalendarLink } from "@tinyboilerplate/core";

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

/**
 * Extracts the single other person's name from a 1:1 calendar event title, or null when the title is not an explicit
 * 1:1 person pattern or cannot unambiguously separate self from the other person.
 */
export function extractOneOnOneTitleName(title: string | undefined, selfNames: readonly string[] = []): string | null {
  if (!title) return null;
  const trimmed = title.trim();
  if (!trimmed) return null;

  const between = trimmed.match(/\bbetween\s+(.+?)\s+and\s+(.+?)$/i);
  if (between) {
    const people = [between[1]!, between[2]!].map(titlePersonName).filter((name): name is string => name !== null);
    if (people.length === 2) {
      const others = people.filter((name) => !matchesSelf(name, selfNames));
      if (others.length === 1) return others[0]!;
    }
  }

  const withPerson = trimmed.match(/^(?:(?:\d+\s*min(?:ute)?s?\s+)?(?:quick\s+)?)?(?:call|chat|meeting|intro|sync|coffee|1:1|1-1|catch-?up)\s+with\s+(.+?)$/i);
  if (withPerson) {
    const person = titlePersonName(withPerson[1]!);
    if (person && !matchesSelf(person, selfNames)) return person;
  }

  const pair = trimmed.match(/^(.+?)\s*(?:<>|<->|\/|&|\band\b|\bx\b)\s*(.+?)$/i);
  if (pair) {
    const people = [pair[1]!, pair[2]!].map(titlePersonName).filter((name): name is string => name !== null);
    if (people.length === 2) {
      const others = people.filter((name) => !matchesSelf(name, selfNames));
      if (others.length === 1) return others[0]!;
    }
  }
  return null;
}

/**
 * Display names of people invited to a linked event, falling back on a 2-invitee (1:1) event whose other invitee has
 * no Google `displayName` to a strictly extracted 1:1 person name from the event title.
 */
export function calendarLinkPersonNames(link: CalendarLink | null, selfNames: readonly string[] = []): string[] {
  const names = calendarLinkInviteeNames(link);
  if (link === null || calendarLinkState(link) !== "linked" || link.attendees_omitted) return names;
  if (!link.invitees.some((invitee) => invitee.self)) return names;
  const others = link.invitees.filter((invitee) => !invitee.self && invitee.response !== "declined");
  if (others.length !== 1) return names;
  if (isPersonName(cleanSpeakerName(others[0]!.name))) return names;
  const fromTitle = extractOneOnOneTitleName(link.title, selfNamesFromLink(link, selfNames));
  return fromTitle ? [...names, fromTitle] : names;
}
