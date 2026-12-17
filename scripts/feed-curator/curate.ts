#!/usr/bin/env bun
/**
 * TinyCloud One — Live Adaptive Feed Curator Runner (Phase 2)
 *
 * Reads the owner's live TinyCloud sources (`feed_policy`, Gene Keys profile + book keys,
 * connected feed agent outputs, and recent meetings), synthesizes validated Adaptive Feed
 * cards (`carousel` via concise `payload.dsl`, `digest`, and evening `timer`), validates
 * every payload with `validateAdaptivePayload`, and outputs a dry-run preview (default)
 * or publishes when `--publish` is explicitly passed.
 *
 * Usage:
 *   bun scripts/feed-curator/curate.ts --profile feed-discovery --dry-run
 *   bun scripts/feed-curator/curate.ts --profile feed-discovery --person sam --out /tmp/curated.json
 *   bun scripts/feed-curator/curate.ts --profile feed-discovery --publish
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HEALTH_RECORD_SCHEMA,
  healthDailyKvPrefix,
  healthSpaceIdFromContext,
  ownerDidFromHealthSpace,
  validateHealthKeyEnvelope,
} from "../../frontend/src/lib/health/healthStore";
export { healthSpaceIdFromContext, ownerDidFromHealthSpace };
import {
  adaptiveCardBuilder,
  compileCardDsl,
  compileFeedPromptLocal,
  parseFeedPolicy,
  STARTER_FEED_PROMPTS,
  validateAdaptivePayload,
  type FeedPolicyV1,
} from "../../frontend/src/feed/adaptive/index";

interface CliOptions {
  profile: string;
  person: string;
  sphere?: string;
  publish: boolean;
  outFile?: string;
  sourceId: string;
}

interface FeedAgentRow {
  agentId: string;
  label: string;
  outputResource: string;
}

interface RawFeedCard {
  cardId: string;
  revision: number;
  issuanceId: string;
  kind: string;
  needsResponse?: boolean;
  title: string;
  body?: string;
  urgency?: number;
  createdAt: string;
  payload?: Record<string, unknown>;
}

interface GeneKeysSphere {
  person: string;
  sequence: string;
  sphere: string;
  key: number;
  line: number;
  shadow: string;
  gift: string;
  siddhi: string;
  repressive_nature?: string;
  reactive_nature?: string;
  key_record?: string;
  reading?: string;
}

interface GeneKeysBookEntry {
  key: number;
  title: string;
  shadow: string;
  gift: string;
  siddhi: string;
  programming_partner?: number;
  codon_ring?: string;
  body_md?: string;
}

interface RecentMeeting {
  title: string;
  startedAt: string;
  source: string;
  summary?: string;
}

export interface UpcomingMeetingItem {
  id: string;
  title: string;
  start: string;
  end?: string;
  joinUrl?: string;
  attendeeCount?: number;
  allDay?: boolean;
}

export interface HealthDailySnapshot {
  date: string;
  sleepMinutes?: number | null;
  coreSleepMinutes?: number | null;
  deepSleepMinutes?: number | null;
  remSleepMinutes?: number | null;
  hrvMs?: number | null;
  restingHeartRateBpm?: number | null;
  steps?: number | null;
}

export interface SynthesizedFeedCard {
  cardId: string;
  revision: number;
  issuanceId: string;
  kind: "update";
  needsResponse: false;
  title: string;
  body: string;
  urgency: number;
  createdAt: string;
  payload: Record<string, unknown>;
}

const CALM_TWILIGHT_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/0.jpg";
const CALM_ARCHES_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg";
const CALM_SUNRISE_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/3.jpg";
const CALM_WATER_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/4.jpg";

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    profile: "feed-discovery",
    person: "sam",
    publish: false,
    sourceId: "curator",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i]!;
    else if (arg === "--person" && argv[i + 1]) opts.person = argv[++i]!.toLowerCase();
    else if (arg === "--sphere" && argv[i + 1]) opts.sphere = argv[++i]!;
    else if (arg === "--out" && argv[i + 1]) opts.outFile = argv[++i]!;
    else if (arg === "--source-id" && argv[i + 1]) opts.sourceId = argv[++i]!;
    else if (arg === "--publish") opts.publish = true;
    else if (arg === "--dry-run") opts.publish = false;
  }
  return opts;
}

function resolveTinyCloudBin(): string {
  const envBin = process.env.TC_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const localShare = join(homedir(), ".local/share/tinycloud/cli/node_modules/.bin/tinycloud");
  if (existsSync(localShare)) return localShare;
  return "tinycloud";
}

function runTcJson<T>(tcBin: string, profile: string, args: string[]): T {
  const stdout = execFileSync(tcBin, ["--profile", profile, ...args, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  });
  const trimmed = stdout.trim();
  const start = trimmed.indexOf("{");
  const jsonText = start >= 0 ? trimmed.slice(start) : trimmed;
  return JSON.parse(jsonText) as T;
}

function tryTcJson<T>(tcBin: string, profile: string, args: string[]): T | null {
  try {
    return runTcJson<T>(tcBin, profile, args);
  } catch {
    return null;
  }
}

function sqlQuery(
  tcBin: string,
  profile: string,
  space: string,
  db: string,
  sql: string,
  params?: unknown[],
): { columns: string[]; rows: unknown[][] } | null {
  const args = ["sql", "query", sql, "--space", space, "--db", db];
  if (params && params.length > 0) {
    args.push("--params", JSON.stringify(params));
  }
  return tryTcJson<{ columns: string[]; rows: unknown[][] }>(tcBin, profile, args);
}

function sqlExecute(
  tcBin: string,
  profile: string,
  space: string,
  db: string,
  sql: string,
  params?: unknown[],
): Record<string, unknown> {
  const args = ["sql", "execute", sql, "--space", space, "--db", db];
  if (params && params.length > 0) {
    args.push("--params", JSON.stringify(params));
  }
  return runTcJson<Record<string, unknown>>(tcBin, profile, args);
}

function dslQuote(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/"/g, "'").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function extractBookPassage(bodyMd: string | undefined, gift: string): string {
  if (!bodyMd) return "";
  const paragraphs = bodyMd
    .split(/\n{2,}/)
    .map((p) => p.replace(/[#*_`\[\]!()]/g, "").replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 90 && p.length < 480 && !p.startsWith("assets/"));
  const giftHit = paragraphs.find((p) => p.toLowerCase().includes(gift.toLowerCase()));
  return clip(giftHit ?? paragraphs[0] ?? "", 260);
}

function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  return Math.floor((date.getTime() - start) / 86_400_000);
}

export function synthesizeGeneKeysCarouselCard(
  sphere: GeneKeysSphere,
  book: GeneKeysBookEntry | null,
  meetings: readonly RecentMeeting[],
  dateStamp: string,
  nowIso: string,
): SynthesizedFeedCard {
  const title = `Gene Keys · Key ${sphere.key}.${sphere.line} (${sphere.sphere})`;
  const spectrum = `${sphere.shadow} -> ${sphere.gift} -> ${sphere.siddhi}`;
  const headline = book?.title
    ? `${book.title}: moving from ${sphere.shadow} to ${sphere.gift}`
    : `Contemplating ${sphere.gift} in your ${sphere.sphere}`;
  const reading = clip(sphere.reading || `Notice where ${sphere.shadow} tightens today and invite ${sphere.gift}.`, 260);
  const bookQuote = extractBookPassage(book?.body_md, sphere.gift) || reading;

  const pointLines: string[] = [];
  if (sphere.repressive_nature || sphere.reactive_nature) {
    pointLines.push(
      `    1. "Watch the Shadow polarity" | Repressive: ${dslQuote(sphere.repressive_nature || sphere.shadow)}. Reactive: ${dslQuote(sphere.reactive_nature || sphere.shadow)}.`,
    );
  } else {
    pointLines.push(
      `    1. "Notice ${dslQuote(sphere.shadow)}" | Pause before reacting when tension surfaces today.`,
    );
  }
  pointLines.push(
    `    2. "Practice ${dslQuote(sphere.gift)}" | ${dslQuote(clip(reading, 150))}`,
  );
  if (meetings.length > 0) {
    const recentTitles = meetings.slice(0, 2).map((m) => clip(m.title, 48)).join(" & ");
    pointLines.push(
      `    3. "Carry it into conversation" | Bring ${dslQuote(sphere.gift)} into follow-ups from ${dslQuote(recentTitles)}.`,
    );
  } else {
    pointLines.push(
      `    3. "Rest in ${dslQuote(sphere.siddhi)}" | End the day by letting go of anything you tried to force.`,
    );
  }

  const dsl = [
    "@window morning workday evening",
    "@topic gene-keys",
    "@slot reflection",
    `@dedupe gene-keys:${dateStamp}`,
    "",
    `carousel "Gene Keys · Key ${sphere.key}.${sphere.line}" read="2 min" aspect=4:5`,
    `  cover "${dslQuote(clip(headline, 110))}" image="${CALM_TWILIGHT_IMAGE}" alt="Misty twilight horizon in calm indigo light" spectrum="${dslQuote(spectrum)}" subtitle="${dslQuote(`${sphere.sequence} Sequence · ${sphere.sphere}`)}"`,
    `  figure "${dslQuote(clip(`${sphere.gift} bridges ${sphere.shadow} into ${sphere.siddhi}`, 110))}" image="${CALM_ARCHES_IMAGE}" alt="Quiet morning light across pale stone arches" source="${dslQuote(`Gene Key ${sphere.key}${book?.codon_ring ? ` · ${book.codon_ring}` : ""}`)}" badge="Key ${sphere.key}.${sphere.line}"`,
    `  points "Bringing Key ${sphere.key}.${sphere.line} into today" kicker="${dslQuote(sphere.sphere)}"`,
    ...pointLines,
    `  quote "${dslQuote(bookQuote)}" note="${dslQuote(clip(reading, 220))}" footer="Key ${sphere.key}.${sphere.line} · ${dslQuote(sphere.siddhi)}" discuss="${dslQuote(`Help me contemplate Gene Key ${sphere.key}.${sphere.line} (${sphere.shadow} -> ${sphere.gift} -> ${sphere.siddhi}) for my ${sphere.sphere} sphere today.`)}"`,
  ].join("\n");

  const compiled = compileCardDsl(dsl);
  if (compiled.diagnostics.length > 0 || compiled.rawBlocks.length === 0) {
    throw new Error(`Gene Keys DSL compile failed: ${JSON.stringify(compiled.diagnostics)}`);
  }

  const payload: Record<string, unknown> = {
    priority: 3,
    dsl,
    ...(compiled.display ? { display: compiled.display } : {}),
    blocks: compiled.rawBlocks,
  };

  return {
    cardId: `curator-gene-keys-${dateStamp}`,
    revision: 1,
    issuanceId: `curator-gene-keys-${dateStamp}-r1`,
    kind: "update",
    needsResponse: false,
    title,
    body: "",
    urgency: 1,
    createdAt: nowIso,
    payload,
  };
}

export function synthesizeOvernightDigestCard(
  agentSummaries: ReadonlyArray<{
    agent: string;
    summary: string;
    status: "ok" | "needs_you" | "warn";
    detail?: string;
  }>,
  dateStamp: string,
  nowIso: string,
): SynthesizedFeedCard | null {
  if (agentSummaries.length === 0) return null;
  const builder = adaptiveCardBuilder()
    .windows("morning", "workday")
    .topic("overnight")
    .slot("overnight")
    .dedupe(`overnight-digest:${dateStamp}`)
    .digest({
      title: "Overnight from your agents",
      items: agentSummaries.slice(0, 8).map((item) => ({
        agent: item.agent,
        summary: item.summary,
        status: item.status,
        ...(item.detail ? { detail: item.detail } : {}),
      })),
    });
  const built = builder.build();
  const payload: Record<string, unknown> = {
    priority: 3,
    ...built,
  };

  return {
    cardId: `curator-overnight-${dateStamp}`,
    revision: 1,
    issuanceId: `curator-overnight-${dateStamp}-r1`,
    kind: "update",
    needsResponse: false,
    title: "Overnight from your agents",
    body: "",
    urgency: 1,
    createdAt: nowIso,
    payload,
  };
}

export function synthesizeScheduleCard(
  events: readonly UpcomingMeetingItem[],
  dateStamp: string,
  nowIso: string,
): SynthesizedFeedCard | null {
  if (events.length === 0) return null;
  const items = events.slice(0, 8).map((ev) => {
    const startMs = Date.parse(ev.start);
    const endMs = ev.end ? Date.parse(ev.end) : NaN;
    const durMin = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 60_000)
      : undefined;
    const metaParts = [
      "Calendar",
      durMin ? `${durMin}m` : undefined,
      ev.attendeeCount && ev.attendeeCount > 1 ? `${ev.attendeeCount} people` : undefined,
      ev.joinUrl ? "Video" : undefined,
    ].filter(Boolean);

    return {
      start: ev.start,
      ...(ev.end ? { end: ev.end } : {}),
      title: ev.title,
      ...(metaParts.length ? { meta: metaParts.join(" · ") } : {}),
      ...(ev.joinUrl ? { joinUrl: ev.joinUrl } : {}),
    };
  });

  const built = adaptiveCardBuilder()
    .windows("morning", "workday")
    .topic("meetings")
    .slot("meetings")
    .dedupe(`meetings:${dateStamp}`)
    .schedule({
      title: "Today's meetings",
      items,
    })
    .build();

  return {
    cardId: `curator-meetings-${dateStamp}`,
    revision: 1,
    issuanceId: `curator-meetings-${dateStamp}-r1`,
    kind: "update",
    needsResponse: false,
    title: "Today's meetings",
    body: "",
    urgency: 1,
    createdAt: nowIso,
    payload: { priority: 2, ...built },
  };
}

function formatHoursMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

export function synthesizeHealthMetricsCard(
  days: readonly HealthDailySnapshot[],
  dateStamp: string,
  nowIso: string,
): SynthesizedFeedCard | null {
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const latest = ordered[ordered.length - 1];
  if (!latest) return null;

  const sleepSeries = ordered.map((d) => d.sleepMinutes).filter((v): v is number => typeof v === "number" && v > 0);
  const hrvSeries = ordered.map((d) => d.hrvMs).filter((v): v is number => typeof v === "number" && v > 0);
  const rhrSeries = ordered.map((d) => d.restingHeartRateBpm).filter((v): v is number => typeof v === "number" && v > 0);
  const stepsSeries = ordered.map((d) => d.steps).filter((v): v is number => typeof v === "number" && v >= 0);

  const items: Array<{ label: string; value: string; delta?: string; tone?: "good" | "warn" | "neutral"; sparkline?: number[] }> = [];

  if (typeof latest.sleepMinutes === "number" && latest.sleepMinutes > 0) {
    const avgSleep = sleepSeries.length > 1
      ? sleepSeries.slice(0, -1).reduce((a, b) => a + b, 0) / (sleepSeries.length - 1)
      : latest.sleepMinutes;
    const diffMin = Math.round(latest.sleepMinutes - avgSleep);
    items.push({
      label: "Sleep",
      value: formatHoursMinutes(latest.sleepMinutes),
      ...(sleepSeries.length > 1 ? { delta: `${diffMin >= 0 ? "+" : ""}${diffMin}m vs ${sleepSeries.length - 1}d` } : {}),
      tone: latest.sleepMinutes >= 420 ? "good" : latest.sleepMinutes >= 360 ? "neutral" : "warn",
      ...(sleepSeries.length >= 2 ? { sparkline: sleepSeries.map((m) => Math.round((m / 60) * 10) / 10) } : {}),
    });
  }

  if (typeof latest.hrvMs === "number" && latest.hrvMs > 0) {
    const avgHrv = hrvSeries.length > 1
      ? hrvSeries.slice(0, -1).reduce((a, b) => a + b, 0) / (hrvSeries.length - 1)
      : latest.hrvMs;
    const diffHrv = Math.round(latest.hrvMs - avgHrv);
    items.push({
      label: "HRV",
      value: `${Math.round(latest.hrvMs)} ms`,
      ...(hrvSeries.length > 1 ? { delta: `${diffHrv >= 0 ? "+" : ""}${diffHrv} ms` } : {}),
      tone: diffHrv >= -2 ? "good" : "warn",
      ...(hrvSeries.length >= 2 ? { sparkline: hrvSeries } : {}),
    });
  }

  if (typeof latest.restingHeartRateBpm === "number" && latest.restingHeartRateBpm > 0) {
    items.push({
      label: "Resting HR",
      value: `${Math.round(latest.restingHeartRateBpm)} bpm`,
      tone: latest.restingHeartRateBpm <= 62 ? "good" : "neutral",
      ...(rhrSeries.length >= 2 ? { sparkline: rhrSeries } : {}),
    });
  } else if (typeof latest.steps === "number") {
    items.push({
      label: "Steps",
      value: Math.round(latest.steps).toLocaleString("en-US"),
      tone: latest.steps >= 7000 ? "good" : "neutral",
      ...(stepsSeries.length >= 2 ? { sparkline: stepsSeries } : {}),
    });
  }

  if (items.length === 0) return null;

  const summaryParts: string[] = [];
  if (typeof latest.sleepMinutes === "number" && latest.sleepMinutes > 0) {
    summaryParts.push(`Logged ${formatHoursMinutes(latest.sleepMinutes)} of sleep`);
    if (typeof latest.deepSleepMinutes === "number" && latest.deepSleepMinutes > 0) {
      summaryParts[0] += ` (${formatHoursMinutes(latest.deepSleepMinutes)} deep)`;
    }
  }
  if (typeof latest.hrvMs === "number" && latest.hrvMs > 0) {
    summaryParts.push(`HRV steady at ${Math.round(latest.hrvMs)} ms`);
  }
  if (typeof latest.restingHeartRateBpm === "number" && latest.restingHeartRateBpm > 0) {
    summaryParts.push(`resting HR ${Math.round(latest.restingHeartRateBpm)} bpm`);
  }

  const built = adaptiveCardBuilder()
    .windows("morning", "workday")
    .topic("health")
    .slot("health")
    .dedupe(`health-morning:${dateStamp}`)
    .metrics({
      title: "Sleep & morning brief",
      ...(summaryParts.length ? { summary: `${summaryParts.join(" · ")}.` } : {}),
      image: {
        url: CALM_SUNRISE_IMAGE,
        alt: "Calm morning light over misty hills",
        caption: "Morning Brief · Health Sync",
      },
      items: items.slice(0, 6),
    })
    .build();

  return {
    cardId: `curator-health-${dateStamp}`,
    revision: 1,
    issuanceId: `curator-health-${dateStamp}-r1`,
    kind: "update",
    needsResponse: false,
    title: "Sleep & morning brief",
    body: "",
    urgency: 1,
    createdAt: nowIso,
    payload: { priority: 3, ...built },
  };
}

export function synthesizeEveningMeditationCard(
  durationSec: number,
  dateStamp: string,
  nowIso: string,
): SynthesizedFeedCard {
  const built = adaptiveCardBuilder()
    .windows("evening", "night")
    .topic("meditation")
    .slot("meditation")
    .dedupe(`evening-meditation:${dateStamp}`)
    .timer({
      id: `winddown-${dateStamp}`,
      label: "Evening wind-down & meditation",
      durationSec,
      presetsSec: [300, 600, 900],
      style: "meditation",
      chime: true,
      logCompletion: true,
      image: {
        url: CALM_WATER_IMAGE,
        alt: "Still indigo twilight lake reflecting soft violet evening sky",
      },
    })
    .build();

  return {
    cardId: `curator-winddown-${dateStamp}`,
    revision: 1,
    issuanceId: `curator-winddown-${dateStamp}-r1`,
    kind: "update",
    needsResponse: false,
    title: "Evening wind-down & meditation",
    body: "",
    urgency: 1,
    createdAt: nowIso,
    payload: { priority: 4, ...built },
  };
}

function loadLivePolicy(tcBin: string, profile: string, space: string): { policy: FeedPolicyV1; source: string } {
  const row = sqlQuery(
    tcBin,
    profile,
    space,
    "xyz.tinycloud.tinychat/threads",
    "SELECT policy_json FROM feed_policy WHERE id = 1",
  );
  const rawJson = row?.rows?.[0]?.[0];
  if (typeof rawJson === "string") {
    const parsed = parseFeedPolicy(rawJson);
    if (parsed) return { policy: parsed, source: "threads.feed_policy" };
  }
  return {
    policy: compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt),
    source: "default-daily-rhythm",
  };
}

function loadGeneKeysSphere(
  tcBin: string,
  profile: string,
  space: string,
  person: string,
  requestedSphere?: string,
): { sphere: GeneKeysSphere; book: GeneKeysBookEntry | null } | null {
  // TinyCloud KV prefix listing matches folder boundaries (".../"), so list `profile/current/` and filter by person.
  const prefix = "xyz.tinycloud.tinyapps.gene-keys/profile/current/";
  const listed = tryTcJson<{ keys: string[] }>(tcBin, profile, [
    "kv",
    "list",
    "--space",
    space,
    "--prefix",
    prefix,
    "--all",
  ]);
  const keys = (listed?.keys ?? []).filter((k) => k.split("/").pop()?.startsWith(`${person}-`));
  if (keys.length === 0) return null;

  const chosenKey = requestedSphere
    ? keys.find((k) => k.endsWith(requestedSphere)) ?? keys[0]!
    : keys[dayOfYear(new Date()) % keys.length]!;

  const sphereResp = tryTcJson<{ data?: { data?: GeneKeysSphere } }>(tcBin, profile, [
    "kv",
    "get",
    chosenKey,
    "--space",
    space,
  ]);
  const sphere = sphereResp?.data?.data;
  if (!sphere) return null;

  let book: GeneKeysBookEntry | null = null;
  if (sphere.key_record) {
    const bookResp = tryTcJson<{ data?: { data?: GeneKeysBookEntry } }>(tcBin, profile, [
      "kv",
      "get",
      sphere.key_record,
      "--space",
      space,
    ]);
    book = bookResp?.data?.data ?? null;
  }

  return { sphere, book };
}

function loadUpcomingCalendar(tcBin: string, profile: string, space: string): UpcomingMeetingItem[] {
  const res = tryTcJson<{ data?: unknown }>(tcBin, profile, [
    "kv",
    "get",
    "xyz.tinycloud.tinychat/calendar/upcoming",
    "--space",
    space,
  ]);
  if (!res?.data) return [];
  let parsed: unknown = res.data;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const events = (parsed as { events?: unknown }).events;
  if (!Array.isArray(events)) return [];
  return events.filter(
    (e): e is UpcomingMeetingItem =>
      Boolean(e && typeof e === "object" && typeof (e as UpcomingMeetingItem).id === "string" && typeof (e as UpcomingMeetingItem).title === "string" && typeof (e as UpcomingMeetingItem).start === "string"),
  );
}

export interface HealthReaderDeps {
  list?: (space: string, prefix: string) => string[];
  get?: (space: string, key: string) => unknown;
  decrypt?: (envelope: unknown) => string | null;
}

const ISO_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function loadRecentHealthDays(
  tcBin: string,
  profile: string,
  space: string,
  deps: HealthReaderDeps = {},
): HealthDailySnapshot[] {
  let healthSpace: string;
  let ownerDid: string;
  try {
    healthSpace = healthSpaceIdFromContext(space);
    ownerDid = ownerDidFromHealthSpace(healthSpace);
  } catch {
    return [];
  }
  const networkId = `urn:tinycloud:encryption:${ownerDid}:default`;
  const prefix = healthDailyKvPrefix("healthkit");

  const listKeys =
    deps.list
    ?? ((targetSpace: string, targetPrefix: string) =>
      tryTcJson<{ keys: string[] }>(tcBin, profile, [
        "kv",
        "list",
        "--space",
        targetSpace,
        "--prefix",
        targetPrefix,
        "--all",
      ])?.keys ?? []);

  const getValue =
    deps.get
    ?? ((targetSpace: string, key: string) =>
      tryTcJson<{ data?: unknown }>(tcBin, profile, ["kv", "get", key, "--space", targetSpace])?.data ?? null);

  const decryptEnvelope =
    deps.decrypt
    ?? ((envelope: unknown) => {
      try {
        return execFileSync(tcBin, ["--profile", profile, "keys", "decrypt"], {
          input: JSON.stringify(envelope),
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 10 * 1024 * 1024,
        });
      } catch {
        return null;
      }
    });

  const keys = listKeys(healthSpace, prefix)
    .filter((key) => key.startsWith(prefix) && ISO_DATE_KEY_RE.test(key.slice(prefix.length)))
    .sort()
    .slice(-7);
  if (keys.length === 0) return [];

  const days: HealthDailySnapshot[] = [];
  for (const key of keys) {
    const raw = getValue(healthSpace, key);
    if (!raw) continue;
    const envelope = validateHealthKeyEnvelope(raw, { networkId, ownerDid, spaceId: healthSpace, key });
    if (!envelope) continue;

    const plaintext = decryptEnvelope(envelope);
    if (typeof plaintext !== "string" || plaintext.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext) as unknown;
    } catch {
      continue;
    }

    const expectedDate = key.slice(prefix.length);
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    if (record.schema !== HEALTH_RECORD_SCHEMA) continue;
    if (record.date !== expectedDate) continue;
    if (record.source !== "healthkit") continue;

    days.push(record as unknown as HealthDailySnapshot);
  }
  return days;
}

function loadRecentMeetings(tcBin: string, profile: string, space: string): RecentMeeting[] {
  const res = sqlQuery(
    tcBin,
    profile,
    space,
    "xyz.tinycloud.tinychat/connectors",
    "SELECT title, started_at, source, summary_overview FROM connector_meeting ORDER BY started_at DESC LIMIT 3",
  );
  if (!res?.rows?.length) return [];
  return res.rows
    .map((row) => ({
      title: String(row[0] ?? "").trim(),
      startedAt: String(row[1] ?? ""),
      source: String(row[2] ?? "meeting"),
      ...(row[3] ? { summary: String(row[3]) } : {}),
    }))
    .filter((m) => m.title.length > 0);
}

function loadAgentDigests(
  tcBin: string,
  profile: string,
  space: string,
): Array<{ agent: string; summary: string; status: "ok" | "needs_you" | "warn"; detail?: string }> {
  // Never select authorization_json — only non-secret routing columns.
  const agentsRes = sqlQuery(
    tcBin,
    profile,
    space,
    "xyz.tinycloud.tinychat/home_feed",
    "SELECT agent_id, label, output_resource FROM feed_agents ORDER BY agent_id ASC",
  );
  if (!agentsRes?.rows?.length) return [];

  const agents: FeedAgentRow[] = agentsRes.rows
    .map((r) => ({
      agentId: String(r[0] ?? ""),
      label: String(r[1] ?? r[0] ?? ""),
      outputResource: String(r[2] ?? ""),
    }))
    .filter((a) => a.agentId && a.outputResource && a.agentId !== "curator");

  const summaries: Array<{ agent: string; summary: string; status: "ok" | "needs_you" | "warn"; detail?: string }> = [];

  for (const agent of agents) {
    const cardsRes = sqlQuery(
      tcBin,
      profile,
      space,
      agent.outputResource,
      "SELECT card_json FROM feed_cards ORDER BY sequence DESC LIMIT 10",
    );
    const parsedCards: RawFeedCard[] = [];
    for (const row of cardsRes?.rows ?? []) {
      if (typeof row[0] !== "string") continue;
      try {
        parsedCards.push(JSON.parse(row[0]) as RawFeedCard);
      } catch {
        /* skip malformed row */
      }
    }
    if (parsedCards.length === 0) continue;

    const latest = parsedCards[0]!;
    const needsCount = parsedCards.filter((c) => c.needsResponse).length;
    const highUrgency = parsedCards.some((c) => (c.urgency ?? 0) >= 4);
    const status: "ok" | "needs_you" | "warn" =
      needsCount > 0 ? "needs_you" : highUrgency ? "warn" : "ok";

    const headline = clip(latest.title || "Recent activity", 110);
    const summary =
      needsCount > 0
        ? `${needsCount} needing your input — latest: ${headline}`
        : `${parsedCards.length} recent ${parsedCards.length === 1 ? "card" : "cards"} — latest: ${headline}`;

    summaries.push({
      agent: agent.label,
      summary,
      status,
      ...(latest.body ? { detail: clip(latest.body, 220) } : {}),
    });
  }

  return summaries;
}

function publishCards(
  tcBin: string,
  profile: string,
  space: string,
  sourceId: string,
  sessionDid: string,
  cards: readonly SynthesizedFeedCard[],
): { published: Array<{ cardId: string; revision: number }>; registeredAgent: boolean } {
  const outputDb = `xyz.tinycloud.tinychat/feed/feed_output_${sourceId}`;
  const responseDb = `xyz.tinycloud.tinychat/feed/feed_responses_${sourceId}`;

  // Ensure exact TinyCloud Feed output & response table schemas (matching feedRead.ts).
  sqlExecute(
    tcBin,
    profile,
    space,
    outputDb,
    "CREATE TABLE IF NOT EXISTS feed_cards (sequence INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, revision INTEGER NOT NULL, issuance_id TEXT NOT NULL, card_json TEXT NOT NULL)",
  );
  sqlExecute(
    tcBin,
    profile,
    space,
    outputDb,
    "CREATE TABLE IF NOT EXISTS feed_handling (sequence INTEGER PRIMARY KEY AUTOINCREMENT, response_id TEXT NOT NULL, card_id TEXT NOT NULL, revision INTEGER NOT NULL, issuance_id TEXT NOT NULL, handling_json TEXT NOT NULL)",
  );
  sqlExecute(
    tcBin,
    profile,
    space,
    responseDb,
    "CREATE TABLE IF NOT EXISTS feed_responses (sequence INTEGER PRIMARY KEY AUTOINCREMENT, response_id TEXT NOT NULL, card_id TEXT NOT NULL, revision INTEGER NOT NULL, issuance_id TEXT NOT NULL, response_json TEXT NOT NULL)",
  );
  sqlExecute(
    tcBin,
    profile,
    space,
    responseDb,
    "CREATE TABLE IF NOT EXISTS feed_response_payloads (response_id TEXT PRIMARY KEY, payload_type TEXT NOT NULL, payload_version INTEGER NOT NULL, payload_json TEXT NOT NULL)",
  );

  // Register curator source in home_feed.feed_agents if not yet present so TinyCloud One reads it immediately.
  sqlExecute(
    tcBin,
    profile,
    space,
    "xyz.tinycloud.tinychat/home_feed",
    "INSERT OR IGNORE INTO feed_agents (agent_id, agent_did, label, output_resource, response_resource, authorization_json) VALUES (?, ?, ?, ?, ?, ?)",
    [sourceId, sessionDid || `did:key:adaptive-${sourceId}`, "Curator", outputDb, responseDb, "{}"],
  );

  const published: Array<{ cardId: string; revision: number }> = [];
  for (const card of cards) {
    const existing = sqlQuery(
      tcBin,
      profile,
      space,
      outputDb,
      "SELECT MAX(revision) FROM feed_cards WHERE card_id = ?",
      [card.cardId],
    );
    const prevRev = Number(existing?.rows?.[0]?.[0] ?? 0);
    const nextRev = Number.isFinite(prevRev) && prevRev > 0 ? prevRev + 1 : 1;
    const issuanceId = `${card.cardId}-r${nextRev}`;
    const stamped: SynthesizedFeedCard = { ...card, revision: nextRev, issuanceId };

    sqlExecute(
      tcBin,
      profile,
      space,
      outputDb,
      "INSERT INTO feed_cards (card_id, revision, issuance_id, card_json) VALUES (?, ?, ?, ?)",
      [stamped.cardId, stamped.revision, stamped.issuanceId, JSON.stringify(stamped)],
    );
    published.push({ cardId: stamped.cardId, revision: stamped.revision });
  }

  return { published, registeredAgent: true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tcBin = resolveTinyCloudBin();
  const ctx = runTcJson<{ ownerDid: string; sessionDid?: string; spaceId: string; host: string }>(tcBin, opts.profile, ["context"]);
  const space = ctx.spaceId;
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const nowIso = now.toISOString();

  const { policy, source: policySource } = loadLivePolicy(tcBin, opts.profile, space);
  const geneKeys = loadGeneKeysSphere(tcBin, opts.profile, space, opts.person, opts.sphere);
  const upcomingEvents = loadUpcomingCalendar(tcBin, opts.profile, space);
  const healthDays = loadRecentHealthDays(tcBin, opts.profile, space);
  const meetings = loadRecentMeetings(tcBin, opts.profile, space);
  const agentDigests = loadAgentDigests(tcBin, opts.profile, space);

  const cards: SynthesizedFeedCard[] = [];
  const scheduleCard = synthesizeScheduleCard(upcomingEvents, dateStamp, nowIso);
  if (scheduleCard) cards.push(scheduleCard);
  const healthCard = synthesizeHealthMetricsCard(healthDays, dateStamp, nowIso);
  if (healthCard) cards.push(healthCard);
  if (geneKeys) {
    cards.push(synthesizeGeneKeysCarouselCard(geneKeys.sphere, geneKeys.book, meetings, dateStamp, nowIso));
  }
  const digestCard = synthesizeOvernightDigestCard(agentDigests, dateStamp, nowIso);
  if (digestCard) cards.push(digestCard);
  cards.push(synthesizeEveningMeditationCard(600, dateStamp, nowIso));

  const validation = cards.map((card) => ({
    cardId: card.cardId,
    title: card.title,
    result: validateAdaptivePayload(card.payload),
  }));
  const invalid = validation.filter((v) => !v.result.ok);
  if (invalid.length > 0) {
    console.error("Validation failed:", JSON.stringify(invalid, null, 2));
    process.exit(1);
  }

  let publishSummary: { published: Array<{ cardId: string; revision: number }>; registeredAgent: boolean } | undefined;
  if (opts.publish) {
    publishSummary = publishCards(
      tcBin,
      opts.profile,
      space,
      opts.sourceId,
      ctx.sessionDid ?? ctx.ownerDid,
      cards,
    );
  }

  const report = {
    mode: opts.publish ? "published" : "dry-run",
    profile: opts.profile,
    policyName: policy.name,
    policySource,
    curator: policy.curator ?? { mode: "private_agent" },
    ...(publishSummary ? { publishSummary } : {}),
    sourcesRead: {
      upcomingCalendarEvents: upcomingEvents.length,
      healthDailyRecords: healthDays.length,
      geneKeysSphere: geneKeys ? `Key ${geneKeys.sphere.key}.${geneKeys.sphere.line} (${geneKeys.sphere.sphere})` : null,
      meetingsCount: meetings.length,
      feedAgentsSummarized: agentDigests.length,
    },
    cardsCount: cards.length,
    cards: cards.map((c, idx) => ({
      cardId: c.cardId,
      title: c.title,
      windows: (c.payload.display as { windows?: string[] } | undefined)?.windows ?? [],
      blockTypes: validation[idx]!.result.blocks.map((b) => b.type),
      valid: validation[idx]!.result.ok,
    })),
  };

  if (opts.outFile) {
    writeFileSync(opts.outFile, JSON.stringify({ report, cards }, null, 2), "utf8");
  }

  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.main) {
  await main();
}
