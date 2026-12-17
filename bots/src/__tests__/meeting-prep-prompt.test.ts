import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MeetingDesk, READ_ERRORS } from "../meeting-reads";
import { MEETING_TOOL_NAMES } from "../meeting-tools";

const prompt = readFileSync(join(import.meta.dir, "../../sandbox/prompts/main.md"), "utf8");
const meetings = prompt.split("\n## Meetings\n")[1]?.split("\n## ")[0] ?? "";

describe("Main's meeting prep instructions", () => {
  test("a return visit in a prep conversation starts a private brief, a passing mention does not", () => {
    expect(meetings).toMatch(/prep conversation.*meeting again.*brief here/i);
    expect(meetings).toMatch(/repeat meeting.*offer to check prior calls/i);
    expect(meetings).toMatch(/keep the brief here unless.*private Feed.*suggestions.*direct/i);
    expect(meetings).toMatch(/passing mention.*no lookup/i);
    expect(meetings).toMatch(/prep alone.*no web search, sharing, Feed post or schedule/i);
    expect(prompt).toMatch(/never claim to have checked their calendar/i);
  });

  test("resolve people before reading and search related team calls by topic without requiring the same attendee", () => {
    expect(meetings).toMatch(/tinycloud_find_meetings.*participant.*attended together.*ambiguous.*ask.*before reading/i);
    expect(meetings).toMatch(/tinycloud_read_meeting.*direct follow-up/i);
    expect(meetings).toMatch(/tinycloud_search_transcripts.*specific topic.*team calls.*dropping the participant filter/i);
    expect(meetings).toMatch(/tinycloud_list_meeting_actions only.*across meetings or a date range/i);
  });

  test("distinguish sourced commitments from hypotheses and flag gaps", () => {
    expect(meetings).toMatch(/name and date.*exact citation.*each claim/i);
    expect(meetings).toMatch(/labels can repeat.*title and date/i);
    expect(meetings).toMatch(/separate.*attendees agreed.*team hypotheses/i);
    expect(meetings).toMatch(/missing, partial or conflicting.*uncertain/i);
  });

  test("the prompt names the available meeting routes even when a lookup would need permission", async () => {
    const desk = new MeetingDesk({ backendOrigin: "https://api.test", backendCallSecret: undefined });
    const bot = "a".repeat(64);
    const routes = new Set(desk.mainTools(bot).map(tool => tool.name));
    const named = new Set(meetings.match(/\btinycloud_[a-z_]+/g));
    expect(named).toEqual(new Set(MEETING_TOOL_NAMES));
    for (const name of named) expect(routes.has(name)).toBe(true);
    const result = await desk.call(bot, "tinycloud_find_meetings", { title: "Test workshop" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(READ_ERRORS.off);
    expect(desk.held(bot)).toBe(false);
    expect(meetings).toMatch(/off or expired.*ask once.*stop/i);
  });
});
