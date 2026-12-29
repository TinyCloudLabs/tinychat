import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  appendFeedResponse,
  appendFeedMessage,
  feedResourceNames,
  getFeedCardState,
  listFeedCards,
  listFeedCardHistory,
  listFeedResponses,
  readFeedResponsePayload,
  type FeedCardIdentity,
  type FeedCard,
  type FeedReadDatabase,
  type FeedResponsePayload,
  type NewFeedMessage,
  type NewFeedResponse,
  type FeedHooks,
  type FeedOwnerView,
  type FeedResponse,
  type FeedSelector,
  type FeedSource,
} from "@tinycloud/sdk-services/feed";
import { getSetting, setSetting } from "../lib/threadStore";
import { storageScopeFor, trackStorageWrites } from "../lib/storageStatus";
import { THREADS_SQL_DB_NAME } from "../lib/threadKeys";
import { accountCacheKey, clearLocalMarker, hasLocalMarker, readLocalProjection, setLocalMarker, writeLocalProjection } from "../lib/localFirst/localCache";
import { afterFeedFirst, foregroundDatabase } from "../lib/localFirst/requestLanes";
import type { HeldAnswerOutcome, HomeFeedEntry, HomeFeedLoadOptions, HomeFeedSaveOptions, HomeFeedSnapshot, HomeFeedSource, HomeFeedViewEvent } from "./feedStoreTypes";
import { emptySitrepOwnerData, jsonValue, ownerThreadResponseKey, threadClosed, parseSitrepCardPayload, parseOfficerThreadEvent, validPreparedIdentity, validateSitrepAction, safeSitrepActionSummary, type SitrepAction } from "@tinyboilerplate/core/feed/sitrep";
import { OWNER_EVENT_SCHEMA, privateOwnerStateFromRows, savePrivateOwnerState, savePrivateHeldNote, savePrivateGroupPriority, combineOwnerData } from "./sitrepOwnerStore";
import { OWNER_IMPORT_SCHEMA, OwnerArchiveCache } from "./sitrepArchiveStore";
import { enrichTypedEntry } from "./loadTypedFeed";
import { redactedCard, redactedState } from "./redactedCard";
import { keptEarlierRevisions } from "./earlierRevisions";
import { projectConversation } from "./earlierConversation";
import { courierMessage, isCourierPublisher } from "./feedData";
import { AgentHistoryReader, MissingFeedRegistrySchema, OUTPUT_TALLY, readRegistry, readTally, REGISTRY_TALLY, RESPONSES_TALLY, type AgentCursorCheckpoint, type AgentRead, type RegistryRead } from "./feedRead";
import { initialFeedStreamState, transitionFeedStream, type FeedStreamEvent, type FeedStreamState } from "./feedStreamMachine";
import { ownerCardKey } from "./feedIdentity";
import { privateFeedDatabase, parseOwnerJSON } from "./privateFeedDatabase";
import { clearHeldAnswers, clearUnsentAnswer, heldAnswers, holdAnswer, isHeld, recordUnsentAnswer, releaseAnswer, unsentAnswers, type HeldAnswer } from "./answerOutbox";
import { observeFeedFailures, recordAnswerFailure } from "./feedFailures";
import { isReplyOnlyRevision, storedRevisionEntry } from "./replyOnlyRevision";
import { ownerActionMessage, type OwnerAction } from "./ownerActions";
import { isSetupChoice, isSetupChoiceIssuance } from "./setupChoice";
import { editRefusal, lifecycleOver } from "./cardLifecycle";
import { isRuleType, REASON_MESSAGE_TYPE, RULE_ANSWER_TYPE, RULE_MESSAGE_TYPE } from "./feedRuleNames";
import { feedRuleApprovalEnabled } from "./ruleApprovalFeature";
import type { FeedRuleRecord } from "./feedRules";
import { CARD_RATING_MESSAGE_TYPE } from "./cardRatingNames";
import { cardRatingMessage, cardRatingRefusal, type FeedCardRatingPayloadData } from "./cardRating";

function sameIdentity(a: FeedCardIdentity, b: FeedCardIdentity) { return a.cardId === b.cardId && a.revision === b.revision && a.issuanceId === b.issuanceId; }

export const HOME_FEED_RESOURCE = "xyz.tinycloud.tinychat/home_feed";
export const HOME_FEED_DEFAULT_KEY = "home-feed-default-view";
const RECONCILE_MS = 5 * 60_000;
/** How long a hidden page keeps its live-update stream; a shorter absence needs no catch-up of its own. */
const FRESH_MS = 60_000;
/** Waits before each new stream after one failed for good; the last repeats until a stream is ready. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/**
 * How long a stream must stay ready for its failure to start the backoff over. Every new stream costs the node a
 * ticket, a freshness check and a reload; one that drops soon after its ready keeps climbing the steps instead.
 */
const STABLE_MS = 30_000;
/** How long the owner's answer waits for a rule's write to the same card that is already on its way. */
const RULE_RUN_WAIT_MS = 5_000;
/** Bump when the registry schema batch below changes, so devices re-run it once. */
const FEED_SCHEMA_VERSION = 1;
/** Max agents read concurrently per Feed load (2 agents × 2 DBs = 4 SQL calls, matching the node's ~4-slot budget). */
const MAX_CONCURRENT_AGENT_READS = 2;

function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "Home feed storage failed");
  return result.data as T;
}

async function cardHistory(output: FeedReadDatabase): Promise<FeedCard[]> {
  const cards: FeedCard[] = [];
  let afterIdentity: FeedCardIdentity | undefined;
  for (;;) {
    const page = unwrap(await listFeedCardHistory(output, { afterIdentity, limit: 1000 }));
    cards.push(...page.cards);
    if (!page.hasMore) return cards;
    if (!page.nextIdentity || (afterIdentity && sameIdentity(page.nextIdentity, afterIdentity))) throw new Error("Output history page did not advance its full identity");
    afterIdentity = page.nextIdentity;
  }
}

async function allResponses(responses: FeedReadDatabase): Promise<FeedResponse[]> {
  const all: FeedResponse[] = [];
  let afterSequence = 0;
  for (;;) {
    const page = unwrap(await listFeedResponses(responses, { afterSequence, limit: 1000 }));
    all.push(...page);
    if (page.length < 1000) return all;
    afterSequence = page[page.length - 1]!.sequence;
  }
}

/** The feed's definitive no to a write (invalid for this card), as opposed to a failed transport. */
class RefusedWrite extends Error {}

/**
 * Why a plain card takes no first answer: its agent resolved it or replaced it (cardLifecycle.ts). An expired card,
 * plain or typed, still takes a late answer; its agent may no longer be waiting for it. Undefined while it takes one.
 */
function answerClosed(entry: HomeFeedEntry, now: number): string | undefined {
  if (parseSitrepCardPayload(entry.state.card.payload?.sitrep, { courier: isCourierPublisher(entry.source) })) return undefined;
  const over = lifecycleOver(entry.state.card, now);
  return over === "resolved" || over === "superseded" ? "This card is closed" : undefined;
}

/** An option's label as the answered revision published it (a typed question's, or the card's choice). */
function optionLabel(card: FeedCard, choiceId: string, courier = false): string | undefined {
  const typed = parseSitrepCardPayload(card.payload?.sitrep, { courier });
  const options = typed?.record.kind === "ask" ? typed.record.options : card.choices ?? [];
  return options.find((option) => option.id === choiceId)?.label;
}

/** The agent's name as the card shows it: the crew member a typed card names, else the connection's label. */
function agentName(entry: HomeFeedEntry): string | undefined {
  const from = parseSitrepCardPayload(entry.state.card.payload?.sitrep, { courier: isCourierPublisher(entry.source) })?.record.from?.trim();
  return from || entry.source.label || undefined;
}

const HELD_ANSWER_ACTIONS = new Set(["answer", "accept-default", "code", "done", "decline", "reissue"]);

/** The outbox entry for an answer: only what rebuilds it (see answerOutbox.ts). */
function heldAnswerOf(entry: HomeFeedEntry, response: NewFeedResponse, payload?: FeedResponsePayload): HeldAnswer {
  const data = payload?.type === "sitrep.answer" && payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : undefined;
  const choiceId = data ? data.choice : response.choiceId;
  const text = data ? data.text : response.text;
  const action = data?.action;
  const issuedAt = data?.issuedAt;
  const courier = isCourierPublisher(entry.source);
  return {
    sourceId: entry.source.sourceId, cardId: response.cardId, revision: response.revision, issuanceId: response.issuanceId, responseId: response.responseId,
    ...(typeof choiceId === "string" && choiceId ? { choiceId } : {}),
    ...(typeof text === "string" && text ? { text } : {}),
    // What the owner saw, for a "Not sent" notice that has no card left to read it from.
    ...(agentName(entry) ? { agent: agentName(entry) } : {}),
    ...(typeof choiceId === "string" && choiceId && optionLabel(entry.state.card, choiceId, courier) ? { choiceLabel: optionLabel(entry.state.card, choiceId, courier)! } : {}),
    ...(typeof action === "string" && HELD_ANSWER_ACTIONS.has(action) ? { action: action as HeldAnswer["action"] } : {}),
    ...(typeof issuedAt === "string" && issuedAt ? { issuedAt } : {}),
    ...(response.supersedesResponseId ? { supersedesResponseId: response.supersedesResponseId } : {}),
    // A plain card's own payload (a post's answers) is sent unchanged; a typed answer's is rebuilt from its action.
    ...(payload?.type.startsWith("feed.") ? { version: 2 as const, payload } : {}),
    at: response.createdAt,
  };
}

/** The answer exactly as the card built it when the page closed: same header, same payload, same responseId. */
function rebuildAnswer(held: HeldAnswer, card: FeedCard, courier = false): { response: NewFeedResponse; payload?: FeedResponsePayload } {
  const header = {
    responseId: held.responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId,
    kind: held.supersedesResponseId ? "followup" as const : "answer" as const,
    ...(held.supersedesResponseId ? { supersedesResponseId: held.supersedesResponseId } : {}),
    createdAt: held.at,
  };
  const typed = parseSitrepCardPayload(card.payload?.sitrep, { courier });
  if (!typed) return { response: { ...header, ...(held.choiceId ? { choiceId: held.choiceId } : {}), ...(held.text ? { text: held.text } : {}) }, ...(held.payload ? { payload: held.payload } : {}) };
  let action: SitrepAction;
  try {
    action = validateSitrepAction(typed.record, "sitrep.answer", { askId: typed.record.id, action: held.action ?? "answer", ...(held.choiceId ? { choice: held.choiceId } : {}), text: held.text ?? "", at: held.at, ...(held.issuedAt ? { issuedAt: held.issuedAt } : {}) }, new Date().toISOString());
  } catch (error) { throw new RefusedWrite(error instanceof Error ? error.message : "Invalid held answer"); }
  return {
    response: { ...header, text: safeSitrepActionSummary(action), ...(held.choiceId && card.choices?.some((option) => option.id === held.choiceId) ? { choiceId: held.choiceId } : {}) },
    payload: { type: "sitrep.answer", version: 1, data: jsonValue(action.value) },
  };
}
const STREAM_CONFIG = { retryMs: RETRY_MS, stableMs: STABLE_MS, freshMs: FRESH_MS };

/** What the device keeps of the feed between opens: the last loaded snapshot, its agents, and delta cursors. */
interface LocalFeed {
  snapshot: HomeFeedSnapshot;
  sources: FeedSource[];
  fingerprint?: string;
  /** A complete conversation projection, including entries without any prior messages. */
  conversationProjected?: true;
  agentCursors?: Record<string, AgentCursorCheckpoint>;
}

const sourcesByClient = new WeakMap<TinyCloudWeb, { account: string; source: HomeFeedSource }>();

/**
 * One feed source per signed-in client, so leaving and returning to the Feed
 * keeps its stream, caches and schema check instead of starting over.
 */
export function homeFeedSourceFor(tcw: TinyCloudWeb): HomeFeedSource {
  const account = JSON.stringify([tcw.did, tcw.spaceId]);
  let cached = sourcesByClient.get(tcw);
  if (cached?.account !== account) {
    cached = { account, source: createHomeFeedSource(tcw) };
    sourcesByClient.set(tcw, cached);
  }
  return cached.source;
}

export function createHomeFeedSource(tcw: TinyCloudWeb): HomeFeedSource {
  const sessionSpace = tcw.spaceId;
  if (!sessionSpace) throw new Error("Home feed requires a signed-in TinyCloud space");
  const space: string = sessionSpace;
  const account = tcw.did;
  function assertAccount() { if (tcw.spaceId !== space || tcw.did !== account) throw new Error("Home account changed; open its current feed"); }
  const scope = storageScopeFor(tcw);
  const db = (resource: string) => privateFeedDatabase(trackStorageWrites(observeFeedFailures(foregroundDatabase(tcw.sql.db(resource))), scope), assertAccount);
  const registry = db(HOME_FEED_RESOURCE);
  const archives = new OwnerArchiveCache(registry);
  const localKey = accountCacheKey(typeof tcw.did === "string" && tcw.did ? tcw.did : space, "home-feed");
  const schemaMarker = `tinychat:feed-schema:v${FEED_SCHEMA_VERSION}:${space}`;
  let schema: Promise<void> | undefined;
  let schemaRepair: Promise<void> | undefined;
  let loadedOnce = false;
  let registryLoaded = false;
  let sources: FeedSource[] = [];
  const listeners = new Set<() => void>();
  let controller: AbortController | undefined;
  let streamState: FeedStreamState = initialFeedStreamState();
  let streamHooks: FeedHooks | undefined;
  let wakeTimer: number | undefined;
  let renewal: number | undefined;
  let idleStreamTimer: number | undefined;
  let needsRefresh = false;
  const checkingReady = new WeakSet<AbortController>();
  let readiness = 0;
  let shownReadiness = 0;
  let retryTimer: number | undefined;
  let localReads = 0;
  /** A device copy or a registry read has named the agents the stream covers. */
  let sourcesKnown = false;
  /** The device copy's read, which names the agents the first load reads beside the registry. */
  let localRead: Promise<HomeFeedSnapshot | null> | undefined;
  let localMeta: LocalFeed | null = null;
  let warm: HomeFeedSnapshot | null = null;
  let historyQueued = false;
  const agentReaders = new Map<string, AgentHistoryReader>();
  let hiddenTimer: number | undefined;
  // The fingerprint of the snapshot the Feed shows: its load read it from the
  // same SQLite snapshots as the rows, so the Feed holds exactly the writes it
  // counts. `feedLoad` is the Feed's load in flight, if any.
  let shown: string | undefined;
  let feedLoad: { focused?: HomeFeedEntry; run: Promise<HomeFeedSnapshot> } | undefined;

  const keyOfSource = (source: FeedSource) => JSON.stringify([source.sourceId, source.agentDid, source.output.database, source.responses.database]);

  // Reads repair a confirmed missing table. Writes can also be the first to need the schema.
  function ensureSchema(): Promise<void> {
    if (!schema && hasLocalMarker(schemaMarker)) schema = Promise.resolve();
    schema ??= (async () => {
      unwrap(await registry.batch([
        { sql: `CREATE TABLE IF NOT EXISTS feed_agents (
          agent_id TEXT PRIMARY KEY, agent_did TEXT NOT NULL, label TEXT NOT NULL,
          output_resource TEXT NOT NULL UNIQUE, response_resource TEXT NOT NULL UNIQUE,
          authorization_json TEXT NOT NULL
        )` },
        { sql: `CREATE TABLE IF NOT EXISTS feed_view_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL,
          card_id TEXT NOT NULL, revision INTEGER NOT NULL, issuance_id TEXT NOT NULL,
          kind TEXT NOT NULL, created_at TEXT NOT NULL,
          snoozed_until TEXT
        )` },
        { sql: OWNER_EVENT_SCHEMA },
        { sql: OWNER_IMPORT_SCHEMA },
      ]));
      setLocalMarker(schemaMarker);
    })().catch((error: unknown) => { schema = undefined; throw error; });
    return schema;
  }

  function wake() {
    needsRefresh = true;
    if (wakeTimer || !listeners.size) return;
    wakeTimer = window.setTimeout(() => {
      wakeTimer = undefined;
      needsRefresh = false;
      for (const listener of listeners) listener();
    }, 50);
  }

  function releaseSubscriptionTimers() {
    window.clearTimeout(hiddenTimer); hiddenTimer = undefined;
    window.clearInterval(renewal); renewal = undefined;
    document.removeEventListener("visibilitychange", foreground);
    window.removeEventListener("online", reconnect);
  }

  function openSubscriptionStream() {
    const resources = [HOME_FEED_RESOURCE, THREADS_SQL_DB_NAME, ...sources.flatMap((source) => [source.output.database, source.responses.database])];
    const hooks: FeedHooks = tcw.hooks;
    streamHooks = hooks;
    const request = new AbortController();
    controller = request;
    void (async () => {
      try {
        const subscriptions = resources.map((pathPrefix) => ({ space, service: "sql" as const, pathPrefix }));
        for await (const _event of hooks.subscribe(subscriptions, {
          signal: request.signal, ttlSeconds: 300,
          onReady: () => { if (!request.signal.aborted) void catchUp(request); },
        })) {
          if (!request.signal.aborted) wake();
        }
        if (!request.signal.aborted) throw new Error("Home feed notifications disconnected");
      } catch (error) {
        if (!request.signal.aborted) {
          dispatchStream({
            type: "stream_error",
            error: error instanceof Error ? error : new Error(String(error)),
            now: Date.now(),
            hasListeners: listeners.size > 0,
          });
        }
      }
    })();
  }

  function dispatchStream(event: FeedStreamEvent) {
    const { state, effects } = transitionFeedStream(streamState, event, STREAM_CONFIG);
    streamState = state;
    for (const effect of effects) {
      switch (effect.type) {
        case "clear_retry_timer":
          window.clearTimeout(retryTimer); retryTimer = undefined;
          break;
        case "clear_hidden_timer":
          window.clearTimeout(hiddenTimer); hiddenTimer = undefined;
          break;
        case "clear_idle_timer":
          window.clearTimeout(idleStreamTimer); idleStreamTimer = undefined;
          break;
        case "abort_stream":
          controller?.abort(); controller = undefined;
          break;
        case "open_stream":
          openSubscriptionStream();
          break;
        case "schedule_retry":
          window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined;
            const canConnect = listeners.size > 0 && !localReads && sourcesKnown;
            dispatchStream({
              type: "retry_timer_fired",
              isHidden: document.visibilityState === "hidden",
              canConnect,
              hasActiveStream: Boolean(controller && !controller.signal.aborted),
            });
          }, effect.delayMs);
          break;
        case "schedule_hidden_stop":
          hiddenTimer = window.setTimeout(() => {
            hiddenTimer = undefined;
            dispatchStream({ type: "hidden_grace_expired", isHidden: document.visibilityState === "hidden" });
          }, effect.delayMs);
          break;
        case "schedule_idle_release":
          idleStreamTimer = window.setTimeout(() => {
            idleStreamTimer = undefined;
            dispatchStream({ type: "idle_grace_expired" });
          }, effect.delayMs);
          break;
        case "release_subscriptions":
          releaseSubscriptionTimers();
          break;
        case "reconnect_check":
          connect(effect.force);
          break;
        case "wake":
          wake();
          break;
      }
    }
  }

  function reconnect() {
    dispatchStream({ type: "reconnect", now: Date.now() });
  }

  function connect(force = false) {
    // The device's copy names the agents to subscribe to; wait for it rather
    // than open a stream that its answer would replace. Without a copy (a new
    // device) the first load's registry read names them.
    const canConnect = listeners.size > 0 && document.visibilityState !== "hidden" && !localReads && sourcesKnown;
    const resources = [HOME_FEED_RESOURCE, THREADS_SQL_DB_NAME, ...sources.flatMap((source) => [source.output.database, source.responses.database])];
    const nextKey = JSON.stringify(resources);
    const hooks: FeedHooks = tcw.hooks;
    dispatchStream({
      type: "connect_attempt",
      force,
      streamKey: nextKey,
      sameHooks: streamHooks === hooks,
      hasActiveStream: Boolean(controller && !controller.signal.aborted),
      canConnect,
    });
  }

  /**
   * One cheap read per database the feed shows, all in one round. Every feed
   * table only appends (plain INSERTs, and the SDK's ON CONFLICT DO NOTHING),
   * so a row count plus the highest rowid changes with any write; the agent
   * registry and the default view are compared by value. `readFeed` builds the
   * same value from its own reads (feedRead.ts): a table it starts reading
   * belongs in both.
   */
  async function fingerprint(): Promise<string> {
    assertAccount();
    return JSON.stringify(await Promise.all([
      readTally(registry, REGISTRY_TALLY),
      getSetting(tcw, HOME_FEED_DEFAULT_KEY),
      ...sources.map(async (source) => (await Promise.all([
        readTally(db(source.output.database), OUTPUT_TALLY),
        readTally(db(source.responses.database), RESPONSES_TALLY),
      ])).flat()),
    ]));
  }

  /**
   * Every ready stream (the first connection, the SDK's reconnects and ticket
   * renewals, a resume) may follow a gap that no notification covers, since
   * notifications are not replayed. Instead of reloading, compare the current
   * fingerprint with the shown Feed's: a write the Feed lacks changes it.
   * Writes while a stream is ready arrive as notifications and reload on their
   * own. A Feed load still in flight is compared once it lands, whether it read
   * before or after this stream became ready.
   */
  async function catchUp(request: AbortController) {
    readiness++;
    if (checkingReady.has(request)) return;
    checkingReady.add(request);
    const recovering = streamState.streamError !== undefined;
    dispatchStream({ type: "stream_ready", now: Date.now() });
    try {
      // Only a possible gap needs a tally. Let the initial load establish its baseline and
      // let a notification already queued for this view cover the same invalidation.
      let checked: number;
      do {
        checked = readiness;
        await feedLoad?.run.catch(() => {});
        if (request.signal.aborted) return;
        if (recovering || shown === undefined) { wake(); return; }
        if (needsRefresh || shownReadiness === checked) return;
        const current = await fingerprint().catch(() => undefined);
        if (!request.signal.aborted && current !== shown) { wake(); return; }
      } while (!request.signal.aborted && checked !== readiness);
    } finally {
      checkingReady.delete(request);
    }
  }

  function foreground() {
    if (document.visibilityState === "hidden") {
      dispatchStream({ type: "visibility_hidden", now: Date.now() });
    } else {
      dispatchStream({ type: "visibility_visible", now: Date.now() });
    }
  }

  function assertEntryScope(entry: HomeFeedEntry, identity: FeedCardIdentity = entry.state.card) {
    const source = sources.find((candidate) => candidate.sourceId === entry.source.sourceId);
    if (tcw.spaceId !== space || !source || source.agentDid !== entry.source.agentDid || source.output.spaceId !== space || source.responses.spaceId !== space || source.output.database !== entry.source.output.database || source.responses.database !== entry.source.responses.database || !sameIdentity(identity, entry.state.card)) throw new Error("Home action no longer matches this account and registered card identity");
  }

  async function appendView(entry: HomeFeedEntry, kind: "seen" | "snoozed", until?: string) {
    assertEntryScope(entry);
    await ensureSchema();
    const card = entry.state.card;
    unwrap(await registry.execute(
      "INSERT INTO feed_view_events (agent_id,card_id,revision,issuance_id,kind,created_at,snoozed_until) VALUES (?,?,?,?,?,?,?)",
      [entry.source.sourceId, card.cardId, card.revision, card.issuanceId, kind, new Date().toISOString(), until ?? null],
    ));
  }

  /** Agents whose responses hold a rule or a rule's answer: only their cards can hold an answer a rule gave. */
  const ruleSources = new Set<string>();
  /** Cards the owner's answer is being saved to, and rule answers being written, on this page. */
  const savingCards = new Map<string, number>();
  const ruleRuns = new Map<string, Promise<unknown>>();
  const cardKeyOf = (entry: HomeFeedEntry) => ownerCardKey(entry.source.sourceId, entry.state.card);

  /**
   * The owner's first answer to a card a rule already answered (on another device, or a moment ago) goes as a change of
   * that answer, so the agent reads one answer and its correction instead of two answers.
   */
  async function overRuleAnswer(entry: HomeFeedEntry, response: NewFeedResponse): Promise<NewFeedResponse> {
    if (response.kind !== "answer" || response.supersedesResponseId || !ruleSources.has(entry.source.sourceId)) return response;
    const run = ruleRuns.get(cardKeyOf(entry));
    if (run) await Promise.race([run.catch(() => {}), new Promise((resolve) => window.setTimeout(resolve, RULE_RUN_WAIT_MS))]);
    const { storedRuleAnswerId } = await import("./ruleEnforcer");
    const given = await storedRuleAnswerId(db(entry.source.responses.database), response);
    return given ? { ...response, kind: "followup", supersedesResponseId: given } : response;
  }

  async function saveResponse(entry: HomeFeedEntry, response: NewFeedResponse, payload?: FeedResponsePayload, options?: HomeFeedSaveOptions) {
    assertEntryScope(entry, response);
    // Only the enforcer writes a rule's answer (answerByRule).
    if (isRuleType(payload?.type)) throw new RefusedWrite("Not saved: unknown rule message");
    if (isSetupChoice(entry)) {
      if (!isSetupChoiceIssuance(entry) || response.kind !== "answer" || response.supersedesResponseId !== undefined
          || response.text !== undefined || payload !== undefined
          || !entry.state.card.choices?.some((choice) => choice.id === response.choiceId)) {
        throw new RefusedWrite("Choose one of the options on the original setup card");
      }
      // The response table's primary key gives this issuance one slot across tabs and devices.
      response = { ...response, responseId: `setup-${entry.state.card.cardId}` };
    }
    // Edited words on an editable choice keep to its limit here too, not only in the text box.
    const refusal = editRefusal(entry.state.card, response);
    if (refusal) throw new RefusedWrite(refusal);
    // A card its agent resolved or replaced takes no first answer, checked before it is held so nothing sends it later.
    // An expired one still does. A change to an answer already given still goes.
    const closedTo = !response.supersedesResponseId && !entry.state.response ? answerClosed(entry, Date.now()) : undefined;
    if (closedTo) throw new RefusedWrite(closedTo);
    let approval = false;
    if (payload?.type.startsWith("sitrep.")) {
      const typed = parseSitrepCardPayload(entry.state.card.payload?.sitrep, { courier: isCourierPublisher(entry.source) });
      if (!typed || payload.version !== 1) throw new Error("Unsupported typed Home response");
      const action = validateSitrepAction(typed.record, payload.type, payload.data, new Date().toISOString());
      if (action.type !== "sitrep.answer" && action.type !== "sitrep.claim") throw new Error("Owner updates must not be submitted as question answers");
      approval = typed.record.kind === "approval";
      response = { ...response, text: safeSitrepActionSummary(action) };
    }
    // Before the first await: a page that closes mid-write runs only this synchronous part for certain.
    const started = Date.now();
    const cardKey = cardKeyOf(entry);
    savingCards.set(cardKey, (savingCards.get(cardKey) ?? 0) + 1);
    try {
      if (options?.hold) holdAnswer(space, heldAnswerOf(entry, response, payload));
      const release = () => { if (options?.hold) releaseAnswer(space, { sourceId: entry.source.sourceId, ...response }); };
      if (approval) {
        const latestRes = await db(entry.source.output.database).query(
          "SELECT revision, issuance_id FROM feed_cards WHERE card_id = ? ORDER BY sequence DESC LIMIT 1",
          [response.cardId],
        );
        const row = unwrap(latestRes).rows[0] as [unknown, unknown] | undefined;
        if (!row || Number(row[0]) !== response.revision || String(row[1]) !== response.issuanceId) {
          throw new Error("Approval was re-issued; open its current issuance");
        }
      }
      if (!isSetupChoice(entry)) response = await overRuleAnswer(entry, response);
      const result = await appendFeedResponse(db(entry.source.output.database), db(entry.source.responses.database), response, payload);
      // A definitive refusal clears the hold; a failed transport keeps it, so the answer still goes at the next launch.
      if (!result.ok && result.error.code === "INVALID_INPUT") { release(); throw new RefusedWrite(result.error.message); }
      const saved = unwrap(result);
      release();
      return saved;
    } catch (error) {
      if (!(error instanceof RefusedWrite)) recordAnswerFailure(error, started);
      throw error;
    } finally {
      const left = savingCards.get(cardKey)! - 1;
      if (left) savingCards.set(cardKey, left); else savingCards.delete(cardKey);
    }
  }

  /** See HomeFeedSource.answerByRule. Off with the rule approval flag: nothing is read or written. */
  async function answerByRule(entry: HomeFeedEntry, leaveAlone: () => boolean): Promise<FeedResponse | undefined> {
    if (!feedRuleApprovalEnabled()) return undefined;
    assertEntryScope(entry);
    const { sourceId } = entry.source;
    const { cardId } = entry.state.card;
    const cardKey = cardKeyOf(entry);
    // An answer of the owner's that has not landed yet, from this or an earlier page, comes first.
    const busy = () => leaveAlone() || savingCards.has(cardKey) || heldAnswers(space).some((held) => held.sourceId === sourceId && held.cardId === cardId && !held.cardRating);
    if (busy() || ruleRuns.has(cardKey)) return undefined;
    const run = import("./ruleEnforcer").then((enforcer) => enforcer.answerByRule({ output: db(entry.source.output.database), responses: db(entry.source.responses.database) }, entry, busy));
    ruleSources.add(sourceId);
    ruleRuns.set(cardKey, run);
    try {
      const answer = await run;
      if (answer) wake();
      return answer;
    } finally { ruleRuns.delete(cardKey); }
  }

  /**
   * An owner action as a message to the card's agent (ownerActions.ts). With `hold` it is held in the page-close
   * outbox before the first await, and released once written or refused, exactly like an answer (saveResponse).
   */
  async function writeOwnerAction(entry: HomeFeedEntry, action: OwnerAction, createdAt: string, responseId: string, hold: boolean): Promise<FeedResponse> {
    const card = entry.state.card;
    const { message, payload } = ownerActionMessage(action, { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId }, createdAt);
    assertEntryScope(entry, message);
    const held: HeldAnswer = { version: 2, sourceId: entry.source.sourceId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, responseId, ownerAction: action, at: createdAt };
    if (hold) holdAnswer(space, held);
    const result = await appendFeedMessage(db(entry.source.output.database), db(entry.source.responses.database), message, payload);
    if (!result.ok && result.error.code === "INVALID_INPUT") { if (hold) releaseAnswer(space, held); throw new RefusedWrite(result.error.message); }
    const saved = unwrap(result);
    if (hold) releaseAnswer(space, held);
    return saved;
  }

  async function writeCardRating(entry: HomeFeedEntry, rating: FeedCardRatingPayloadData, createdAt: string, responseId: string, hold: boolean): Promise<FeedResponse> {
    const card = entry.state.card;
    let built: { message: NewFeedMessage; payload: FeedResponsePayload };
    try {
      built = cardRatingMessage(rating, { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId }, createdAt);
    } catch (error) {
      throw new RefusedWrite(error instanceof Error ? error.message : "Invalid card rating");
    }
    const { message, payload } = built;
    assertEntryScope(entry, message);
    const held: HeldAnswer = {
      version: 2,
      sourceId: entry.source.sourceId,
      cardId: card.cardId,
      revision: card.revision,
      issuanceId: card.issuanceId,
      responseId,
      cardRating: payload.data as unknown as FeedCardRatingPayloadData,
      at: createdAt,
    };
    if (hold) holdAnswer(space, held);
    const result = await appendFeedMessage(db(entry.source.output.database), db(entry.source.responses.database), message, payload);
    if (!result.ok && result.error.code === "INVALID_INPUT") { if (hold) releaseAnswer(space, held); throw new RefusedWrite(result.error.message); }
    const saved = unwrap(result);
    if (hold) releaseAnswer(space, held);
    return saved;
  }

  /**
   * Where a held answer may still land: its own issuance while that is the card's latest and
   * still open. A plain card whose later revisions only appended agent replies is the same
   * request: an unanswered card's answer moves to the latest revision, and a follow-up stays
   * on the issuance it changes. Otherwise nothing is sent: the agent closed, ended or expired
   * the request ("closed"), or a newer revision changed it ("replaced").
   */
  function heldAnswerTarget(source: FeedSource, held: HeldAnswer, revisions: readonly FeedCard[], latest: FeedCard | undefined): FeedCardIdentity | "closed" | "replaced" {
    const answered = revisions.find((card) => sameIdentity(card, held));
    if (!latest || !answered || !latest.needsResponse) return "closed";
    const typed = parseSitrepCardPayload(latest.payload?.sitrep, { courier: isCourierPublisher(source) });
    // Closed on the board or resolved by its agent: the held answer is dropped. An expired ask or task, or an expired
    // plain card, still takes it; its agent may no longer be waiting for it.
    if (typed && threadClosed(typed.record)) return "closed";
    const over = typed ? undefined : lifecycleOver(latest, Date.now());
    if (over === "resolved" || over === "superseded") return "closed";
    const allowExpiredApproval = held.action === "decline" || held.action === "reissue";
    if (typed?.record.kind === "approval" && !allowExpiredApproval && typed.record.expiresAt && Date.parse(typed.record.expiresAt) <= Date.now()) return "closed";
    if (sameIdentity(latest, held)) return latest;
    if (typed || latest.payload?.sitrepThread !== undefined) return "replaced";
    let previous = answered;
    for (const card of revisions.filter((candidate) => candidate.revision > answered.revision)) {
      if (!isReplyOnlyRevision(storedRevisionEntry(source, previous), storedRevisionEntry(source, card))) return "replaced";
      previous = card;
    }
    if (!sameIdentity(previous, latest)) return "replaced";
    return held.supersedesResponseId ? answered : latest;
  }

  function loadFeed(focused?: HomeFeedEntry, options?: HomeFeedLoadOptions): Promise<HomeFeedSnapshot> {
    try { assertAccount(); }
    catch (error) { return Promise.reject(error); }
    if (options?.feed && feedLoad && feedLoad.focused === focused) return feedLoad.run;
    const load = readFeed(focused, !!options?.feed && !warm && !focused);
    // A load that failed before its registry read named the agents still
    // opens the stream so readiness can retry the load.
    void load.catch(() => { if (!sourcesKnown) { sourcesKnown = true; connect(); } });
    if (!options?.feed) return load.then(({ snapshot }) => snapshot);
    const run = load.then(({ snapshot, fingerprint, startedReady }) => {
      if (feedLoad?.run === run) {
        shown = fingerprint;
        shownReadiness = startedReady;
        warm = snapshot;
        if (snapshot.historyPending && !historyQueued) {
          historyQueued = true;
          void afterFeedFirst(async () => {
            window.setTimeout(() => {
              historyQueued = false;
              if (warm?.historyPending) wake();
            }, 50);
          });
        }
      }
      return snapshot;
    }).finally(() => { if (feedLoad?.run === run) feedLoad = undefined; });
    feedLoad = { focused, run };
    return run;
  }

  /**
   * On a device with a cached registry, start the agents' reads beside it.
   * Each agent keeps its append cursors and validated rows in memory.
   */
  async function readFeed(focused: HomeFeedEntry | undefined, recentOnly: boolean): Promise<{ snapshot: HomeFeedSnapshot; fingerprint: string; startedReady: number }> {
    const local = loadedOnce ? null : await localRead?.catch(() => null);
    let startedReady = readiness;
    const agentReads = new Map<string, Promise<AgentRead>>();
    const limitAgentRead = createConcurrencyLimiter(MAX_CONCURRENT_AGENT_READS);
    const getOrCreateReader = (source: FeedSource) => {
      const key = keyOfSource(source);
      let reader = agentReaders.get(key);
      if (!reader) {
        reader = new AgentHistoryReader(db(source.output.database), db(source.responses.database));
        // An older device copy can paint immediately, but the first read needs
        // publication rows to derive its conversations, even if nothing changed.
        if (localMeta?.conversationProjected) reader.setWarmCursor(localMeta.agentCursors?.[key]);
        agentReaders.set(key, reader);
      }
      return { key, reader };
    };
    const agentRead = (source: FeedSource) => {
      const { key, reader } = getOrCreateReader(source);
      let read = agentReads.get(key);
      if (!read) {
        // A shared read may have started before this stream's ready event.
        if (reader.reading) startedReady = -1;
        read = limitAgentRead(() => reader.read(recentOnly && !local));
        read.catch(() => {}); // awaited below while the registry still lists the agent
        agentReads.set(key, read);
      }
      return read;
    };
    for (const source of sources) void agentRead(source);
    const savedDefault = getSetting(tcw, HOME_FEED_DEFAULT_KEY);
    savedDefault.catch(() => {}); // awaited below
    let registryRead: RegistryRead;
    try {
      registryRead = await readRegistry(registry);
    } catch (error) {
      if (!(error instanceof MissingFeedRegistrySchema)) throw error;
      if (!schemaRepair) {
        clearLocalMarker(schemaMarker);
        schema = undefined;
        schemaRepair = ensureSchema().finally(() => { schemaRepair = undefined; });
      }
      await schemaRepair;
      registryRead = await readRegistry(registry);
    }
    if (!hasLocalMarker(schemaMarker)) setLocalMarker(schemaMarker);
    // The node authorizes the full resource but stores by basename. Reject
    // aliases here instead of accidentally merging two agents' databases.
    const basenames = new Set([HOME_FEED_RESOURCE.split("/").at(-1)!, THREADS_SQL_DB_NAME.split("/").at(-1)!]);
    const connectedAgents = new Set<string>();
    const registeredSources = registryRead.agents.map((row) => {
      const [id, did, label, output, responses, provenance] = row as unknown[];
      if (![id, did, label, output, responses, provenance].every((value) => typeof value === "string" && value.length)) throw new Error("Invalid Home feed registry entry");
      // Provenance is retained for the connection owner, never interpreted as
      // authority. Only the actual signed session authorizes these handles.
      const grant = parseOwnerJSON(provenance as string, "Invalid persisted Home grant provenance JSON");
      const prefix = "xyz.tinycloud.tinychat/feed";
      const token = String(output).slice(`${prefix}/feed_output_`.length);
      const expected = unwrap(feedResourceNames(prefix, token));
      if (output !== expected.outputResource || responses !== expected.responseResource) throw new Error("Invalid per-agent Home feed resource pair");
      // A local curator and the reviewer seed also write registry rows. Only the matching feed connect
      // record identifies a separate connection. Don't copy its grant into the card or infer where it ran.
      if (id === token && did !== tcw.did && grant && typeof grant === "object"
          && "cid" in grant && typeof grant.cid === "string" && grant.cid.trim()
          && "delegateDID" in grant && grant.delegateDID === did && "spaceId" in grant && grant.spaceId === space) {
        connectedAgents.add(token);
      }
      for (const resource of [output as string, responses as string]) {
        const basename = resource.split("/").at(-1)!;
        if (basenames.has(basename)) throw new Error("Home feed resources must have distinct per-agent database names");
        basenames.add(basename);
      }
      return {
        sourceId: id as string, agentDid: did as string, label: label as string,
        output: { spaceId: space, database: output as string },
        responses: { spaceId: space, database: responses as string },
      };
    });
    sources = registeredSources;
    sourcesKnown = true;
    registryLoaded = true;
    const registered = new Set(registeredSources.map(keyOfSource));
    for (const key of agentReaders.keys()) if (!registered.has(key)) agentReaders.delete(key);
    connect();
    const reads = await Promise.all(registeredSources.map(agentRead));
    const savedSetting = await savedDefault;
    assertAccount();
    const fingerprint = JSON.stringify([registryRead.tally, savedSetting, ...reads.map((read) => read.tally)]);
    const historyPending = reads.some((read) => !read.complete);
    const connectionError = streamState.streamError ? `Live updates unavailable: ${streamState.streamError.message}` : undefined;
    if (!focused && warm && !warm.focusedEntry && fingerprint === shown
        && historyPending === !!warm.historyPending && connectionError === warm.connectionError) {
      return { snapshot: warm, fingerprint, startedReady };
    }
    const sourcesMatchMeta = Boolean(
      localMeta
      && localMeta.sources.length === registeredSources.length
      && localMeta.sources.every((s, i) => keyOfSource(s) === keyOfSource(registeredSources[i]!)),
    );
    if (!focused && !historyPending && localMeta?.conversationProjected && localMeta.fingerprint === fingerprint && sourcesMatchMeta) {
      loadedOnce = true;
      return {
        snapshot: { ...localMeta.snapshot, ...(connectionError ? { connectionError } : {}) },
        fingerprint,
        startedReady,
      };
    }
    // Any agent that took the warm-cursor unchanged fast path must hydrate before assembly when registry/settings changed or a card is focused.
    const hydratedReads = await Promise.all(registeredSources.map((source, index) => {
      const read = reads[index]!;
      if (!read.unchanged) return read;
      const { key, reader } = getOrCreateReader(source);
      const full = reader.ensureFull();
      agentReads.set(key, full);
      return full;
    }));
    const readByKey = new Map(registeredSources.map((source, index) => [keyOfSource(source), hydratedReads[index]!]));
    // Archives this session has not validated yet are read beside the agents'
    // rows; both are needed only to assemble entries.
    const ownerData = archives.project(registryRead.archives, registeredSources).then((imported) => ({ imported, privateState: privateOwnerStateFromRows(registryRead.ownerEvents, imported.scopes) }));
    ownerData.catch(() => {}); // awaited below; never an unhandled rejection meanwhile
    const views = new Map<string, FeedOwnerView>();
    const events = new Map<string, HomeFeedViewEvent[]>();
    for (const row of registryRead.views) {
      const [sourceId, cardId, revision, issuanceId, kind, at, until, sequence] = row as unknown[];
      if (kind !== "seen" && kind !== "snoozed") throw new Error("Invalid Home feed view event");
      const key = JSON.stringify([sourceId, cardId, revision, issuanceId]);
      const view = views.get(key) ?? { sourceId: String(sourceId), cardId: String(cardId), revision: Number(revision), issuanceId: String(issuanceId) };
      if (kind === "seen") view.seenAt = String(at);
      if (kind === "snoozed") view.snoozedUntil = typeof until === "string" ? until : undefined;
      views.set(key, view);
      const history = events.get(key) ?? [];
      history.push({ sequence: Number(sequence), kind, createdAt: String(at), ...(typeof until === "string" ? { snoozedUntil: until } : {}) });
      events.set(key, history);
    }
    const perAgent = await Promise.all(registeredSources.map(async (source) => {
      const read = readByKey.get(keyOfSource(source)) ?? await agentRead(source);
      const historyKey = (identity: FeedCardIdentity) => JSON.stringify([source.sourceId, identity.cardId, identity.revision, identity.issuanceId]);
      const { cards, history: storedCards } = read;
      if (read.responses.some((response) => isRuleType(response.payloadType))) ruleSources.add(source.sourceId);
      const histories = new Map<string, FeedResponse[]>();
      for (const response of read.responses) {
        const key = historyKey(response);
        const history = histories.get(key) ?? [];
        history.push(response);
        histories.set(key, history);
      }
      const revisionsByCard = new Map<string, FeedCard[]>();
      for (const card of storedCards) {
        const revisions = revisionsByCard.get(card.cardId) ?? [];
        revisions.push(card);
        revisionsByCard.set(card.cardId, revisions);
      }
      const { imported, privateState } = await ownerData;
      const connected = connectedAgents.has(source.sourceId) && !isCourierPublisher(source);
      const latestKeys = new Set(cards.map((card) => ownerCardKey(source.sourceId, card)));
      const loadCard = (identity: FeedCardIdentity): HomeFeedEntry => {
        const state = read.cardState(identity);
        if (!state) throw new Error("Card issuance not found");
        const key = JSON.stringify([source.sourceId, identity.cardId, identity.revision, identity.issuanceId]);
        const entry: HomeFeedEntry = {
          source, state: redactedState(state, !!courierMessage(source, state.card.payload)),
          ...(connected && !imported.scopes.has(key) ? { connectedAgent: true } : {}),
          currentIssuance: latestKeys.has(key),
          view: views.get(key) ?? { sourceId: source.sourceId, cardId: identity.cardId, revision: identity.revision, issuanceId: identity.issuanceId },
          earlierRevisions: keptEarlierRevisions(state.card, (revisionsByCard.get(identity.cardId) ?? []).filter((card) => card.revision < identity.revision)).map((card) => redactedCard(card, !!courierMessage(source, card.payload))),
          responses: histories.get(key) ?? [],
          viewEvents: events.get(key) ?? [],
        };
        return enrichTypedEntry(entry, read, histories.get(key) ?? [], privateState.byCard, imported, privateState.groupPriorities);
      };
      const loadedEntries = cards.map(loadCard);
      loadedEntries.push(...storedCards.filter((card) => {
        const key = ownerCardKey(source.sourceId, card);
        const owner = imported.owners.get(key);
        const archivedHistory = !!(owner && (owner.answers.length || owner.claimDecisions.length || owner.threads.length || owner.states.length || owner.outboundNotes?.length || owner.heldNotes?.length || owner.deliveries.length)) || !!imported.historicalCommands.get(key)?.length;
        return !latestKeys.has(key) && (archivedHistory || card.payload?.sitrepThread !== undefined || histories.has(key) || privateState.byCard[key] !== undefined || events.get(key)?.some((event) => event.kind === "snoozed"));
      }).map(loadCard));
      const byIdentity = new Map(loadedEntries.map((entry) => [ownerCardKey(source.sourceId, entry.state.card), entry]));
      const entries: HomeFeedEntry[] = [];
      const historicalEntries: HomeFeedEntry[] = [];
      const retainedParents = new Map<string, HomeFeedEntry>();
      const officerMessages = new Map<string, { target: HomeFeedEntry; parsed: NonNullable<ReturnType<typeof parseOfficerThreadEvent>>; outputs: HomeFeedEntry[]; conflict: boolean }>();
      for (const entry of loadedEntries) {
        const event = entry.state.card.payload?.sitrepThread;
        if (event === undefined) {
          const key = ownerCardKey(source.sourceId, entry.state.card);
          if (!imported.retired.has(key)) (latestKeys.has(key) ? entries : historicalEntries).push(entry);
          continue;
        }
        if (!event || typeof event !== "object" || !("parent" in event) || !validPreparedIdentity(event.parent) || entry.state.card.needsResponse) { entries.push(entry); continue; }
        const parentKey = ownerCardKey(source.sourceId, event.parent);
        let parent = byIdentity.get(parentKey) ?? retainedParents.get(parentKey);
        if (!parent) {
          if (!read.cardState(event.parent)) { entries.push(entry); continue; }
          parent = loadCard(event.parent);
          retainedParents.set(parentKey, parent);
        }
        const typed = parseSitrepCardPayload(parent.state.card.payload?.sitrep, { courier: isCourierPublisher(parent.source) });
        const parsed = typed && typed.record.kind === parent.state.card.kind ? parseOfficerThreadEvent(event, typed.record) : null;
        const replyTo = parsed?.message.side === "officer" ? parsed.message.replyTo : undefined;
        if (!parsed || (replyTo && !parent.owner?.threads.some((message) => message.side === "sam" && message.messageId === replyTo))) { entries.push(entry); continue; }
        const key = JSON.stringify([parentKey, ownerThreadResponseKey(parsed.message)]);
        const pending = officerMessages.get(key);
        if (pending) {
          pending.outputs.push(entry);
          if (JSON.stringify(pending.parsed.message) !== JSON.stringify(parsed.message)) pending.conflict = true;
        } else officerMessages.set(key, { target: parent, parsed, outputs: [entry], conflict: false });
      }
      for (const pending of officerMessages.values()) {
        const { target, parsed, outputs } = pending;
        const existing = target.owner?.threads.find((message) => message.side === "officer" && ownerThreadResponseKey(message) === ownerThreadResponseKey(parsed.message));
        if (pending.conflict || (existing && JSON.stringify(existing) !== JSON.stringify(parsed.message))) { entries.push(...outputs); continue; }
        target.owner ??= emptySitrepOwnerData();
        if (!existing) target.owner.threads.push(parsed.message);
        const output = outputs[0];
        if (!output) throw new Error("Officer output identity is missing");
        (target.owner.threadOrigins ??= {})[ownerThreadResponseKey(parsed.message)] ??= { kind: "agent-output", sourceId: source.sourceId, cardId: output.state.card.cardId, revision: output.state.card.revision, issuanceId: output.state.card.issuanceId };
      }
      for (const parent of retainedParents.values()) {
        if (!latestKeys.has(ownerCardKey(source.sourceId, parent.state.card)) && !historicalEntries.some((entry) => sameIdentity(entry.state.card, parent.state.card))) historicalEntries.push(parent);
      }
      if (read.complete) {
        const now = Date.now();
        for (const entry of entries) {
          if (!entry.currentIssuance) continue;
          const versions = revisionsByCard.get(entry.state.card.cardId);
          if (!versions || versions.length < 2) continue;
          projectConversation(entry, versions, read.publicationSequence, (card) => {
            const key = historyKey(card);
            return byIdentity.get(key) ?? retainedParents.get(key);
          }, now);
        }
      }
      let focusedEntry: HomeFeedEntry | undefined;
      if (focused?.source.sourceId === source.sourceId) {
        const identity = focused.state.card;
        focusedEntry = loadedEntries.find((entry) => sameIdentity(entry.state.card, identity))
          ?? retainedParents.get(ownerCardKey(source.sourceId, identity)) ?? loadCard(identity);
      }
      return { sourceId: source.sourceId, entries, historicalEntries, focusedEntry, loadCard, retainedParents };
    }));
    const focusedEntry = perAgent.find((group) => group.focusedEntry)?.focusedEntry;
    if (focused && !focusedEntry) throw new Error("Focused card source is no longer registered");
    const { imported } = await ownerData;
    const related = new Map<string, HomeFeedEntry>();
    if (focusedEntry?.modelScope) {
      for (const member of imported.members.get(focusedEntry.modelScope) ?? []) {
        const key = ownerCardKey(member.sourceId, member.identity);
        if (imported.retired.has(key) || key === ownerCardKey(focusedEntry.source.sourceId, focusedEntry.state.card)) continue;
        const group = perAgent.find((candidate) => candidate.sourceId === member.sourceId);
        if (!group) throw new Error("Focused historical relationship has no registered source");
        const existing = [...group.entries, ...group.historicalEntries].find((entry) => ownerCardKey(entry.source.sourceId, entry.state.card) === key) ?? group.retainedParents.get(key);
        const entry = existing ?? group.loadCard(member.identity);
        related.set(key, { ...entry, modelScope: focusedEntry.modelScope });
      }
    }
    const all = new Map(perAgent.flatMap((group) => group.entries).map((entry) => [ownerCardKey(entry.source.sourceId, entry.state.card), entry]));
    if (focusedEntry) all.set(ownerCardKey(focusedEntry.source.sourceId, focusedEntry.state.card), focusedEntry);
    const sitrep = combineOwnerData([...all.values()].flatMap((entry) => entry.owner ? [entry.owner] : []));
    const defaultSelector: FeedSelector = savedSetting === "information" || savedSetting === "both" ? savedSetting : "needs-action";
    const entries = perAgent.flatMap((group) => group.entries);
    const historicalEntries = perAgent.flatMap((group) => group.historicalEntries);
    loadedOnce = true;
    // The device's copy for the next open: the feed itself, not the card
    // the user happens to have open or a transient connection error.
    assertAccount();
    const base = { entries, historicalEntries, settings: { defaultSelector }, sitrep };
    if (!historyPending && (!localMeta?.conversationProjected || fingerprint !== localMeta.fingerprint)) {
      const agentCursors: Record<string, AgentCursorCheckpoint> = {};
      for (const source of registeredSources) {
        const key = keyOfSource(source);
        const cp = agentReaders.get(key)?.exportCursor();
        if (cp) agentCursors[key] = cp;
      }
      const nextLocal: LocalFeed = {
        snapshot: base,
        sources: registeredSources,
        fingerprint,
        conversationProjected: true,
        ...(Object.keys(agentCursors).length ? { agentCursors } : {}),
      };
      localMeta = nextLocal;
      void writeLocalProjection<LocalFeed>(tcw, "home-feed", localKey, nextLocal);
    }
    return {
      // Optional fields only when they hold something: the device copy (`base`) has none of them, so an unchanged load
      // compares equal to it on the first network load after a reopen and the Feed is not rendered a second time.
      snapshot: { ...base, ...(historyPending ? { historyPending } : {}), ...(related.size ? { relatedEntries: [...related.values()] } : {}), ...(focusedEntry ? { focusedEntry } : {}), ...(connectionError ? { connectionError } : {}) },
      fingerprint,
      startedReady,
    };
  }

  return {
    load: (focused, options) => loadFeed(focused, options),
    currentSnapshot() { assertAccount(); return warm; },
    registeredSources() { assertAccount(); return registryLoaded ? sources : null; },
    cached() {
      assertAccount();
      if (warm) return Promise.resolve(warm);
      if (localRead) return localRead;
      localReads++;
      localRead = readLocalProjection<LocalFeed>(tcw, "home-feed", localKey).then((local) => {
        if (local) {
          localMeta = local.value;
          sourcesKnown = true;
          if (!loadedOnce && !sources.length) sources = local.value.sources;
        }
        return local?.value.snapshot ?? null;
      }).finally(() => {
        localReads--;
        connect();
      });
      return localRead;
    },
    saveResponse,
    holdsAnswer(entry, responseId) {
      const card = entry.state.card;
      return isHeld(space, { sourceId: entry.source.sourceId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, responseId });
    },
    sendOwnerAction: (entry, action, options) => writeOwnerAction(entry, action, new Date().toISOString(), crypto.randomUUID(), !!options?.hold),
    sendCardRating: (entry, rating, options) => writeCardRating(entry, rating, options?.createdAt ?? new Date().toISOString(), options?.responseId ?? crypto.randomUUID(), !!options?.hold),
    async flushHeldAnswers() {
      const outcomes: HeldAnswerOutcome[] = [];
      // Oldest first, so the agent hears owner actions in the order they were made.
      for (const held of heldAnswers(space).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        // Cleared meanwhile (sign-out gave up on this flush): an entry that hasn't started is never sent.
        if (!isHeld(space, held)) continue;
        const source = sources.find((candidate) => candidate.sourceId === held.sourceId);
        // Its agent is no longer connected: no card is left to answer or to tell, and none to carry a "Not sent" line,
        // so an answer is kept as a notice of its own (shown until dismissed). An owner action has nothing to say.
        if (!source) {
          if (!held.ownerAction && !held.cardRating) {
            recordUnsentAnswer(space, { sourceId: held.sourceId, cardId: held.cardId, revision: held.revision, issuanceId: held.issuanceId, outcome: "disconnected", at: new Date().toISOString(), ...(held.text ? { text: held.text } : {}), ...(held.choiceLabel ? { choiceLabel: held.choiceLabel } : {}), ...(held.agent ? { agent: held.agent } : {}) });
            outcomes.push({ sourceId: held.sourceId, cardId: held.cardId, outcome: "disconnected", ...(held.text ? { text: held.text } : {}), ...(held.choiceLabel ? { choiceLabel: held.choiceLabel } : {}), ...(held.agent ? { agent: held.agent } : {}) });
          }
          releaseAnswer(space, held);
          continue;
        }
        const output = db(source.output.database);
        const responses = db(source.responses.database);
        try {
          if (held.ownerAction) {
            // An owner action tells the agent what the owner did to the revision they saw, so it goes to that exact
            // identity, unchanged (same responseId and time: a write that already landed is matched, not doubled).
            // A snooze that has already ended has nothing left to say. No outcome is shown for either.
            if (held.ownerAction.type === "feed.snooze" && Date.parse(held.ownerAction.until) <= Date.now()) { releaseAnswer(space, held); continue; }
            const read = await getFeedCardState(output, responses, held);
            if (!read.ok && read.error.code === "NOT_FOUND") { releaseAnswer(space, held); continue; }
            const state = unwrap(read);
            // Again right before the write: only a write already started may finish after a clear.
            if (!isHeld(space, held)) continue;
            try {
              await writeOwnerAction({ source, state, view: { sourceId: source.sourceId, cardId: held.cardId, revision: held.revision, issuanceId: held.issuanceId } }, held.ownerAction, held.at, held.responseId, false);
            } catch (error) {
              if (!(error instanceof RefusedWrite)) throw error;
            }
            releaseAnswer(space, held);
            continue;
          }
          if (held.cardRating) {
            const read = await getFeedCardState(output, responses, held);
            if (!read.ok && read.error.code === "NOT_FOUND") { releaseAnswer(space, held); continue; }
            const state = unwrap(read);
            if (!isHeld(space, held)) continue;
            let sent = false;
            try {
              await writeCardRating({ source, state, view: { sourceId: source.sourceId, cardId: held.cardId, revision: held.revision, issuanceId: held.issuanceId } }, held.cardRating, held.at, held.responseId, false);
              sent = true;
            } catch (error) {
              if (!(error instanceof RefusedWrite)) throw error;
            }
            releaseAnswer(space, held);
            if (sent) outcomes.push({ sourceId: held.sourceId, cardId: held.cardId, kind: "rating", outcome: "sent" });
            continue;
          }
          const stored = (await allResponses(responses)).filter((response) => response.cardId === held.cardId && response.kind !== "message");
          // The write started before the page closed may have landed: then it is already sent.
          if (stored.some((response) => response.responseId === held.responseId)) { releaseAnswer(space, held); continue; }
          const revisions = (await cardHistory(output)).filter((card) => card.cardId === held.cardId).sort((a, b) => a.revision - b.revision);
          const latest = unwrap(await listFeedCards(output)).find((card) => card.cardId === held.cardId);
          // Shown on the page as the card the answer was refused on: redacted as every card the store hands out is.
          const answeredRevision = revisions.find((card) => sameIdentity(card, held));
          const answeredCourier = !!courierMessage(source, answeredRevision?.payload);
          const answered = answeredRevision && redactedCard(answeredRevision, answeredCourier);
          const label = held.choiceId && answered ? optionLabel(answered, held.choiceId, isCourierPublisher(source)) : undefined;
          const refusal = (outcome: "closed" | "replaced" | "refused"): HeldAnswerOutcome => ({
            sourceId: held.sourceId, cardId: held.cardId, outcome,
            ...(label ? { choiceLabel: label } : {}),
            ...(!label && held.text ? { text: held.text } : {}),
            ...(outcome === "replaced" && answered ? { answered: storedRevisionEntry(source, answered) } : {}),
          });
          // Never silent: the answer is kept as "Not sent" in the same step that releases the held entry, so no page
          // that closes, remounts or loses its source while this flush finishes can lose what the owner said.
          const refuse = (outcome: "closed" | "replaced" | "refused") => {
            recordUnsentAnswer(space, {
              sourceId: held.sourceId, cardId: held.cardId, revision: held.revision, issuanceId: held.issuanceId, outcome, at: new Date().toISOString(),
              ...(label ? { choiceLabel: label } : {}), ...(!label && held.text ? { text: held.text } : {}),
            });
            releaseAnswer(space, held);
            outcomes.push(refusal(outcome));
          };
          const target = heldAnswerTarget(source, held, revisions, latest);
          if (typeof target === "string") { refuse(target); continue; }
          // Nothing newer may be overwritten: the owner may have answered since, on another device or tab.
          // A held answer goes only to a card not answered from its answered revision on; a held follow-up
          // only while the answer it replaces is still the newest on its issuance.
          const newest = stored.filter((response) => sameIdentity(response, held)).sort((a, b) => a.sequence - b.sequence).at(-1);
          // An answer a rule gave is not the owner's: what the owner said still goes, as a change of it (saveResponse).
          const byRule = stored.filter((response) => response.payloadType === RULE_ANSWER_TYPE);
          if (byRule.length) ruleSources.add(source.sourceId);
          const newer = held.supersedesResponseId
            ? newest?.responseId !== held.supersedesResponseId
            : stored.some((response) => response.revision >= held.revision && !byRule.includes(response));
          // The card shows that newer answer; nothing else to say.
          if (newer) { releaseAnswer(space, held); continue; }
          const state = unwrap(await getFeedCardState(output, responses, target));
          // Again right before the write: only a write already started may finish after a clear.
          if (!isHeld(space, held)) continue;
          try {
            const rebuilt = rebuildAnswer(held, state.card, isCourierPublisher(source));
            await saveResponse({ source, state, view: { sourceId: source.sourceId, cardId: target.cardId, revision: target.revision, issuanceId: target.issuanceId } }, rebuilt.response, rebuilt.payload);
          } catch (error) {
            // The feed's definitive no: the request no longer takes this answer.
            if (error instanceof RefusedWrite) { refuse("refused"); continue; }
            throw error;
          }
          releaseAnswer(space, held);
          clearUnsentAnswer(space, held.sourceId, held.cardId);
          const finalApproval = held.action === "code" || held.action === "done" || held.action === "decline";
          outcomes.push({ sourceId: held.sourceId, cardId: held.cardId, outcome: "sent", ...(finalApproval ? { agent: held.agent ?? source.label } : {}) });
        } catch {
          // A failed transport keeps the answer for the next launch, and says so: the owner is told it is not sent yet.
          if (!held.ownerAction && !held.cardRating && isHeld(space, held)) outcomes.push({ sourceId: held.sourceId, cardId: held.cardId, outcome: "held", ...(held.text ? { text: held.text } : {}) });
        }
      }
      // Beside this launch's own: what an earlier launch's flush kept and the owner has not yet seen.
      const reported = new Set(
        outcomes
          .filter((outcome) => outcome.kind !== "rating")
          .map((outcome) => JSON.stringify([outcome.sourceId, outcome.cardId])),
      );
      for (const unsent of unsentAnswers(space)) {
        if (reported.has(JSON.stringify([unsent.sourceId, unsent.cardId])) || (unsent.outcome !== "disconnected" && !sources.some((candidate) => candidate.sourceId === unsent.sourceId))) continue;
        outcomes.push({
          sourceId: unsent.sourceId, cardId: unsent.cardId, outcome: unsent.outcome,
          ...(unsent.choiceLabel ? { choiceLabel: unsent.choiceLabel } : {}), ...(unsent.text ? { text: unsent.text } : {}), ...(unsent.agent ? { agent: unsent.agent } : {}),
        });
      }
      return outcomes;
    },
    dismissUnsentAnswer(sourceId, cardId) { clearUnsentAnswer(space, sourceId, cardId); },
    /**
     * The owner's rules, read from each agent's response database (owner-written, agent-readable): every feed.rule
     * message, with its private payload. A malformed record is left out (it never becomes a rule); a read that fails
     * fails the list, so a revocation is never silently missing.
     */
    async listRules() {
      assertAccount();
      const { parseRule } = await import("./feedRules");
      const records: FeedRuleRecord[] = [];
      for (const source of sources) {
        const responses = db(source.responses.database);
        for (const response of await allResponses(responses)) {
          if (response.kind !== "message" || response.payloadType !== RULE_MESSAGE_TYPE || response.payloadVersion !== 1) continue;
          // An unreadable record fails the whole read (retried on the next refresh): a revocation is never skipped.
          const read = unwrap(await readFeedResponsePayload(responses, response));
          const rule = read?.type === RULE_MESSAGE_TYPE ? parseRule(read.data, response) : undefined;
          if (rule) ruleSources.add(source.sourceId);
          if (rule) records.push({ sourceId: source.sourceId, agent: source.label, rule, response: { responseId: response.responseId, cardId: response.cardId, revision: response.revision, issuanceId: response.issuanceId, createdAt: response.createdAt } });
        }
      }
      return records;
    },
    answerByRule,
    async sendMessage(entry, message, payload) {
      assertEntryScope(entry, message);
      // Rules and reasons (feedRules.ts, loaded here on demand): checked against the safety floor and the exact card
      // before any write.
      if (payload && (isRuleType(payload.type) || payload.type === REASON_MESSAGE_TYPE)) {
        const { ownerTeachRefusal } = await import("./feedRules");
        const teach = ownerTeachRefusal(entry.state.card, message, payload);
        if (teach) throw new RefusedWrite(`Not saved: ${teach}`);
      }
      if (payload?.type === CARD_RATING_MESSAGE_TYPE) {
        const refusal = cardRatingRefusal(message, payload);
        if (refusal) throw new RefusedWrite(refusal);
      }
      if (payload?.type.startsWith("sitrep.")) {
        const typed = parseSitrepCardPayload(entry.state.card.payload?.sitrep, { courier: isCourierPublisher(entry.source) });
        if (!typed || payload.version !== 1) throw new Error("Unsupported typed card message");
        const action = validateSitrepAction(typed.record, payload.type, payload.data, new Date().toISOString());
        if (action.type === "sitrep.answer" || action.type === "sitrep.claim") throw new Error("Question decisions must use the answer action");
        if (action.type === "sitrep.state" && (action.value.notes !== undefined || action.value.snoozes !== undefined || action.value.snoozedUntil !== undefined || action.value.priority !== undefined || action.value.seenAt !== undefined || action.value.dismissedAt !== undefined || Object.keys(action.value.steps).length)) throw new Error("Private owner state cannot enter agent-readable messages");
        if (action.type === "sitrep.thread" && action.delivery) {
          const approved = (await archives.load(sources)).routes.get(ownerCardKey(entry.source.sourceId, entry.state.card));
          if (!approved || action.delivery.targets.some((target) => !approved.receiptRecipients.some((recipient) => recipient.recipientKey === target.recipientKey && recipient.runtimeTarget?.agentId === target.agentId && recipient.runtimeTarget.provider === target.provider))) throw new Error("Message destination is not an owner-approved runtime mapping");
        }
        if (action.type === "sitrep.thread" && action.value.resendOf) {
          const originalId = action.value.resendOf;
          if (!entry.owner?.threads.some((message) => message.side === "sam" && message.messageId === originalId && message.kind === typed.record.kind && message.id === typed.record.id)) throw new Error("Original immutable message is not available for an explicit resend");
        }
        message = { ...message, text: safeSitrepActionSummary(action) };
      }
      return unwrap(await appendFeedMessage(db(entry.source.output.database), db(entry.source.responses.database), message, payload));
    },
    async saveOwnerState(entry, event) { assertEntryScope(entry); await ensureSchema(); await savePrivateOwnerState(registry, entry, event); wake(); },
    async saveHeldNote(entry, note) { assertEntryScope(entry); await ensureSchema(); await savePrivateHeldNote(registry, entry, note); wake(); },
    async setGroupPriority(entry, group, on) { assertEntryScope(entry); await ensureSchema(); await savePrivateGroupPriority(registry, entry, group, on); wake(); },
    markSeen: (entry) => appendView(entry, "seen"),
    snooze: (entry, until) => appendView(entry, "snoozed", until),
    async setDefaultSelector(selector) { assertAccount(); await setSetting(tcw, HOME_FEED_DEFAULT_KEY, selector); },
    reconnect,
    readBody: (key, signal) => import("./readFeedBody").then((m) => m.readFeedBody(tcw, space, key, signal)),
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        dispatchStream({ type: "first_listener_joined" });
        document.addEventListener("visibilitychange", foreground);
        window.addEventListener("online", reconnect);
        renewal ??= window.setInterval(() => { if (document.visibilityState !== "hidden") connect(true); }, RECONCILE_MS);
        connect(streamState.streamError !== undefined);
        if (needsRefresh || warm?.historyPending) wake();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        window.clearTimeout(wakeTimer); wakeTimer = undefined;
        dispatchStream({ type: "last_listener_left" });
      };
    },
  };
}

/** How long sign-out waits for this space's held answers to go before clearing them anyway. */
export const SIGN_OUT_FLUSH_MS = 3000;

/**
 * At sign-out, with the session still live: one try, at most `boundMs`, to send this space's held
 * answers through the same flush as a launch (the same checks, expiry included). Then every one is
 * cleared, sent or not, also after a failure or the bound. Nothing held: no request at all.
 * A flush still running at the bound finishes only the write it already started: the flush skips
 * every entry that is no longer held, so clearing the outbox stops the rest.
 *
 * `keepUnsent` (an expired or refused session): what the try does not send stays held under this
 * space, for this account's next launch. A flush still running at the bound goes on with this
 * account's own client, into this space only, until it ends or that client's writes fail.
 */
export async function settleHeldAnswersForSignOut(tcw: TinyCloudWeb, boundMs = SIGN_OUT_FLUSH_MS, options: { keepUnsent?: boolean } = {}): Promise<void> {
  const space = tcw.spaceId;
  if (!space) return;
  let timer: number | undefined;
  try {
    if (!heldAnswers(space).length) return;
    await Promise.race([
      (async () => {
        const source = createHomeFeedSource(tcw);
        await source.load();
        await source.flushHeldAnswers?.();
      })(),
      new Promise<void>((resolve) => { timer = window.setTimeout(resolve, boundMs); }),
    ]);
  } catch { /* Not sent: cleared below all the same, or kept for the next launch. */ }
  finally {
    window.clearTimeout(timer);
    if (!options.keepUnsent) clearHeldAnswers(space);
  }
}
