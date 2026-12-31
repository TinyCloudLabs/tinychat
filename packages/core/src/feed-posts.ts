import { z } from "zod";
import { TCAP_REPORT_FIELD_MAX_CHARS } from "./tcap/index.js";

/** Opt in to structured report cards on both reads and changes. */
export const feedPostsAcceptV2 = "application/vnd.tinycloud.feed-posts.v2+json";

// Owner controls only. Agent submissions enter at the private gateway, never through this endpoint.
const id = z.string().regex(/^[0-9a-f]{32}$/);
const bot = z.union([z.literal("main"), id]);
const topic = z.enum(["meeting", "conversation", "article", "other"]);
const mode = z.enum(["off", "ask", "auto", "proactive"]);
const rule = z.object({ bot, topic, mode }).strict();
const at = z.number().int().positive().max(8_640_000_000_000_000);
const cleanReportText = (value: string): boolean => !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value.replaceAll("\n", ""));
const reportField = z.string().min(1).max(TCAP_REPORT_FIELD_MAX_CHARS * 4).refine(value => {
  const trimmed = value.trim();
  return trimmed.length > 0 && [...trimmed].length <= TCAP_REPORT_FIELD_MAX_CHARS && cleanReportText(trimmed);
});
const report = z.object({
  why: reportField,
  found: reportField,
  meaning: reportField,
  nextStep: reportField,
}).strict();
const post = z.object({
  id, bot, topic, title: z.string().min(1).max(140), body: z.string().min(1).max(3000),
  createdAt: at, state: z.enum(["pending", "published"]),
  intent: z.enum(["post", "suggest"]), publishedAt: at.nullable(),
  report: report.optional(),
}).strict().refine(value => (value.state === "pending") === (value.publishedAt === null));

export const feedPostCommand = z.union([
  // "direct" clears an override. The stored rule and response formats stay compatible.
  rule.extend({ action: z.literal("set_mode"), mode: z.union([mode, z.literal("direct")]) }),
  z.object({ action: z.enum(["approve", "dismiss", "remove"]), id }).strict(),
]);
export const feedPostsView = z.object({
  posts: z.array(post).max(40),
  rules: z.array(rule).max(128),
}).strict();
export type FeedPostCommand = z.infer<typeof feedPostCommand>;
export type FeedPostsView = z.infer<typeof feedPostsView>;
