// One round of background work for an account whose "For you" may learn: log finished visits, take a first look at new
// cards, learn again when it is time. Each step stands alone, so a failed model call costs a first look, not the round.
import { rankableItem, urgentTier } from "@tinyboilerplate/core/feed/ranker";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import type { FeedPolicyV1 } from "../adaptive/types";
import { FIRST_LOOK_BATCH, type ReadFirstLooks } from "./firstLook";
import { cardContentHash } from "./history";
import type { LearnedState } from "./learn";
import type { LearnRunner } from "./learnRunner";
import {
  firstLookKey,
  KEPT_VISITS,
  readFirstLooks,
  readLearnedState,
  readVisitLog,
  readVisits,
  RETENTION_MS,
  saveFirstLooks,
  saveLearnedState,
  saveVisits,
  type StoredFirstLook,
} from "./store";
import { rebuildVisits, VISIT_GAP_MS, type CardHistory, type VisitCard } from "./visits";

const DAY_MS = 86_400_000;
/** Learn again after this many new outcomes, or after a day. */
export const NEW_OUTCOMES_TO_LEARN = 10;
/** At most this many cards get a first look in one round; the newest go first and the rest wait for the next. */
export const FIRST_LOOKS_PER_ROUND = 40;

export interface LearnedOrder {
  state: LearnedState | null;
  /** By firstLookKey, for the cards open now. */
  firstLooks: Map<string, StoredFirstLook>;
}

export interface RefreshInput {
  db: FeedDatabase;
  history: readonly CardHistory[];
  policy: FeedPolicyV1;
  /** How the owner described their feed. */
  feedRules: string;
  nowMs: number;
  look: ReadFirstLooks;
  learn: LearnRunner;
  signal: AbortSignal;
}

interface OpenCard { cardKey: string; contentHash: string; card: VisitCard; createdMs: number; urgent: boolean }

const time = (value: unknown) => (typeof value === "string" ? Date.parse(value) : Number.NaN);

/** The newest revision of every card the owner can still act on. */
export function openCards(history: readonly CardHistory[], nowMs: number): OpenCard[] {
  return history.flatMap(({ key, sourceId, revisions, leftMs }) => {
    const newest = [...revisions].sort((a, b) => b.sequence - a.sequence)[0];
    if (!newest || leftMs !== undefined) return [];
    const { card, createdMs } = newest;
    const { resolution, withdrawn, priority, deadline, expiresAt } = card.payload;
    if (resolution || withdrawn || time(expiresAt) <= nowMs) return [];
    const item = rankableItem(card, {
      key,
      sourceId,
      needsResponse: card.needsResponse,
      ...(typeof priority === "number" ? { priority } : {}),
      ...(typeof deadline === "string" ? { deadline } : {}),
    });
    return [{ cardKey: key, contentHash: cardContentHash(card), card, createdMs, urgent: urgentTier(item, nowMs) !== null }];
  });
}

async function takeFirstLooks(input: RefreshInput, open: readonly OpenCard[], known: Map<string, StoredFirstLook>): Promise<void> {
  const waiting = open
    .filter(({ urgent, cardKey, contentHash }) => !urgent && !known.has(firstLookKey(cardKey, contentHash)))
    .sort((a, b) => b.createdMs - a.createdMs)
    .slice(0, FIRST_LOOKS_PER_ROUND);
  for (let start = 0; start < waiting.length && !input.signal.aborted; start += FIRST_LOOK_BATCH) {
    const batch = waiting.slice(start, start + FIRST_LOOK_BATCH);
    const looks = await input.look(batch.map(({ card }) => card), input.feedRules, input.signal);
    const scoredAtMs = Date.now();
    const rows = [...looks].map(([index, look]) => ({ cardKey: batch[index]!.cardKey, contentHash: batch[index]!.contentHash, look: { ...look, scoredAtMs } }));
    await saveFirstLooks(input.db, rows);
    for (const { cardKey, contentHash, look } of rows) known.set(firstLookKey(cardKey, contentHash), look);
  }
}

async function logVisits(input: RefreshInput, known: ReadonlyMap<string, StoredFirstLook>): Promise<number> {
  const { db, history, policy, nowMs } = input;
  const log = await readVisitLog(db);
  // A first look taken after a visit began was not there to order it, and would tell the model how the visit ended.
  const visits = rebuildVisits(history, policy, (key, card, startMs) => {
    const look = known.get(firstLookKey(key, cardContentHash(card)));
    return look && look.scoredAtMs <= startMs ? { score: look.score, topic: look.topic } : undefined;
  });
  const finished = visits.map(({ session }) => session)
    .filter((session) => session.endMs + VISIT_GAP_MS < nowMs && session.startMs >= nowMs - RETENTION_MS)
    .slice(-KEPT_VISITS)
    // Two visits always start further apart than this. An answer that synced late can move a start, not add a visit.
    .filter((session) => ![...log.starts].some((start) => Math.abs(start - session.startMs) < VISIT_GAP_MS));
  await saveVisits(db, finished, nowMs);
  return log.outcomes + finished.reduce((sum, session) => sum + Object.keys(session.outcomes).length, 0);
}

export async function refreshLearnedOrder(input: RefreshInput): Promise<LearnedOrder> {
  const { db, history, nowMs, signal } = input;
  const known = await readFirstLooks(db);
  const outcomes = await logVisits(input, known);

  let state = await readLearnedState(db);
  const due = !state || nowMs - state.trainedAtMs >= DAY_MS || outcomes - state.outcomes >= NEW_OUTCOMES_TO_LEARN;
  if (due && outcomes > 0 && !signal.aborted) {
    state = await input.learn(await readVisits(db), nowMs);
    await saveLearnedState(db, state);
  }

  const open = openCards(history, nowMs);
  await takeFirstLooks(input, open, known).catch((error: unknown) => {
    if (!signal.aborted) console.warn("First look at new Feed cards stopped", error instanceof Error ? error.name : "error");
  });
  const shown = new Set(open.map(({ cardKey, contentHash }) => firstLookKey(cardKey, contentHash)));
  return { state, firstLooks: new Map([...known].filter(([key]) => shown.has(key))) };
}
