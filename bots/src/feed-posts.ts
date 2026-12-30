// An owner inbox, separate from the shared Feed protocol. The sandbox can submit text for
// its own identity. Only the authenticated One control route can read, moderate or set policy.
import { randomBytes } from "node:crypto";
import { isRecord } from "./guards";
import { botIdFor, isBotKey, OWNER_DID } from "./owner";
import type { GrantStore } from "./secret-store";
import { hasRawSecret, TCAP_REPORT_FIELD_MAX_CHARS, type TcapReportCard } from "./tcap/index";

export const POST_TOOL = "submit_feed_post";
const TOPICS = ["meeting", "conversation", "article", "other"] as const;
type Topic = typeof TOPICS[number];
type Mode = "ask" | "auto" | "proactive" | "off";
export type FeedPolicy = Record<Topic, Mode | "direct">;
type Rule = { bot: string; topic: Topic; mode: Mode };
type Submission = { topic: Topic; title: string; body: string; intent: "post" | "suggest"; report?: TcapReportCard };
type Post = Submission & {
  id: string; bot: string; state: "pending" | "published"; createdAt: number; publishedAt: number | null;
};
type Inbox = { posts: Post[]; rules: Rule[] };

const validTopic = (value: unknown): value is Topic => TOPICS.some(t => t === value);
const validMode = (value: unknown): value is Mode => value === "ask" || value === "auto" || value === "proactive" || value === "off";
export function isFeedPolicy(value: unknown): value is FeedPolicy {
  return isRecord(value) && Object.keys(value).length === TOPICS.length &&
    TOPICS.every(t => value[t] === "direct" || validMode(value[t]));
}

/** Only fixed categories and modes may enter the supervisor's trusted line. */
export function feedPolicyHint(policy: FeedPolicy): string {
  const rules = TOPICS.map(topic => `${topic}=${policy[topic]}`).join(", ");
  return `[TinyCloud One: Private Feed submissions are available this turn via submit_feed_post. Current rules: ${rules}. Use these over past chat claims. Reading is separate. A capability question never submits a card.]\n`;
}

const validId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const validTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const clean = (s: string) => !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s);

function parseReportField(value: unknown): string | null {
  if (typeof value !== "string" || value.length > TCAP_REPORT_FIELD_MAX_CHARS * 4) return null;
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > TCAP_REPORT_FIELD_MAX_CHARS || !clean(trimmed.replaceAll("\n", ""))) return null;
  return trimmed;
}

function parseReport(value: unknown): TcapReportCard | null {
  if (!isRecord(value) || Object.keys(value).length !== 4) return null;
  const why = parseReportField(value.why);
  const found = parseReportField(value.found);
  const meaning = parseReportField(value.meaning);
  const nextStep = parseReportField(value.nextStep);
  if (!why || !found || !meaning || !nextStep) return null;
  return { why, found, meaning, nextStep };
}

const containsSecret = (value: string): boolean =>
  hasRawSecret(value) || hasRawSecret(value.replace(/\p{Cf}/gu, ""));

function submissionHasSecret(input: Submission): boolean {
  if (containsSecret(input.title) || containsSecret(input.body)) return true;
  if (!input.report) return false;
  return containsSecret(input.report.why)
    || containsSecret(input.report.found)
    || containsSecret(input.report.meaning)
    || containsSecret(input.report.nextStep);
}

function sameReport(a: TcapReportCard | undefined, b: TcapReportCard | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.why === b.why && a.found === b.found && a.meaning === b.meaning && a.nextStep === b.nextStep;
}

function submission(value: Record<string, unknown>): Submission | null {
  const { topic, title, body, intent } = value;
  if (!validTopic(topic) || (intent !== "post" && intent !== "suggest") ||
    typeof title !== "string" || title.length > 140 || !title.trim() || !clean(title) ||
    typeof body !== "string" || body.length > 3000 || !body.trim() || !clean(body.replaceAll("\n", ""))) return null;
  if (Object.hasOwn(value, "report")) {
    const report = parseReport(value.report);
    if (!report) return null;
    return { topic, title: title.trim(), body: body.trim(), intent, report };
  }
  return { topic, title: title.trim(), body: body.trim(), intent };
}

function validInbox(value: unknown): value is Inbox {
  return isRecord(value) && Array.isArray(value.rules) && value.rules.length <= 128 &&
    value.rules.every(r => isRecord(r) && typeof r.bot === "string" && isBotKey(r.bot) && validTopic(r.topic) && validMode(r.mode)) &&
    Array.isArray(value.posts) && value.posts.length <= 40 &&
    value.posts.every(p => isRecord(p) && validId(p.id) && typeof p.bot === "string" && isBotKey(p.bot) &&
      submission(p) && validTime(p.createdAt) && (p.state === "pending" ? p.publishedAt === null : p.state === "published" && validTime(p.publishedAt)));
}

const error = (status: number) => new Response(null, { status });
const modeFor = (box: Inbox, bot: string, topic: Topic) => box.rules.find(r => r.bot === bot && r.topic === topic)?.mode ?? "direct";

export class PrivateFeedPosts {
  readonly #owners = new Map<string, string>();
  readonly #boxes = new Map<string, Inbox>();
  readonly #failed = new Set<string>();
  #closed = false;

  constructor(private readonly store: GrantStore, owners: ReadonlySet<string>, private readonly now = Date.now) {
    for (const owner of owners) if (OWNER_DID.test(owner)) this.#owners.set(botIdFor(owner), owner);
    for (const { id, botId, record } of store.load()) {
      if (!this.#owners.has(id)) continue;
      if (id !== botId || !isRecord(record) || record.v !== 1 || !validInbox(record.box)) this.#failed.add(id);
      else this.#boxes.set(id, record.box);
    }
  }

  #box(id: string): Inbox | undefined {
    if (this.#closed || !this.#owners.has(id) || this.#failed.has(id)) return;
    let box = this.#boxes.get(id);
    if (!box) this.#boxes.set(id, box = { posts: [], rules: [] });
    return box;
  }

  #save(id: string, box: Inbox) {
    // All transitions are synchronous, from checking the live rule through durable commit.
    try {
      if (!box.posts.length && !box.rules.length) this.store.remove(id);
      else this.store.save(id, id, { v: 1, box });
      this.#boxes.set(id, box);
    } catch (error) {
      // A failed policy change must never leave the old automatic posting rule active.
      this.#failed.add(id);
      throw error;
    }
  }

  stop() { this.#closed = true; this.#boxes.clear(); }

  erase(owner: string) {
    const id = botIdFor(owner);
    this.#boxes.delete(id);
    this.#failed.add(id);
    this.store.remove(id);
    this.#failed.delete(id);
  }

  /** The control socket supplies the bot key. Match it to both the authenticated socket and the owner. */
  identifies(id: string, ownerId: string, bot: string) {
    const owner = this.#owners.get(ownerId);
    return owner !== undefined && isBotKey(bot) && botIdFor(owner, bot) === id;
  }

  policy(id: string, bot: string): FeedPolicy | undefined {
    const box = this.#box(id);
    if (!box) return;
    return {
      meeting: modeFor(box, bot, "meeting"), conversation: modeFor(box, bot, "conversation"),
      article: modeFor(box, bot, "article"), other: modeFor(box, bot, "other"),
    };
  }

  tool(id: string) {
    // OMP can cache tool definitions for the sandbox lifetime. Only the live turn carries invitations.
    if (!this.#box(id)) return;
    return {
      name: POST_TOOL,
      description: "Submit a plain-text card or structured 4-part report card (why, found, meaning, nextStep) to the owner's private TinyCloud One Feed. Use post for an owner's explicit request, suggest for an idea. The owner's posting rules apply. Report the returned state. This cannot approve actions, send anything externally, or read the Feed.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "intent", "title", "body"],
        properties: {
          topic: { type: "string", enum: TOPICS },
          intent: { type: "string", enum: ["post", "suggest"] },
          title: { type: "string", maxLength: 140 },
          body: { type: "string", maxLength: 3000 },
          report: {
            type: "object",
            additionalProperties: false,
            required: ["why", "found", "meaning", "nextStep"],
            properties: {
              why: { type: "string", maxLength: TCAP_REPORT_FIELD_MAX_CHARS },
              found: { type: "string", maxLength: TCAP_REPORT_FIELD_MAX_CHARS },
              meaning: { type: "string", maxLength: TCAP_REPORT_FIELD_MAX_CHARS },
              nextStep: { type: "string", maxLength: TCAP_REPORT_FIELD_MAX_CHARS },
            },
          },
        },
      },
    };
  }

  submit(id: string, bot: string, args: Record<string, unknown>): { state: Post["state"] } | { error: string } {
    const box = this.#box(id);
    if (!box || !isBotKey(bot)) return { error: "Private Feed posts are unavailable." };
    const expectedKeys = Object.hasOwn(args, "report") ? 5 : 4;
    const input = submission(args);
    if (!input || Object.keys(args).length !== expectedKeys) {
      return { error: "Use a topic, intent, short title, plain text body, and optional 4-part report only." };
    }
    if (submissionHasSecret(input)) {
      return { error: "Remove secrets or live approval links before submitting a private Feed card." };
    }
    const mode = modeFor(box, bot, input.topic);
    if (mode === "off") return { error: "The owner has turned off posts for this topic." };
    // A retry never changes the fate of a pending card, even if the owner just enabled automatic posting.
    const previous = box.posts.find(p =>
      p.bot === bot && p.topic === input.topic && p.title === input.title && p.body === input.body && sameReport(p.report, input.report),
    );
    if (previous?.state === "published" && input.intent === "suggest") {
      return { error: "This card is already in the private Feed. No suggestion was added." };
    }
    if (previous) return { state: previous.state };
    const direct = mode === "direct" || (mode === "auto" && input.intent === "post");
    if (box.posts.length >= 40 || (!direct && box.posts.filter(p => p.state === "pending").length >= 12)) {
      return { error: "The private Feed is full. Ask the owner to review or remove cards." };
    }
    const now = this.now();
    const card: Post = {
      ...input, bot, id: randomBytes(16).toString("hex"), createdAt: now,
      state: direct ? "published" : "pending", publishedAt: direct ? now : null,
    };
    try { this.#save(id, { ...box, posts: [card, ...box.posts] }); }
    catch { return { error: "Could not confirm the private Feed post." }; }
    return { state: card.state };
  }

  async control(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const match = /^\/feed-posts\/([^/]+)$/.exec(url.pathname);
    if (!match || url.search) return error(404);
    let owner: string;
    try { owner = decodeURIComponent(match[1]!); } catch { return error(400); }
    const id = botIdFor(owner);
    if (this.#owners.get(id) !== owner) return error(404);
    const before = this.#box(id);
    if (!before) return error(503);
    if (req.method === "PUT") {
      const command: unknown = await req.json().catch(() => null);
      // A late request cannot recreate erased state or overwrite a concurrent decision.
      if (this.#box(id) !== before) return error(409);
      if (!isRecord(command)) return error(400);
      const { action, bot, topic, mode } = command;
      let next: Inbox;
      if (action === "set_mode") {
        if (Object.keys(command).length !== 4 || typeof bot !== "string" || !isBotKey(bot) || !validTopic(topic) || !(mode === "direct" || validMode(mode))) return error(400);
        const rules = before.rules.filter(r => r.bot !== bot || r.topic !== topic);
        if (mode !== "direct") rules.push({ bot, topic, mode });
        if (rules.length > 128) return error(409);
        next = { ...before, rules };
      } else {
        if (Object.keys(command).length !== 2 || !validId(command.id) ||
            (action !== "approve" && action !== "dismiss" && action !== "remove")) return error(400);
        const card = before.posts.find(p => p.id === command.id);
        if (!card || card.state !== (action === "remove" ? "published" : "pending")) return error(409);
        const posts = before.posts.filter(p => p !== card);
        if (action === "approve") posts.unshift({ ...card, state: "published", publishedAt: this.now() });
        next = { ...before, posts };
      }
      try { this.#save(id, next); } catch { return error(503); }
    } else if (req.method !== "GET") return error(405);
    return Response.json(this.#box(id), { headers: { "cache-control": "no-store" } });
  }
}
