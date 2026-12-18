// The private gateway is a separate image. Validate both directions at One's boundary.
import { z } from "zod";

/** Opt in to the mixed Feed / Meetings list on both reads and changes. */
export const feedTaskAcceptV2 = "application/vnd.tinycloud.feed-tasks.v2+json";

const id = z.string().regex(/^[a-f0-9]{32}$/);
const instant = z.number().int().positive().max(8_640_000_000_000_000);
export const scheduledMeetingQuery = z.string().trim().min(2).max(80).refine(text => !/[\p{Cc}]/u.test(text));
const schedule = z.object({
  id,
  prompt: z.string().trim().min(1).max(240).refine(text => !/[\p{Cc}]/u.test(text)),
  // Only an explicit topic on creation selects Meetings. An omitted topic always means Feed summaries.
  meetingQuery: scheduledMeetingQuery.optional(),
  cadence: z.enum(["once", "daily", "weekdays"]),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  zone: z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/).refine(zone => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
  }),
}).strict();

export const feedTaskCommand = z.union([
  schedule.extend({ action: z.literal("create") }),
  z.object({ id, action: z.enum(["pause", "resume", "remove"]) }).strict(),
]).refine(command => new TextEncoder().encode(JSON.stringify(command)).length <= 512);

export const feedTasksView = z.object({
  tasks: z.array(schedule.extend({
    nextAt: instant.nullable(),
    state: z.enum(["scheduled", "running", "retrying", "paused", "access", "failed", "done"]),
    result: z.object({ text: z.string().min(1).max(4000), at: instant }).strict().nullable(),
  })).max(5),
}).strict();

export type FeedTaskCommand = z.infer<typeof feedTaskCommand>;
export type FeedTasksView = z.infer<typeof feedTasksView>;
