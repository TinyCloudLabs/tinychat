import {
  feedCardSchema,
  feedResponsePayloadSchema,
  newFeedMessageSchema,
  newFeedResponseSchema,
  projectFeedResponseNotification,
  type FeedCard,
  type FeedCardIdentity,
  type FeedCardState,
  type FeedHandling,
  type FeedReadDatabase,
  type FeedResponse,
  type FeedResponseHandling,
  type FeedResponseIdentity,
  type FeedResponsePayload,
} from "@tinycloud/sdk-services/feed";

/**
 * The Feed's reads, one statement per database. A single SELECT reads one
 * SQLite snapshot, so each statement also returns the freshness tally of the
 * tables it read, taken from that same snapshot: the load knows exactly which
 * writes it holds, whenever it ran relative to the live-update stream.
 *
 * The rows are parsed as the SDK's own reads parse them (`listFeedCards`,
 * `listFeedCardHistory`, `listFeedResponses`, `readFeedResponsePayload`,
 * `readFeedResponseHandling`, `getFeedCardState`), which the SDK cannot
 * combine into one request.
 */

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "Home feed storage failed");
  return result.data as T;
}

/** `count:highest rowid`. Every feed table only appends, so any write changes it. */
// Separate scalar subqueries let SQLite use its count and last-row shortcuts.
// Both values still come from the same statement and snapshot, including after a restore.
const tally = (table: string) => `(SELECT count(*) FROM ${table}) || ':' || ifnull((SELECT max(rowid) FROM ${table}), 0)`;
const AGENTS = "(SELECT group_concat(quote(agent_id) || quote(agent_did) || quote(label) || quote(output_resource) || quote(response_resource) || quote(authorization_json), ',') FROM (SELECT * FROM feed_agents ORDER BY agent_id))";

/** The freshness tally of each database the Feed reads. The agent registry is compared by value. */
export const REGISTRY_TALLY = [AGENTS, tally("feed_view_events"), tally("feed_owner_events"), tally("feed_owner_imports")];
export const OUTPUT_TALLY = [tally("feed_cards"), tally("feed_handling")];
export const RESPONSES_TALLY = [tally("feed_responses"), tally("feed_response_payloads")];

export async function readTally(database: FeedReadDatabase, columns: readonly string[]): Promise<unknown[]> {
  return unwrap(await database.query(`SELECT ${columns.join(", ")}`, [])).rows[0] ?? [];
}

const pad = (values: readonly string[], width: number) => [...values, ...Array<string>(width - values.length).fill("NULL")].join(", ");

// Every branch: kind, sort key, then up to 8 values.
const REGISTRY_SQL = `SELECT 'a', agent_id, agent_id, agent_did, label, output_resource, response_resource, authorization_json, NULL, NULL FROM feed_agents
UNION ALL SELECT 'e', seq, agent_id, card_id, revision, issuance_id, kind, created_at, snoozed_until, seq FROM feed_view_events
UNION ALL SELECT 'o', rowid, event_id, agent_id, card_id, revision, issuance_id, event_type, payload_json, created_at FROM feed_owner_events
UNION ALL SELECT 'i', rowid, source_space_id, namespace, snapshot_id, created_at, length(bundle_json), NULL, NULL, NULL FROM feed_owner_imports
UNION ALL SELECT 't', NULL, ${pad(REGISTRY_TALLY, 8)}
ORDER BY 1, 2`;

export interface RegistryRead {
  /** agent_id, agent_did, label, output_resource, response_resource, authorization_json; by agent_id. */
  agents: unknown[][];
  /** agent_id, card_id, revision, issuance_id, kind, created_at, snoozed_until, seq; by seq. */
  views: unknown[][];
  /** `feed_owner_events` rows (event_id … created_at), in rowid order. */
  ownerEvents: unknown[][];
  /** The archive metadata `OwnerArchiveCache` reads, in rowid order. */
  archives: unknown[][];
  tally: unknown[];
}

const REGISTRY_TABLES = ["feed_agents", "feed_view_events", "feed_owner_events", "feed_owner_imports"];
export class MissingFeedRegistrySchema extends Error {}

const namesMissingRegistryTable = (message: string) =>
  REGISTRY_TABLES.some((table) => message.endsWith(`no such table: ${table}`));

async function registryRows(registry: FeedReadDatabase) {
  const result = await registry.query(REGISTRY_SQL, []).catch((error: unknown) => {
    if (error instanceof Error && namesMissingRegistryTable(error.message)) throw new MissingFeedRegistrySchema("Home feed registry schema is missing");
    throw error;
  });
  if (!result.ok) {
    const { code, message, meta } = result.error;
    if (code === "SQL_DATABASE_NOT_FOUND" || namesMissingRegistryTable(message)) {
      throw new MissingFeedRegistrySchema("Home feed registry schema is missing");
    }
    // Redacted SQL errors retain the HTTP status but omit the failing SQL or its values.
    if (code === "SQL_ERROR" && meta?.status === 400) {
      const catalog = await registry.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (?, ?, ?, ?)", REGISTRY_TABLES);
      if (catalog.ok && catalog.data.rows.length < REGISTRY_TABLES.length) {
        throw new MissingFeedRegistrySchema("Home feed registry schema is missing");
      }
    }
  }
  return unwrap(result).rows as unknown[][];
}

/** The agent registry, view history, private owner events and archive metadata, in one request. */
export async function readRegistry(registry: FeedReadDatabase): Promise<RegistryRead> {
  const read: RegistryRead = { agents: [], views: [], ownerEvents: [], archives: [], tally: [] };
  for (const row of await registryRows(registry)) {
    const values = row.slice(2);
    if (row[0] === "a") read.agents.push(values.slice(0, 6));
    else if (row[0] === "e") read.views.push(values);
    else if (row[0] === "o") read.ownerEvents.push(values);
    else if (row[0] === "i") read.archives.push(values.slice(0, 5));
    else if (row[0] === "t") read.tally = values.slice(0, REGISTRY_TALLY.length);
  }
  return read;
}

/**
 * Rows per table per request, as the SDK's own list reads page them: the node
 * refuses a result over 10 MB. Paging follows `sequence`, which only grows, so
 * a later page also holds every row the first page's tally counts.
 */
export const FEED_READ_PAGE = 1000;

// Every branch: kind, sequence, then up to 7 values. Parameters: the sequence to start after, per table.
const OUTPUT_SQL = `SELECT * FROM (SELECT 'c', sequence, card_id, revision, issuance_id, card_json, NULL, NULL, NULL FROM feed_cards WHERE sequence > ? ORDER BY sequence LIMIT ${FEED_READ_PAGE})
UNION ALL SELECT * FROM (SELECT 'h', sequence, response_id, card_id, revision, issuance_id, handling_json, NULL, NULL FROM feed_handling WHERE sequence > ? ORDER BY sequence LIMIT ${FEED_READ_PAGE})
UNION ALL SELECT 't', NULL, NULL, NULL, NULL, NULL, NULL, ${pad(OUTPUT_TALLY, 2)}
ORDER BY 1, 2`;

const RESPONSES_SQL = `SELECT * FROM (SELECT 'r', r.sequence, r.response_json, p.payload_type, p.payload_version, p.payload_json, r.response_id, r.card_id, r.revision, r.issuance_id
  FROM feed_responses r LEFT JOIN feed_response_payloads p ON p.response_id = r.response_id WHERE r.sequence > ? ORDER BY r.sequence LIMIT ${FEED_READ_PAGE})
UNION ALL SELECT 't', NULL, ${pad(RESPONSES_TALLY, 8)}
ORDER BY 1, 2`;

/** SQLite's BINARY order (UTF-8 bytes), which is code point order, not UTF-16 unit order. */
function binaryCompare(a: string, b: string): number {
  if (a === b) return 0;
  // Compare only the shared prefix and first differing code point. Spreading
  // both strings into arrays here allocates twice per sort comparison.
  for (let index = 0; index < a.length && index < b.length;) {
    const left = a.codePointAt(index)!;
    const difference = left - b.codePointAt(index)!;
    if (difference) return difference;
    index += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

interface HistoryRows {
  rows: unknown[][];
  tally: unknown[];
  after: number[];
  before: (number | null)[];
}

const RECENT_PAGE = 48;
const highestSequence = Number.MAX_SAFE_INTEGER;
const descending = (sql: string, limit: number) => sql.replaceAll(/> \? ORDER BY ([\w.]+) LIMIT \d+/g, "< ? ORDER BY $1 DESC LIMIT " + limit);

async function pagedRows(database: FeedReadDatabase, sql: string, kinds: readonly string[], previous: HistoryRows | undefined, recentOnly: boolean): Promise<HistoryRows> {
  const after = previous?.after.slice() ?? kinds.map(() => 0);
  const recent = recentOnly && !previous;
  const before = previous?.before.slice() ?? kinds.map(() => recent ? highestSequence : null);
  const added: unknown[][] = [];
  let tally: unknown[] | undefined;

  const page = async (backward: boolean, limit: number) => {
    const params = backward ? before.map((cursor) => cursor ?? 0) : after;
    const result = unwrap(await database.query(backward ? descending(sql, limit) : sql, params));
    const counts = kinds.map(() => 0);
    const first = kinds.map(() => highestSequence);
    for (const row of result.rows as unknown[][]) {
      const index = kinds.indexOf(String(row[0]));
      if (index < 0) { tally ??= row; continue; }
      const sequence = Number(row[1]);
      counts[index]!++;
      first[index] = Math.min(first[index]!, sequence);
      after[index] = Math.max(after[index]!, sequence);
      added.push(row);
    }
    if (backward) {
      for (let index = 0; index < kinds.length; index++) {
        before[index] = counts[index] === limit && first[index]! > 1 ? first[index]! : null;
      }
    }
    return counts.some((count) => count === limit);
  };

  if (recent) {
    await page(true, RECENT_PAGE);
  } else {
    while (await page(false, FEED_READ_PAGE)) { /* follow the append cursors */ }
    if (!recentOnly) {
      while (before.some((cursor) => cursor !== null)) await page(true, FEED_READ_PAGE);
    }
  }

  // A restored or replaced database can move an append cursor backwards.
  const currentTally = tally ?? [];
  if (previous && previous.tally.some((value, index) => {
    const current = currentTally[index];
    return typeof value === "string" && typeof current === "string"
      && current.split(":").some((part, field) => Number(part) < Number(value.split(":")[field]));
  })) return pagedRows(database, sql, kinds, undefined, recentOnly);

  const rows = added.length ? [...(previous?.rows ?? []), ...added].sort((a, b) => Number(a[1]) - Number(b[1])) : previous?.rows ?? [];
  return { rows, tally: currentTally, after, before };
}

export interface AgentCursorCheckpoint {
  outputAfter: number[];
  outputTally: unknown[];
  responsesAfter: number[];
  responsesTally: unknown[];
}

export interface AgentRead {
  /** The newest stored revision of each card, newest first (`listFeedCards`). */
  cards: FeedCard[];
  /** Every stored revision, by card ID, revision and issuance (`listFeedCardHistory`). */
  history: FeedCard[];
  publicationSequence: ReadonlyMap<FeedCard, number>;
  /** Every response and message, by sequence (`listFeedResponses`). */
  responses: FeedResponse[];
  /** `readFeedResponseHandling`; undefined where it answers NOT_FOUND. */
  handling(identity: FeedResponseIdentity): FeedResponseHandling | undefined;
  /** `readFeedResponsePayload`. */
  payload(identity: FeedResponseIdentity): FeedResponsePayload | undefined;
  /** `getFeedCardState`; undefined where it answers NOT_FOUND. */
  cardState(identity: FeedCardIdentity): FeedCardState | undefined;
  /** The output tally, then the responses tally. */
  tally: unknown[];
  complete: boolean;
  /** True when the warm delta checkpoint matched (zero rows fetched, zero Zod parses). */
  unchanged?: boolean;
}

const sameIdentity = (a: FeedCardIdentity, b: FeedCardIdentity) => a.cardId === b.cardId && a.revision === b.revision && a.issuanceId === b.issuanceId;
const cardKey = ({ cardId, revision, issuanceId }: FeedCardIdentity) => JSON.stringify([cardId, revision, issuanceId]);
const identityKey = (id: FeedCardIdentity & { responseId?: string }) => JSON.stringify([id.responseId ?? null, id.cardId, id.revision, id.issuanceId]);

function responseHeader(json: unknown) {
  const value: unknown = JSON.parse(String(json));
  const answer = newFeedResponseSchema.safeParse(value);
  return answer.success ? answer.data : newFeedMessageSchema.parse(value);
}

/** One agent's output and response databases: two requests, sent together. */
export function readAgent(output: FeedReadDatabase, responses: FeedReadDatabase): Promise<AgentRead> {
  return new AgentHistoryReader(output, responses).read();
}

function talliesMatch(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((val, i) => val === b[i]);
}

async function probeDeltaUnchanged(
  database: FeedReadDatabase,
  sql: string,
  kinds: readonly string[],
  after: number[],
  expectedTally: unknown[],
): Promise<{ unchanged: boolean; tally: unknown[] }> {
  const result = unwrap(await database.query(sql, after));
  let hasData = false;
  let tally: unknown[] = [];
  for (const row of result.rows as unknown[][]) {
    if (kinds.includes(String(row[0]))) {
      hasData = true;
      break;
    }
    tally = row;
  }
  const offset = kinds.length === 2 ? 7 : 2;
  const trimmedTally = tally.slice(offset, offset + expectedTally.length);
  return {
    unchanged: !hasData && talliesMatch(trimmedTally, expectedTally),
    tally: trimmedTally,
  };
}

/** Keeps append cursors and validated rows for the life of the signed-in feed. */
export class AgentHistoryReader {
  private outputRows?: HistoryRows & { index: ReturnType<typeof indexOutput> };
  private responseRows?: HistoryRows & { index: ReturnType<typeof indexResponses> };
  private projection?: AgentRead;
  private pending?: { recentOnly: boolean; run: Promise<AgentRead> };
  private warmCursor?: AgentCursorCheckpoint;

  constructor(private readonly output: FeedReadDatabase, private readonly responses: FeedReadDatabase) {}

  get reading(): boolean { return this.pending !== undefined; }

  setWarmCursor(checkpoint: AgentCursorCheckpoint | undefined): void {
    if (this.outputRows || this.responseRows || !checkpoint) return;
    if (
      !Array.isArray(checkpoint.outputAfter) || checkpoint.outputAfter.length !== 2
      || !Array.isArray(checkpoint.outputTally) || checkpoint.outputTally.length !== OUTPUT_TALLY.length
      || !Array.isArray(checkpoint.responsesAfter) || checkpoint.responsesAfter.length !== 1
      || !Array.isArray(checkpoint.responsesTally) || checkpoint.responsesTally.length !== RESPONSES_TALLY.length
    ) return;
    this.warmCursor = checkpoint;
  }

  exportCursor(): AgentCursorCheckpoint | null {
    if (this.projection?.unchanged && this.warmCursor) return this.warmCursor;
    if (!this.outputRows || !this.responseRows || !this.projection?.complete) return null;
    if (this.outputRows.before.some((c) => c !== null) || this.responseRows.before.some((c) => c !== null)) return null;
    return {
      outputAfter: this.outputRows.after.slice(),
      outputTally: this.outputRows.tally.slice(7, 7 + OUTPUT_TALLY.length),
      responsesAfter: this.responseRows.after.slice(),
      responsesTally: this.responseRows.tally.slice(2, 2 + RESPONSES_TALLY.length),
    };
  }

  /** Hydrate full rows if a prior read hit the warm-cursor unchanged fast path. */
  ensureFull(): Promise<AgentRead> {
    if (this.outputRows && this.responseRows && this.projection && !this.projection.unchanged) {
      return Promise.resolve(this.projection);
    }
    this.warmCursor = undefined;
    return this.read(false);
  }

  read(recentOnly = false): Promise<AgentRead> {
    if (this.pending) {
      const { run, recentOnly: partial } = this.pending;
      return recentOnly || !partial ? run : run.then((read) => read.complete ? read : this.read());
    }
    const run = this.refresh(recentOnly).finally(() => { this.pending = undefined; });
    this.pending = { run, recentOnly };
    return run;
  }

  private async refresh(recentOnly: boolean): Promise<AgentRead> {
    if (!this.outputRows && !this.responseRows && this.warmCursor && !recentOnly) {
      const cp = this.warmCursor;
      const [outProbe, resProbe] = await Promise.all([
        probeDeltaUnchanged(this.output, OUTPUT_SQL, ["c", "h"], cp.outputAfter, cp.outputTally),
        probeDeltaUnchanged(this.responses, RESPONSES_SQL, ["r"], cp.responsesAfter, cp.responsesTally),
      ]);
      if (outProbe.unchanged && resProbe.unchanged) {
        const sentinel: AgentRead = {
          cards: [],
          history: [],
          publicationSequence: new Map(),
          responses: [],
          handling: () => undefined,
          payload: () => undefined,
          cardState: () => undefined,
          tally: [...outProbe.tally, ...resProbe.tally],
          complete: true,
          unchanged: true,
        };
        return this.projection = sentinel;
      }
      // Either new rows arrived or a tally rolled back: drop warm cursor and hydrate cleanly.
      this.warmCursor = undefined;
    }
    const [outputRead, responsesRead] = await Promise.all([
      pagedRows(this.output, OUTPUT_SQL, ["c", "h"], this.outputRows, recentOnly),
      pagedRows(this.responses, RESPONSES_SQL, ["r"], this.responseRows, false),
    ]);
    const tally = [...outputRead.tally.slice(7, 7 + OUTPUT_TALLY.length), ...responsesRead.tally.slice(2, 2 + RESPONSES_TALLY.length)];
    const complete = [...outputRead.before, ...responsesRead.before].every((cursor) => cursor === null);
    // pagedRows retains the array only when that database has no new rows.
    // Build both indexes before advancing either cursor so a failed read can retry.
    const output = this.outputRows?.rows === outputRead.rows ? this.outputRows.index : indexOutput(outputRead);
    const responses = this.responseRows?.rows === responsesRead.rows ? this.responseRows.index : indexResponses(responsesRead);
    const previous = this.projection && !this.projection.unchanged ? this.projection : undefined;
    const projection = previous && this.outputRows?.index === output && this.responseRows?.index === responses
      ? (complete === previous.complete && JSON.stringify(tally) === JSON.stringify(previous.tally) ? previous : { ...previous, complete, tally })
      : projectAgent(output, responses, tally, complete);
    this.outputRows = { ...outputRead, index: output };
    this.responseRows = { ...responsesRead, index: responses };
    return this.projection = projection;
  }
}

const parsedCards = new WeakMap<unknown[], FeedCard>();
const parsedResponses = new WeakMap<unknown[], FeedResponse>();

function indexOutput(outputRead: HistoryRows) {
  const history: FeedCard[] = [];
  const publicationSequence = new Map<FeedCard, number>();
  const newest = new Map<string, { sequence: number; card: FeedCard }>();
  const handlingRows = new Map<string, unknown[]>();
  try {
    // Rows arrive by sequence: handling stays in sequence order per response.
    for (const row of outputRead.rows) {
      if (row[0] === "c") {
        if (typeof row[5] !== "string") throw new Error("Stored card envelope is invalid");
        let card = parsedCards.get(row);
        if (!card) {
          card = JSON.parse(row[5]) as FeedCard;
          feedCardSchema.parse(card);
          if (row[2] !== card.cardId || row[3] !== card.revision || row[4] !== card.issuanceId) throw new Error("Stored card identity does not match its key");
          parsedCards.set(row, card);
        }
        const sequence = Number(row[1]);
        history.push(card);
        publicationSequence.set(card, sequence);
        newest.set(card.cardId, { sequence, card });
      } else {
        const key = identityKey({ responseId: String(row[2]), cardId: String(row[3]), revision: Number(row[4]), issuanceId: String(row[5]) });
        const rows = handlingRows.get(key) ?? [];
        rows.push(row[6]);
        handlingRows.set(key, rows);
      }
    }
  } catch {
    throw new Error("Could not verify feed card history");
  }
  history.sort((a, b) => binaryCompare(a.cardId, b.cardId) || a.revision - b.revision || binaryCompare(a.issuanceId, b.issuanceId));
  const cards = [...newest.values()].sort((a, b) => b.sequence - a.sequence).map(({ card }) => card);

  const cardsByIdentity = new Map(history.map((card) => [cardKey(card), card]));
  return { cards, history, publicationSequence, cardsByIdentity, handlingRows };
}

function indexResponses(responsesRead: HistoryRows) {
  const responses: FeedResponse[] = [];
  const latestAnswers = new Map<string, FeedResponse>();
  const payloads = new Map<string, { key: string; type: unknown; version: unknown; json: unknown }>();
  try {
    for (const row of responsesRead.rows) {
      let response = parsedResponses.get(row);
      if (!response) {
        response = { ...responseHeader(row[2]), sequence: Number(row[1]) };
        if (row[3] !== null && row[3] !== undefined) {
          response.payloadType = String(row[3]);
          response.payloadVersion = Number(row[4]);
        }
        response = projectFeedResponseNotification(response);
        parsedResponses.set(row, response);
      }
      responses.push(response);
      if (response.kind === "answer" || response.kind === "followup") latestAnswers.set(cardKey(response), response);
      payloads.set(String(row[6]), { key: identityKey({ responseId: String(row[6]), cardId: String(row[7]), revision: Number(row[8]), issuanceId: String(row[9]) }), type: row[3], version: row[4], json: row[5] });
    }
  } catch {
    throw new Error("Could not list feed responses");
  }

  return { responses, latestAnswers, payloads };
}

function projectAgent(
  { cards, history, publicationSequence, cardsByIdentity, handlingRows }: ReturnType<typeof indexOutput>,
  { responses, latestAnswers, payloads }: ReturnType<typeof indexResponses>,
  tally: unknown[],
  complete: boolean,
): AgentRead {
  const handling = (identity: FeedResponseIdentity): FeedResponseHandling | undefined => {
    const rows = handlingRows.get(identityKey(identity));
    if (!rows) return undefined;
    const result: FeedResponseHandling = { acknowledgement: null, outcome: null };
    for (const json of rows) {
      let item: FeedHandling;
      try { item = JSON.parse(String(json)) as FeedHandling; }
      catch { throw new Error("Feed record contains invalid JSON"); }
      if (item.responseId !== identity.responseId || !sameIdentity(item, identity)) throw new Error("Stored handling does not match the response identity");
      if (item.phase === "acknowledged") result.acknowledgement = item;
      else if (item.phase === "succeeded" || item.phase === "failed") result.outcome = item;
      else throw new Error("Stored handling has an unknown phase");
    }
    return result;
  };

  return {
    cards,
    history,
    publicationSequence,
    responses,
    handling,
    payload(identity) {
      const row = payloads.get(identity.responseId);
      if (!row || row.key !== identityKey(identity)) throw new Error("The response identity does not match a saved response");
      if (row.type === null || row.type === undefined) return undefined;
      let data: unknown;
      try { data = JSON.parse(String(row.json)); }
      catch { throw new Error("Could not read the private feed response payload"); }
      const parsed = feedResponsePayloadSchema.safeParse({ type: row.type, version: Number(row.version), data });
      if (!parsed.success) throw new Error("The saved private response payload is invalid");
      return parsed.data;
    },
    cardState(identity) {
      const key = cardKey(identity);
      const card = cardsByIdentity.get(key);
      if (!card) return undefined;
      const response = latestAnswers.get(key) ?? null;
      const state = response ? handling(response) : undefined;
      return { card, response, acknowledgement: state?.acknowledgement ?? null, outcome: state?.outcome ?? null };
    },
    tally,
    complete,
  };
}
