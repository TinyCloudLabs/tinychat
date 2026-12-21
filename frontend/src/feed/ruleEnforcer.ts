// Applies the owner's approved rules (feedRules.ts), from the owner's own app.
//
// Why here: only the owner's session can write an agent's response database, so an answer a rule gives reaches the agent
// exactly as a tap does, whoever publishes the cards. Agents need no rule code of their own.
//
// Every decision is made on data read for it, never on the page's snapshot: the card as its agent last published it, and
// the agent's whole rule record. The write then goes in only if nothing at all was added to the response database since
// that read (a revocation, an answer, another device), in the same transaction, so a changed answer to "may this rule
// answer?" is always seen. Anything unreadable, conflicting or unexpected leaves the card to the owner.
import { feedCardSchema, type FeedCard, type FeedDatabase, type FeedResponse } from "@tinycloud/sdk-services/feed";
import { CARD_RATING_MESSAGE_TYPE } from "./cardRatingNames";
import { RULE_ANSWER_TYPE, RULE_MESSAGE_TYPE } from "./feedRuleNames";
import { parseRule, ruleConditionOf, sameCondition, type FeedRule, type FeedRuleRecord } from "./feedRules";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { rulesFor, ruleViews } from "./ruleSuggest";
import { isSetupChoice } from "./setupChoice";

const PRIVATE = { redactErrors: true } as const;
/** Other writes to the same agent's responses can land between the read and the write; each one means reading again. */
const TRIES = 3;

type Identity = Pick<FeedCard, "cardId" | "revision" | "issuanceId">;

/** One id per card issuance, so every tab and device that applies a rule to it writes the same single row. */
export const ruleAnswerId = (card: Identity) => `rule:${JSON.stringify([card.cardId, card.revision, card.issuanceId])}`;

/** The one rule that may answer this card now, from the agent's complete rule records; undefined leaves it to the owner. */
export function decidingRule(card: FeedCard, sourceId: string, records: readonly FeedRuleRecord[], now: number): FeedRule | undefined {
  const condition = ruleConditionOf(card);
  // A post is answered question by question on its page (postAnswers.ts); a rule only ever gives one choice.
  if (!condition || card.payload?.page !== undefined) return undefined;
  const views = ruleViews(records, now);
  // An id whose records disagree is not trusted, whichever of its records is about cards like this one.
  const untrusted = new Set(views.filter((view) => view.status === "outside-floor").map((view) => view.rule.id));
  if (records.some((item) => untrusted.has(item.rule.id) && sameCondition(item.rule.condition, condition))) return undefined;
  const matches = rulesFor(card, sourceId, views, now);
  if (matches.length !== 1) return undefined;
  const { rule } = matches[0]!;
  // Two choices under one id: which one the rule means is not certain.
  return card.choices!.filter((choice) => choice.id === rule.action.choiceId).length === 1 ? rule : undefined;
}

interface ResponseState {
  /** The newest sequence when this was read: the write needs it unchanged. */
  top: number;
  /** This issuance's rule answer, when it is already there. */
  answer?: FeedResponse;
  /** The owner, or an earlier rule answer, already spoke on this card. */
  spoken: boolean;
  /** Every rule record of this agent; undefined when any of them can't be read. */
  records?: FeedRuleRecord[];
}

async function readResponses(responses: FeedDatabase, entry: HomeFeedEntry): Promise<ResponseState> {
  const { card } = entry.state;
  // One statement, so every row belongs to the same moment as `top`.
  const read = await responses.query<string | number | null>(
    `SELECT t.top, r.sequence, r.response_id, r.card_id, r.response_json, p.payload_type, p.payload_version,
      CASE WHEN p.payload_type LIKE 'feed.rule%' THEN p.payload_json END
      FROM (SELECT ifnull(max(sequence), 0) AS top FROM feed_responses) t
      LEFT JOIN (feed_responses r LEFT JOIN feed_response_payloads p ON p.response_id = r.response_id)
        ON r.card_id = ? OR (p.payload_type LIKE 'feed.rule%' AND p.payload_type <> ?)
      ORDER BY r.sequence`,
    [card.cardId, RULE_ANSWER_TYPE], PRIVATE,
  );
  if (!read.ok) throw new Error("Could not read the rules for this card");
  const state: ResponseState = { top: Number(read.data.rows[0]?.[0] ?? Number.NaN), spoken: false };
  if (!Number.isSafeInteger(state.top)) throw new Error("Could not read the rules for this card");
  let records: FeedRuleRecord[] | undefined = [];
  for (const [, sequence, responseId, cardId, json, type, version, payloadJson] of read.data.rows) {
    if (responseId === null) continue;
    if (responseId === ruleAnswerId(card) && type === RULE_ANSWER_TYPE) { state.answer = { ...JSON.parse(String(json)) as FeedResponse, sequence: Number(sequence), payloadType: type, payloadVersion: Number(version) }; continue; }
    if (typeof type === "string" && type.startsWith(RULE_MESSAGE_TYPE) && type !== RULE_ANSWER_TYPE) {
      const item = type === RULE_MESSAGE_TYPE && version === 1 ? ruleRecord(entry, String(json), String(payloadJson)) : undefined;
      if (item) records?.push(item); else records = undefined;
    } else if (cardId === card.cardId && type !== CARD_RATING_MESSAGE_TYPE) state.spoken = true;
  }
  return { ...state, ...(records ? { records } : {}) };
}

function ruleRecord(entry: HomeFeedEntry, json: string, payloadJson: string): FeedRuleRecord | undefined {
  try {
    const response = JSON.parse(json) as FeedResponse;
    const rule = response.kind === "message" ? parseRule(JSON.parse(payloadJson), response) : undefined;
    return rule && { sourceId: entry.source.sourceId, agent: entry.source.label, rule, response };
  } catch { return undefined; }
}

/** The card as its agent last published it, or undefined when it can't be read or this entry is no longer its latest. */
async function latestCard(output: FeedDatabase, card: Identity): Promise<FeedCard | undefined> {
  const read = await output.query<string>("SELECT card_json FROM feed_cards WHERE card_id = ? ORDER BY sequence DESC LIMIT 1", [card.cardId], PRIVATE);
  if (!read.ok) throw new Error("Could not read the latest card");
  let json: unknown;
  try { json = JSON.parse(String(read.data.rows[0]?.[0])); } catch { return undefined; }
  const parsed = feedCardSchema.safeParse(json);
  const latest = parsed.success ? parsed.data as FeedCard : undefined;
  return latest?.cardId === card.cardId && latest.revision === card.revision && latest.issuanceId === card.issuanceId ? latest : undefined;
}

/**
 * Answers the card by the owner's rule when exactly one approved, active rule covers it, and returns that answer (also
 * when another tab or device wrote it first). Undefined: no rule may answer, so the card waits for the owner. Throws when
 * a read or the write fails: nothing was answered, and the card waits as it did.
 * `leaveAlone` is asked before the reads and once more, synchronously, right before the write.
 */
export async function answerByRule(
  databases: { output: FeedDatabase; responses: FeedDatabase }, entry: HomeFeedEntry, leaveAlone: () => boolean,
): Promise<FeedResponse | undefined> {
  // A setup card has its own one-slot answer (setupChoice.ts).
  if (isSetupChoice(entry)) return undefined;
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (leaveAlone()) return undefined;
    const [card, state] = await Promise.all([latestCard(databases.output, entry.state.card), readResponses(databases.responses, entry)]);
    if (state.answer) return state.answer;
    if (!card || state.spoken || !state.records) return undefined;
    const now = new Date();
    const rule = decidingRule(card, entry.source.sourceId, state.records, now.getTime());
    if (!rule || leaveAlone()) return undefined;
    const responseId = ruleAnswerId(card);
    // Keys in order, as the SDK stores them.
    const header = JSON.stringify({ cardId: card.cardId, choiceId: rule.action.choiceId, createdAt: now.toISOString(), issuanceId: card.issuanceId, kind: "answer", responseId, revision: card.revision });
    const data = JSON.stringify({ choiceId: rule.action.choiceId, choiceLabel: rule.action.choiceLabel, ruleId: rule.id });
    const write = await databases.responses.batch([
      {
        sql: `INSERT INTO feed_responses (response_id, card_id, revision, issuance_id, response_json)
          SELECT ?, ?, ?, ?, ? WHERE (SELECT ifnull(max(sequence), 0) FROM feed_responses) = ?`,
        params: [responseId, card.cardId, card.revision, card.issuanceId, header, state.top],
      },
      {
        sql: `INSERT INTO feed_response_payloads (response_id, payload_type, payload_version, payload_json)
          SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM feed_responses WHERE response_id = ? AND response_json = ?)
            AND NOT EXISTS (SELECT 1 FROM feed_response_payloads WHERE response_id = ?)`,
        params: [responseId, RULE_ANSWER_TYPE, 1, data, responseId, header, responseId],
      },
    ], PRIVATE).catch(() => undefined);
    const after = await readResponses(databases.responses, entry);
    if (after.answer) return after.answer;
    if (!write?.ok) throw new Error("Could not save the rule's answer");
    // Something else was written first: decide again on what is there now.
  }
  return undefined;
}

/** The rule answer this issuance already holds, for an owner answering it from a page that has not seen it yet. */
export async function storedRuleAnswerId(responses: FeedDatabase, card: Identity): Promise<string | undefined> {
  const id = ruleAnswerId(card);
  const read = await responses.query("SELECT 1 FROM feed_responses WHERE response_id = ?", [id], PRIVATE);
  if (!read.ok) throw new Error("Could not read this card's earlier answer");
  return read.data.rows.length ? id : undefined;
}
