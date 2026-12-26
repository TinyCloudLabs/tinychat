import { AffinityState, type AffinityEvent } from "./affinity";
import { FEATURE_NAMES, featureVector } from "./features";
import { fitLogistic, type Example } from "./logistic";
import type { RankSession, RankerModelV1 } from "./types";
import { urgentTier } from "./urgent";

const HOUR_MS = 3_600_000;
/** A card left alone counts as "not now" only after a full day. Until then its outcome is unknown and it teaches nothing. */
export const NEGATIVE_AFTER_MS = 24 * HOUR_MS;
const FAST_MS = 30 * 60_000;

const ACTED_WEIGHT = 1;
const FAST_ACTED_WEIGHT = 1.25;
const LEFT_ALONE_WEIGHT = 0.7;
/** An opened card is mostly a yes: 0.7 of its 0.6 weight counts as one, the rest as a no. */
const OPENED_YES_WEIGHT = 0.42;
const OPENED_NO_WEIGHT = 0.18;

/**
 * Learns from visits, using only what was known at `nowMs`. Each visit's inputs are built from the rates as they stood
 * when that visit started, so a card's own outcome never reaches its own inputs.
 */
export function trainRanker(sessions: readonly RankSession[], nowMs: number): RankerModelV1 | null {
  const past = sessions.filter((session) => session.startMs < nowMs).sort((a, b) => a.startMs - b.startMs);
  const actedAt = new Map<string, number>();
  for (const session of past) {
    for (const [key, outcome] of Object.entries(session.outcomes)) {
      if (outcome.atMs <= nowMs) actedAt.set(key, Math.min(actedAt.get(key) ?? Number.POSITIVE_INFINITY, outcome.atMs));
    }
  }

  const affinity = new AffinityState();
  let pending: { atMs: number; event: AffinityEvent }[] = [];
  const settle = (untilMs: number) => {
    pending.sort((a, b) => a.atMs - b.atMs);
    const ready = pending.filter((entry) => entry.atMs <= untilMs);
    pending = pending.filter((entry) => entry.atMs > untilMs);
    for (const { atMs, event } of ready) affinity.observe(event, atMs);
  };

  const examples: Example[] = [];
  const labeled = new Set<string>();
  for (const session of past) {
    settle(session.startMs);
    for (const item of session.items) {
      const target = { agent: item.agent, cardType: item.cardType, windowId: session.windowId };
      const outcome = session.outcomes[item.key];
      const settledAt = session.startMs + NEGATIVE_AFTER_MS;
      const known = outcome && outcome.atMs <= nowMs ? outcome : undefined;
      // Acted on within the day after this visit: neither a yes for this visit nor a no.
      const leftAlone = !known && settledAt <= nowMs && !((actedAt.get(item.key) ?? Number.POSITIVE_INFINITY) <= settledAt);
      if (!known && !leftAlone) continue;
      const waited = known ? known.atMs - Date.parse(item.createdAt) : Number.NaN;
      // The pinned top is fixed, so its cards teach the rates but not the order.
      if (urgentTier(item, session.startMs) === null) {
        const x = featureVector(item, affinity.read(target, session.startMs), session.startMs);
        labeled.add(item.key);
        if (known?.gain === 1) examples.push({ x, y: 1, weight: waited < FAST_MS ? FAST_ACTED_WEIGHT : ACTED_WEIGHT });
        else if (known) examples.push({ x, y: 1, weight: OPENED_YES_WEIGHT }, { x, y: 0, weight: OPENED_NO_WEIGHT });
        else examples.push({ x, y: 0, weight: LEFT_ALONE_WEIGHT });
      }
      pending.push(known
        ? { atMs: known.atMs, event: { ...target, acted: known.gain, ...(Number.isFinite(waited) ? { hoursToAct: waited / HOUR_MS } : {}) } }
        : { atMs: settledAt, event: { ...target, acted: 0 } });
    }
  }
  settle(nowMs);

  const fit = fitLogistic(examples);
  if (!fit) return null;
  return { version: 1, features: FEATURE_NAMES, ...fit, affinity: affinity.snapshot(), labeled: labeled.size, trainedAtMs: nowMs };
}

/** True when this build can read the stored model: same version, same inputs in the same order, only finite numbers. */
export function isUsableModel(value: unknown): value is RankerModelV1 {
  const model = value as RankerModelV1 | null;
  if (!model || typeof model !== "object" || model.version !== 1) return false;
  const columns = [model.weights, model.means, model.scales];
  return Array.isArray(model.features)
    && model.features.length === FEATURE_NAMES.length
    && model.features.every((name, index) => name === FEATURE_NAMES[index])
    && columns.every((column) => Array.isArray(column) && column.length === FEATURE_NAMES.length && column.every(Number.isFinite))
    && [model.bias, model.labeled, model.trainedAtMs].every(Number.isFinite)
    && [model.affinity?.rates, model.affinity?.speeds].every((rows) => Array.isArray(rows)
      && rows.every((row) => Array.isArray(row) && typeof row[0] === "string" && row.slice(1).length === 3 && row.slice(1).every(Number.isFinite)));
}
