// Connectors persistence — SQL + KV. See docs/connectors-spec.md §6.
//
// RESOURCE PATH CONVENTION (critical — applies to BOTH backends). Neither
// service app-prefixes for you: the SQL db name and the KV key are each sent
// VERBATIM as the invoke path, and the node authorizes against that string.
// The manifest resolves every permission path with the app id (its `prefix`
// defaults to `app_id`), so the session's granted resources are
// `${APP_ID}/connectors` for SQL and `${APP_ID}/connectors/` for KV. Both
// handles must therefore carry the full `${APP_ID}/connectors` path; a bare
// `connectors/...` key fails AUTH_UNAUTHORIZED, exactly like db("connectors")
// does (see the DB HANDLE CONVENTION note in threadStore.ts:16-22).
//
// TinyCloud SQLite authorizer restrictions (from listen): no CREATE INDEX,
// no UNIQUE constraints, no REFERENCES. Dedup is app-level (SELECT before
// INSERT). Schema existence is checked through sqlite_master before any DDL,
// so existing tables remain readable when storage is full.
//
// Sequential writes only — TinyCloud drops concurrent responses.
//
// All exported functions return Result-style objects (spec §4). Callers
// branch on `.ok`; nothing throws across the module boundary.
import { reportStorageError, reportStorageWriteSucceeded, storageScopeFor, storageSaveMessage, trackStorageWrites } from "../storageStatus";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import {
  CONNECTORS_SQL_DB_NAME,
  CONNECTORS_KV_PREFIX,
  EXO_MERGED_SOURCE,
  CONNECTOR_SCHEMA,
  transcriptKvKey,
  type NormalizedMeeting,
} from "@tinyboilerplate/core";
export {
  CONNECTORS_SQL_DB_NAME,
  CONNECTORS_KV_PREFIX,
  transcriptKvKey,
  type NormalizedMeeting,
} from "@tinyboilerplate/core";
import type {
  FirefliesSentence,
  FirefliesTranscript,
} from "./firefliesClient";
import { deleteCombinedReferencing } from "./combinedMeetingStore";
import { announceConnectorPurged } from "./connectorPurgeSignal";
import type { ConnectorConnection, ConnectorId } from "./types";
import { keepUserTitle } from "../recordingTitleMeta";


/** Fireflies attempt metadata; SQL `last_synced_at` remains the success clock. */
export function firefliesAttemptKvKey(): string {
  return `${CONNECTORS_KV_PREFIX}/fireflies/sync-attempt`;
}

export const FIREFLIES_MAX_PENDING_IDS = 50;

export interface FirefliesAttempt {
  v: 1;
  lastAttemptAt: string;
  lastAttemptStatus: "running" | "ok" | "partial" | "error";
  /** Provider listing offset to resume after every consumed row is stored. */
  listingSkip?: number | null;
  /** Timestamp at skip zero; the SQL watermark commits this chain start. */
  listingStartedAt?: string | null;
  /** Summary ID at listingSkip - 1, binding the offset to provider history. */
  listingAnchor?: string | null;
  listingAnchorDate?: number | string | null;
  listingPreviousNeighbor?: string | null;
  /** Failed IDs are retried on every run; capped to keep the record small. */
  pendingIds?: string[];
  /** Pending not-found retries; absence must be proven by a complete listing. */
  suspectIds?: string[];
  /** Suspect IDs observed during their complete-listing proof chain. */
  suspectSeenIds?: string[];
  /** IDs in the most recent proof generation; bounds the 24-hour re-proof pace. */
  suspectProofIds?: string[];
  /** Start time of the most recent suspect proof generation. */
  suspectProofAt?: string | null;
  /** Last completed proof time per still-pending ID. */
  suspectProofAtById?: Record<string, string>;
}
export async function getFirefliesAttempt(
  tcw: TinyCloudWeb,
): Promise<StoreResult<FirefliesAttempt | null>> {
  const res = await tcw.kv.get(firefliesAttemptKvKey());
  if (!res.ok) return fail(res.error, "getFirefliesAttempt", storageScopeFor(tcw));
  const raw = res.data.data;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: true, data: null };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: true, data: null };
  }
  const row = value as Record<string, unknown>;
  if (row.v !== 1
    || typeof row.last_attempt_at !== "string"
    || (row.last_attempt_status !== "running" && row.last_attempt_status !== "ok"
      && row.last_attempt_status !== "partial" && row.last_attempt_status !== "error")) {
    return { ok: true, data: null };
  }
  const skip = row.listing_skip;
  const startedAt = row.listing_started_at;
  const anchor = row.listing_anchor;
  const anchorDate = row.listing_anchor_date;
  const previousNeighbor = row.listing_previous_neighbor;
  const hasAnchorDate = Object.hasOwn(row, "listing_anchor_date");
  const hasPreviousNeighbor = Object.hasOwn(row, "listing_previous_neighbor");
  const hasCursor = skip !== undefined || startedAt !== undefined || anchor !== undefined
    || hasAnchorDate || hasPreviousNeighbor;
  const rawPending = row.pending_ids;
  const pendingPresent = Object.hasOwn(row, "pending_ids");
  const pendingArray = Array.isArray(rawPending) ? rawPending : null;
  const pendingInvalid = pendingPresent && (!pendingArray
    || pendingArray.length > FIREFLIES_MAX_PENDING_IDS
    || !pendingArray.every((id) => typeof id === "string" && id.length > 0));
  const rawSuspects = row.suspect_ids;
  const rawSeen = row.suspect_seen_ids;
  const suspectPresent = Object.hasOwn(row, "suspect_ids") || Object.hasOwn(row, "suspect_seen_ids");
  const suspectArray = Array.isArray(rawSuspects) ? rawSuspects : null;
  const seenArray = Array.isArray(rawSeen) ? rawSeen : null;
  const suspectInvalid = suspectPresent && (!suspectArray || !seenArray
    || suspectArray.length > FIREFLIES_MAX_PENDING_IDS
    || seenArray.length > FIREFLIES_MAX_PENDING_IDS
    || !suspectArray.every((id) => typeof id === "string" && id.length > 0)
    || !seenArray.every((id) => typeof id === "string" && id.length > 0)
    || seenArray.some((id) => !suspectArray.includes(id)));
  const rawProofIds = row.suspect_proof_ids;
  const proofIdsPresent = Object.hasOwn(row, "suspect_proof_ids");
  const proofIdsArray = Array.isArray(rawProofIds) ? rawProofIds : null;
  const proofIdsInvalid = proofIdsPresent && (!proofIdsArray
    || proofIdsArray.length > FIREFLIES_MAX_PENDING_IDS
    || !proofIdsArray.every((id) => typeof id === "string" && id.length > 0));
  const rawProofAt = row.suspect_proof_at;
  const proofAtValid = rawProofAt === undefined || rawProofAt === null
    || (typeof rawProofAt === "string" && Number.isFinite(Date.parse(rawProofAt)));
  const rawProofAtById = row.suspect_proof_at_by_id;
  const proofAtByIdPresent = Object.hasOwn(row, "suspect_proof_at_by_id");
  const proofAtByIdRecord = rawProofAtById && typeof rawProofAtById === "object"
    && !Array.isArray(rawProofAtById)
    ? rawProofAtById as Record<string, unknown>
    : null;
  const proofAtByIdEntries = proofAtByIdRecord ? Object.entries(proofAtByIdRecord) : [];
  const proofAtByIdInvalid = proofAtByIdPresent && (!proofAtByIdRecord
    || proofAtByIdEntries.length > FIREFLIES_MAX_PENDING_IDS
    || proofAtByIdEntries.some(([id, at]) => !id
      || typeof at !== "string"
      || !Number.isFinite(Date.parse(at))));
  const validAnchorDate = anchorDate === null
    || (typeof anchorDate === "number" && Number.isFinite(anchorDate))
    || (typeof anchorDate === "string" && Number.isFinite(Date.parse(anchorDate)));
  const cursorValid = !pendingInvalid && !suspectInvalid && !proofIdsInvalid && !proofAtByIdInvalid && proofAtValid
    && Number.isSafeInteger(skip)
    && (skip as number) >= 0
    && typeof startedAt === "string"
    && Number.isFinite(Date.parse(startedAt))
    && ((skip as number) === 0
      ? anchor == null && (anchorDate === undefined || anchorDate === null)
        && (previousNeighbor === undefined || previousNeighbor === null)
      : typeof anchor === "string" && anchor.length > 0
        && hasAnchorDate && validAnchorDate
        && hasPreviousNeighbor
        && ((skip as number) === 1
          ? previousNeighbor === null
          : typeof previousNeighbor === "string" && previousNeighbor.length > 0));
  const pendingIds = pendingArray
    ? [...new Set(pendingArray.filter((id): id is string => typeof id === "string" && id.length > 0))]
        .slice(0, FIREFLIES_MAX_PENDING_IDS)
    : [];
  const pendingIdSet = new Set(pendingIds);
  const suspectProofAtById = proofAtByIdInvalid
    ? {}
    : Object.fromEntries(proofAtByIdEntries.filter(([id]) => pendingIdSet.has(id))
      .map(([id, at]) => [id, at as string]));
  const suspectIds = !suspectInvalid && suspectArray
    ? [...new Set(suspectArray as string[])]
    : [];
  const suspectSeenIds = !suspectInvalid && seenArray
    ? [...new Set(seenArray as string[])]
    : [];
  const suspectProofIds = !proofIdsInvalid && proofIdsArray
    ? [...new Set(proofIdsArray as string[])].slice(0, FIREFLIES_MAX_PENDING_IDS)
    : [];
  const includeSuspects = !suspectInvalid && suspectPresent;
  const includeProofIds = !proofIdsInvalid && proofIdsPresent;
  return {
    ok: true,
    data: {
      v: 1,
      lastAttemptAt: row.last_attempt_at,
      lastAttemptStatus: row.last_attempt_status,
      ...(hasCursor
        ? cursorValid
          ? {
              listingSkip: skip as number,
              listingStartedAt: startedAt as string,
              listingAnchor: typeof anchor === "string" ? anchor : null,
              listingAnchorDate: anchorDate as number | string | null,
              listingPreviousNeighbor: typeof previousNeighbor === "string" ? previousNeighbor : null,
            }
          : {
              listingSkip: null,
              listingStartedAt: null,
              listingAnchor: null,
              listingAnchorDate: null,
              listingPreviousNeighbor: null,
            }
        : {}),
      ...(pendingIds.length > 0 ? { pendingIds } : {}),
      ...(includeSuspects ? { suspectIds, suspectSeenIds } : {}),
      ...(includeProofIds ? { suspectProofIds } : {}),
      ...(proofAtByIdPresent ? { suspectProofAtById } : {}),
      ...(proofAtValid && typeof rawProofAt === "string" ? { suspectProofAt: rawProofAt } : {}),
    },
  };
}

export async function recordFirefliesAttempt(
  tcw: TinyCloudWeb,
  attempt: FirefliesAttempt,
): Promise<StoreResult<void>> {
  const dedupedPending = attempt.pendingIds === undefined
    ? undefined
    : [...new Set(attempt.pendingIds.filter((id) => typeof id === "string" && id.length > 0))];
  const dedupedSuspects = attempt.suspectIds === undefined
    ? undefined
    : [...new Set(attempt.suspectIds.filter((id) => typeof id === "string" && id.length > 0))];
  const dedupedSeen = attempt.suspectSeenIds === undefined
    ? undefined
    : [...new Set(attempt.suspectSeenIds.filter((id) => typeof id === "string" && id.length > 0))];
  const dedupedProofIds = attempt.suspectProofIds === undefined
    ? undefined
    : [...new Set(attempt.suspectProofIds.filter((id) => typeof id === "string" && id.length > 0))];
  const pendingIdsForRecord = dedupedPending?.slice(0, FIREFLIES_MAX_PENDING_IDS);
  const pendingIdSet = new Set(pendingIdsForRecord ?? []);
  const rawProofAtById = attempt.suspectProofAtById;
  const proofAtByIdRecord = rawProofAtById && typeof rawProofAtById === "object"
    && !Array.isArray(rawProofAtById)
    ? rawProofAtById as Record<string, unknown>
    : null;
  const proofAtByIdEntries = proofAtByIdRecord ? Object.entries(proofAtByIdRecord) : [];
  const pendingProofEntries = proofAtByIdEntries.filter(([id]) => pendingIdSet.has(id));
  const proofAtByIdInvalid = rawProofAtById !== undefined && (!proofAtByIdRecord
    || pendingProofEntries.length > FIREFLIES_MAX_PENDING_IDS
    || proofAtByIdEntries.some(([id, at]) => !id
      || typeof at !== "string"
      || !Number.isFinite(Date.parse(at))));
  const proofAtByIdForRecord = rawProofAtById === undefined
    ? undefined
    : proofAtByIdInvalid
      ? {}
      : Object.fromEntries(pendingProofEntries.map(([id, at]) => [id, at as string]));
  const hasCursor = attempt.listingSkip !== undefined
    || attempt.listingStartedAt !== undefined
    || attempt.listingAnchor !== undefined;
  const cursorOverflow = ((dedupedPending?.length ?? 0) > FIREFLIES_MAX_PENDING_IDS
    || (dedupedSuspects?.length ?? 0) > FIREFLIES_MAX_PENDING_IDS
    || (dedupedSeen?.length ?? 0) > FIREFLIES_MAX_PENDING_IDS
    || (dedupedProofIds?.length ?? 0) > FIREFLIES_MAX_PENDING_IDS
    || proofAtByIdInvalid) && hasCursor;
  const listingSkip = cursorOverflow ? null : attempt.listingSkip;
  const listingStartedAt = cursorOverflow ? null : attempt.listingStartedAt;
  const listingAnchor = cursorOverflow ? null : attempt.listingAnchor;
  const listingAnchorDate = cursorOverflow ? null : attempt.listingAnchorDate;
  const listingPreviousNeighbor = cursorOverflow ? null : attempt.listingPreviousNeighbor;
  const res = await tcw.kv.put(firefliesAttemptKvKey(), JSON.stringify({
    v: 1,
    last_attempt_at: attempt.lastAttemptAt,
    last_attempt_status: attempt.lastAttemptStatus,
    ...(listingSkip === undefined ? {} : { listing_skip: listingSkip }),
    ...(listingStartedAt === undefined ? {} : { listing_started_at: listingStartedAt }),
    ...(listingAnchor === undefined ? {} : { listing_anchor: listingAnchor }),
    ...(listingAnchorDate === undefined ? {} : { listing_anchor_date: listingAnchorDate }),
    ...(listingPreviousNeighbor === undefined
      ? {}
      : { listing_previous_neighbor: listingPreviousNeighbor }),
    ...(pendingIdsForRecord === undefined
      ? {}
      : { pending_ids: pendingIdsForRecord }),
    ...(dedupedSuspects === undefined
      ? {}
      : { suspect_ids: dedupedSuspects.slice(0, FIREFLIES_MAX_PENDING_IDS) }),
    ...(dedupedSeen === undefined
      ? {}
      : { suspect_seen_ids: dedupedSeen.slice(0, FIREFLIES_MAX_PENDING_IDS) }),
    ...(dedupedProofIds === undefined
      ? {}
      : { suspect_proof_ids: dedupedProofIds.slice(0, FIREFLIES_MAX_PENDING_IDS) }),
    ...(attempt.suspectProofAt === undefined
      ? {}
      : { suspect_proof_at: attempt.suspectProofAt }),
    ...(proofAtByIdForRecord === undefined
      ? {}
      : { suspect_proof_at_by_id: proofAtByIdForRecord }),
  }));
  if (!res.ok) return fail(res.error, "recordFirefliesAttempt", storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

/** Connector-scoped Drive Changes cursor; it is not the UI sync timestamp. */
export function driveCursorKvKey(source: string): string {
  return `${CONNECTORS_KV_PREFIX}/${source}/drive-page-token`;
}

/**
 * Full KV key for one meeting's record in the user's own space.
 *
 * Written ONLY by the backend-ingest reconcile (`backendReconcile.ts`, plan §8.1 W6), which is
 * KV-only by rule — it holds no SQL handle, so a reconciled meeting needs a key of its own to
 * live at rather than a `connector_meeting` row. Built here for the same reason
 * {@link transcriptKvKey} is: the granted resource is the `${APP_ID}/connectors/` prefix, and a
 * key assembled by hand somewhere else is the one that 401s.
 */
export function meetingKvKey(source: string, sourceId: string): string {
  return `${CONNECTORS_KV_PREFIX}/${source}/meeting/${sourceId}`;
}

export interface StoreError {
  code: string;
  message: string;
  /** Raw underlying error object; it may contain credential-bearing URLs. Never log this directly. */
  cause?: unknown;
  /** Known size of the stored audio when an upload cap rejected its manifest. */
  sizeBytes?: number;
}

export type StoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: StoreError };

type UnderlyingError = { code?: string; message?: string };

function fail(err: UnderlyingError, context: string, scope: ReturnType<typeof storageScopeFor>): { ok: false; error: StoreError } {
  const code = typeof err.code === "string" && err.code.length > 0 ? err.code : "STORE_ERROR";
  const msg = typeof err.message === "string" && err.message.length > 0 ? err.message : "unknown";
  reportStorageError(err, scope);
  return { ok: false, error: { code, message: storageSaveMessage(err) ?? `${context}: [${code}] ${msg}` } };
}

function store(tcw: TinyCloudWeb) {
  return trackStorageWrites(tcw.sql.db(CONNECTORS_SQL_DB_NAME), storageScopeFor(tcw));
}

function cellStr(row: unknown[], idx: number, fallback: string | null): string | null {
  const v = row[idx];
  if (typeof v === "string") return v;
  return fallback;
}

function cellNum(row: unknown[], idx: number, fallback: number | null): number | null {
  const v = row[idx];
  if (typeof v === "number") return v;
  return fallback;
}

// ── Schema bootstrap (memoized per space, keyed by tcw.did) ─────────────

const schemaReadySpaces = new Set<string>();
type SchemaFlight = { promise: Promise<StoreResult<void>>; checkpoints: Set<() => void> };
const schemaInFlight = new Map<string, SchemaFlight>();

export interface ConnectorStartupSummary {
  connections: Record<string, ConnectorConnection>;
  meetingSources: string[];
}

const STARTUP_SUMMARY_TTL_MS = 15_000;
let startupSummaryGen = 0;
const startupSummaryCache = new WeakMap<
  TinyCloudWeb,
  { account: string; gen: number; fetchedAt: number; promise: Promise<StoreResult<ConnectorStartupSummary>> }
>();
const startupSummaryInvalidationListeners = new WeakMap<TinyCloudWeb, Set<() => void>>();

/**
 * Subscribe to startup-summary invalidations for a specific `tcw` session (connector connect/sync,
 * meeting ingest/delete, or purge). Held in a WeakMap keyed by `tcw` so uncleaned sessions never leak.
 */
export function subscribeConnectorStartupSummaryInvalidation(
  tcw: TinyCloudWeb,
  listener: () => void,
): () => void {
  let listeners = startupSummaryInvalidationListeners.get(tcw);
  if (!listeners) {
    listeners = new Set();
    startupSummaryInvalidationListeners.set(tcw, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = startupSummaryInvalidationListeners.get(tcw);
    current?.delete(listener);
    if (current && current.size === 0) startupSummaryInvalidationListeners.delete(tcw);
  };
}

function invalidateConnectorStartupSummary(tcw: TinyCloudWeb): void {
  startupSummaryCache.delete(tcw);
  const listeners = startupSummaryInvalidationListeners.get(tcw);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Listener errors must never disrupt connector mutations.
    }
  }
}

/** For tests only — clear the per-process memo between cases. */
export function _resetConnectorSchemaMemoForTests(): void {
  schemaReadySpaces.clear();
  schemaInFlight.clear();
  startupSummaryGen++;
}

function schemaMemoKey(tcw: TinyCloudWeb): string {
  const did = typeof tcw.did === "string" && tcw.did.length > 0 ? tcw.did : null;
  const space =
    typeof tcw.spaceId === "string" && tcw.spaceId.length > 0 ? tcw.spaceId : null;
  return did ?? space ?? "";
}

export async function ensureSchema(tcw: TinyCloudWeb, checkpoint: () => void = () => undefined): Promise<StoreResult<void>> {
  checkpoint();
  const memoKey = schemaMemoKey(tcw);
  if (memoKey && schemaReadySpaces.has(memoKey)) return { ok: true, data: undefined };

  const inFlight = memoKey ? schemaInFlight.get(memoKey) : undefined;
  if (inFlight) {
    inFlight.checkpoints.add(checkpoint);
    const result = await inFlight.promise;
    checkpoint();
    return result;
  }

  const checkpoints = new Set([checkpoint]);
  const checkCallers = () => {
    let cancelled: unknown;
    for (const check of checkpoints) {
      try { check(); return; }
      catch (error) { cancelled = error; checkpoints.delete(check); }
    }
    throw cancelled ?? new Error("Schema bootstrap has no active caller");
  };

  const run = (async (): Promise<StoreResult<void>> => {
    const db = store(tcw);
    const tables = CONNECTOR_SCHEMA.map(({ table }) => table);
    checkCallers();
    const existingResult = await db.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tables.map(() => "?").join(", ")})`,
      tables,
    );
    if (!existingResult.ok) return fail(existingResult.error, "ensureSchema probe", storageScopeFor(tcw));
    const existingRows = existingResult.data.rows as unknown as unknown[][];
    const existing = new Set(existingRows.map((row) => row[0]).filter((name): name is string => typeof name === "string"));
    for (const { sql, table } of CONNECTOR_SCHEMA) {
      if (existing.has(table)) continue;
      checkCallers();
      const created = await db.execute(sql);
      if (!created.ok) return fail(created.error, `ensureSchema(${table})`, storageScopeFor(tcw));
    }
    checkCallers();
    if (memoKey) schemaReadySpaces.add(memoKey);
    return { ok: true, data: undefined };
  })();

  if (memoKey) {
    schemaInFlight.set(memoKey, { promise: run, checkpoints });
    void run.catch(() => {}).finally(() => {
      if (schemaInFlight.get(memoKey)?.promise === run) schemaInFlight.delete(memoKey);
    });
  }
  const result = await run;
  checkpoint();
  return result;
}

// ── Connector state ─────────────────────────────────────────────────────

function parseConnectionRow(row: unknown[], offset: number): ConnectorConnection | null {
  const connectorId = cellStr(row, offset, null);
  if (!connectorId) return null;
  return {
    connectorId: connectorId as ConnectorId,
    status: (cellStr(row, offset + 1, "disconnected") ?? "disconnected") as "connected" | "disconnected",
    lastSyncedAt: cellStr(row, offset + 2, null),
    lastSyncStatus: cellStr(row, offset + 3, null) as "ok" | "partial" | "error" | null,
    lastSyncError: cellStr(row, offset + 4, null),
    itemCount: cellNum(row, offset + 5, 0) ?? 0,
  };
}

function classifyConnectorStartupReadError(err: UnderlyingError): { missingDb: boolean; maybeMissingTable: boolean } {
  const code = typeof err.code === "string" ? err.code : "";
  const msg = (err.message ?? "").toLowerCase();
  // Only a genuinely absent connectors database means zero connectors/meetings.
  // Authorization errors (AUTH_UNAUTHORIZED) remain failures so callers like
  // resolveActiveReplicationPrefixes fail safe to the full prefix list.
  const missingDb = code === "SQL_DATABASE_NOT_FOUND";
  const maybeMissingTable = code === "SQL_ERROR" || msg.includes("no such table");
  return { missingDb, maybeMissingTable };
}

async function readConnectorStartupSummary(tcw: TinyCloudWeb): Promise<StoreResult<ConnectorStartupSummary>> {
  const db = store(tcw);
  const res = await db.query(
    "SELECT 'c', connector_id, status, last_synced_at, last_sync_status, last_sync_error, item_count FROM connector_state " +
      "UNION ALL " +
      "SELECT DISTINCT 'm', source, NULL, NULL, NULL, NULL, NULL FROM connector_meeting",
  );
  if (res.ok) {
    const connections: Record<string, ConnectorConnection> = {};
    const sources = new Set<string>();
    for (const row of res.data.rows as unknown[][]) {
      if (row[0] === "c") {
        const conn = parseConnectionRow(row, 1);
        if (conn) connections[conn.connectorId] = conn;
      } else if (row[0] === "m") {
        const source = cellStr(row, 1, null);
        if (source) sources.add(source);
      }
    }
    return { ok: true, data: { connections, meetingSources: [...sources] } };
  }

  const { missingDb, maybeMissingTable } = classifyConnectorStartupReadError(res.error);
  if (missingDb) return { ok: true, data: { connections: {}, meetingSources: [] } };
  if (!maybeMissingTable) return fail(res.error, "getConnectorStartupSummary", storageScopeFor(tcw));

  const probe = await db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('connector_state', 'connector_meeting')",
  );
  if (!probe.ok) {
    const probeClass = classifyConnectorStartupReadError(probe.error);
    if (probeClass.missingDb) return { ok: true, data: { connections: {}, meetingSources: [] } };
    return fail(probe.error, "getConnectorStartupSummary probe", storageScopeFor(tcw));
  }
  const existing = new Set(
    (probe.data.rows as unknown[][]).map((row) => row[0]).filter((name): name is string => typeof name === "string"),
  );
  const hasState = existing.has("connector_state");
  const hasMeetings = existing.has("connector_meeting");
  if (!hasState && !hasMeetings) return { ok: true, data: { connections: {}, meetingSources: [] } };
  if (hasState && hasMeetings) return fail(res.error, "getConnectorStartupSummary", storageScopeFor(tcw));

  const connections: Record<string, ConnectorConnection> = {};
  const sources = new Set<string>();
  if (hasState) {
    const stateRes = await db.query(
      "SELECT connector_id, status, last_synced_at, last_sync_status, last_sync_error, item_count FROM connector_state",
    );
    if (!stateRes.ok) return fail(stateRes.error, "getConnectorStartupSummary(state)", storageScopeFor(tcw));
    for (const row of stateRes.data.rows as unknown[][]) {
      const conn = parseConnectionRow(row, 0);
      if (conn) connections[conn.connectorId] = conn;
    }
  }
  if (hasMeetings) {
    const meetingRes = await db.query("SELECT DISTINCT source FROM connector_meeting");
    if (!meetingRes.ok) return fail(meetingRes.error, "getConnectorStartupSummary(meetings)", storageScopeFor(tcw));
    for (const row of meetingRes.data.rows as unknown[][]) {
      const source = cellStr(row, 0, null);
      if (source) sources.add(source);
    }
  }
  return { ok: true, data: { connections, meetingSources: [...sources] } };
}

/**
 * Coalesced single-query startup read of `connector_state` and distinct `connector_meeting.source`
 * values in `connectors` SQL. Shared by FeedView, web connector recovery, and KV replica prefix
 * discovery so startup issues one SQL invoke instead of repeated per-connector probes.
 */
export function getConnectorStartupSummary(tcw: TinyCloudWeb): Promise<StoreResult<ConnectorStartupSummary>> {
  const account = `${typeof tcw.did === "string" ? tcw.did : ""}\u0000${typeof tcw.spaceId === "string" ? tcw.spaceId : ""}`;
  const now = Date.now();
  const cached = startupSummaryCache.get(tcw);
  if (cached && cached.account === account && cached.gen === startupSummaryGen && now - cached.fetchedAt < STARTUP_SUMMARY_TTL_MS) {
    return cached.promise;
  }
  const gen = startupSummaryGen;
  const promise = readConnectorStartupSummary(tcw).then(
    (result) => {
      if (!result.ok && startupSummaryCache.get(tcw)?.promise === promise) startupSummaryCache.delete(tcw);
      return result;
    },
    (error: unknown) => {
      if (startupSummaryCache.get(tcw)?.promise === promise) startupSummaryCache.delete(tcw);
      throw error;
    },
  );
  startupSummaryCache.set(tcw, { account, gen, fetchedAt: now, promise });
  return promise;
}

/**
 * Read-only and deliberately tolerant: this runs on settings mount (the App
 * keeps views mounted via visibility toggles, so it effectively runs at app
 * load). It must NOT run schema DDL, and a session that was signed in before
 * the connectors permissions existed in the manifest (or a space where the
 * connectors db doesn't exist yet) reads as "not connected" rather than an
 * error. Schema creation happens lazily in the write paths (connect/sync).
 */
export async function getConnection(
  tcw: TinyCloudWeb,
  connectorId: ConnectorId,
): Promise<StoreResult<ConnectorConnection | null>> {
  const db = store(tcw);
  // ensureSchema already proved the tables exist for this account: no probe needed.
  const memoKey = schemaMemoKey(tcw);
  if (!(memoKey && schemaReadySpaces.has(memoKey))) {
    const schema = await db.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      ["connector_state"],
    );
    if (!schema.ok) {
      const code = (schema.error as { code?: string }).code ?? "";
      const msg = (schema.error.message ?? "").toLowerCase();
      if (code === "AUTH_UNAUTHORIZED" || msg.includes("unauthorized") || msg.includes("not authorized")) {
        return { ok: true, data: null };
      }
      return fail(schema.error, "getConnection schema probe", storageScopeFor(tcw));
    }
    if (schema.data.rows.length === 0) return { ok: true, data: null };
  }

  const res = await db.query(
    `SELECT connector_id, status, last_synced_at, last_sync_status, last_sync_error, item_count
     FROM connector_state WHERE connector_id = ?`,
    [connectorId],
  );
  if (!res.ok) {
    const code = (res.error as { code?: string }).code ?? "";
    const msg = (res.error.message ?? "").toLowerCase();
    const notReadable =
      code === "AUTH_UNAUTHORIZED"
      || msg.includes("unauthorized")
      || msg.includes("not authorized")
      || msg.includes("no such table");
    if (notReadable) return { ok: true, data: null };
    return fail(res.error, "getConnection", storageScopeFor(tcw));
  }
  if (res.data.rows.length === 0) return { ok: true, data: null };
  const row = res.data.rows[0];
  return {
    ok: true,
    data: {
      connectorId: (cellStr(row, 0, connectorId) as ConnectorId) ?? connectorId,
      status: (cellStr(row, 1, "disconnected") ?? "disconnected") as "connected" | "disconnected",
      lastSyncedAt: cellStr(row, 2, null),
      lastSyncStatus: cellStr(row, 3, null) as "ok" | "partial" | "error" | null,
      lastSyncError: cellStr(row, 4, null),
      itemCount: cellNum(row, 5, 0) ?? 0,
    },
  };
}

export interface UpdateSyncStateInput {
  connectorId: ConnectorId;
  status: "connected" | "disconnected";
  lastSyncedAt: string | null;
  lastSyncStatus: "ok" | "partial" | "error" | null;
  lastSyncError: string | null;
  itemCount: number;
  /** Fireflies failures update status but must not move its last-success clock. */
  preserveLastSyncedAt?: boolean;
}
export async function updateSyncState(
  tcw: TinyCloudWeb,
  input: UpdateSyncStateInput,
): Promise<StoreResult<void>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const now = new Date().toISOString();
  const preserve = input.connectorId === "fireflies" && input.preserveLastSyncedAt === true;
  const res = await store(tcw).execute(
    `INSERT INTO connector_state
      (connector_id, status, last_synced_at, last_sync_status, last_sync_error, item_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connector_id) DO UPDATE SET
       status = excluded.status,
       last_synced_at = CASE WHEN ? = 1 THEN connector_state.last_synced_at ELSE excluded.last_synced_at END,
       last_sync_status = excluded.last_sync_status,
       last_sync_error = excluded.last_sync_error,
       item_count = excluded.item_count,
       updated_at = excluded.updated_at`,
    [
      input.connectorId,
      input.status,
      preserve ? null : input.lastSyncedAt,
      input.lastSyncStatus,
      input.lastSyncError,
      input.itemCount,
      now,
      preserve ? 1 : 0,
    ],
  );
  if (!res.ok) return fail(res.error, "updateSyncState", storageScopeFor(tcw));
  invalidateConnectorStartupSummary(tcw);
  return { ok: true, data: undefined };
}

// ── Meeting rows ────────────────────────────────────────────────────────


export async function listKnownSourceIds(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<string[]>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const res = await store(tcw).query(
    "SELECT source_id FROM connector_meeting WHERE source = ?",
    [source],
  );
  if (!res.ok) return fail(res.error, "listKnownSourceIds", storageScopeFor(tcw));
  const ids: string[] = [];
  for (const row of res.data.rows) {
    const v = row[0];
    if (typeof v === "string") ids.push(v);
  }
  return { ok: true, data: ids };
}

/**
 * `source_id → metadata[key]` for every meeting of a source. The Granola sync
 * uses it to skip a note whose upstream `updated_at` matches what we already
 * stored — an `updated_after` overlap must not re-fetch every transcript.
 */
export async function listMeetingMetadataValues(
  tcw: TinyCloudWeb,
  source: string,
  metadataKey: string,
): Promise<StoreResult<Record<string, string | null>>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const res = await store(tcw).query(
    "SELECT source_id, metadata FROM connector_meeting WHERE source = ?",
    [source],
  );
  if (!res.ok) return fail(res.error, "listMeetingMetadataValues", storageScopeFor(tcw));
  const values: Record<string, string | null> = {};
  for (const row of res.data.rows) {
    const sourceId = cellStr(row, 0, null);
    if (sourceId === null) continue;
    const value = parseJsonObject(row[1])?.[metadataKey];
    values[sourceId] = typeof value === "string" ? value : null;
  }
  return { ok: true, data: values };
}

export async function countMeetings(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<number>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const res = await store(tcw).query(
    "SELECT COUNT(*) FROM connector_meeting WHERE source = ?",
    [source],
  );
  if (!res.ok) return fail(res.error, "countMeetings", storageScopeFor(tcw));
  const row = res.data.rows[0];
  if (!row) return { ok: true, data: 0 };
  const n = row[0];
  const parsed = typeof n === "number" ? n : Number.parseInt(String(n ?? "0"), 10) || 0;
  return { ok: true, data: parsed };
}

/**
 * Insert a normalized meeting row, dedup'd on (source, source_id).
 * Returns true if inserted, false if a row for this (source, source_id) already
 * existed and the insert was skipped. Writes are sequential — SELECT-before-INSERT
 * is race-safe under the single-writer model.
 */
export async function insertMeeting(
  tcw: TinyCloudWeb,
  meeting: NormalizedMeeting,
): Promise<StoreResult<boolean>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const existing = await store(tcw).query(
    "SELECT id FROM connector_meeting WHERE source = ? AND source_id = ? LIMIT 1",
    [meeting.source, meeting.sourceId],
  );
  if (!existing.ok) return fail(existing.error, "insertMeeting(dedupSelect)", storageScopeFor(tcw));
  if (existing.data.rows.length > 0) return { ok: true, data: false };

  const now = new Date().toISOString();
  const res = await insertMeetingRow(tcw, meeting, now, "insertMeeting(insert)");
  if (!res.ok) return res;
  invalidateConnectorStartupSummary(tcw);
  return { ok: true, data: true };
}

/** Shared INSERT used by both the v1 sync path and the targeted upsert. */
async function insertMeetingRow(
  tcw: TinyCloudWeb,
  meeting: NormalizedMeeting,
  now: string,
  context: string,
): Promise<StoreResult<void>> {
  const res = await store(tcw).execute(
    `INSERT INTO connector_meeting
      (id, source, source_id, title, started_at, duration_secs, organizer_email,
       participants, summary_overview, summary_action_items, keywords, meeting_type,
       metadata, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      meeting.id,
      meeting.source,
      meeting.sourceId,
      meeting.title,
      meeting.startedAt,
      meeting.durationSecs,
      meeting.organizerEmail,
      JSON.stringify(meeting.participants),
      meeting.summaryOverview,
      meeting.summaryActionItems,
      meeting.keywords === null ? null : JSON.stringify(meeting.keywords),
      meeting.meetingType,
      JSON.stringify(meeting.metadata),
      now,
      now,
    ],
  );
  if (!res.ok) return fail(res.error, context, storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

// ── Targeted upsert (webhook queued-id ingest) ─────────────────────────

export interface UpsertMeetingOutcome {
  /** The row id actually in the store — the PRE-EXISTING id when updated. */
  id: string;
  /** true when a brand-new row was inserted, false when an existing row was updated. */
  inserted: boolean;
  /** Original creation timestamp — preserved verbatim across updates. */
  createdAt: string;
}

export interface MeetingDatetimeStats {
  rows: number;
  dated: number;
  sourceMeet: number;
  sourceDocs: number;
  sourceDriveCreatedApprox: number;
  sourceUnavailable: number;
  invalidAmbiguous: number;
  duplicates: number;
}

export async function getMeetingDatetimeStats(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<MeetingDatetimeStats>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const res = await store(tcw).query(
    "SELECT source_id, started_at, metadata FROM connector_meeting WHERE source = ?",
    [source],
  );
  if (!res.ok) return fail(res.error, "getMeetingDatetimeStats", storageScopeFor(tcw));
  const stats: MeetingDatetimeStats = {
    rows: res.data.rows.length, dated: 0, sourceMeet: 0, sourceDocs: 0,
    sourceDriveCreatedApprox: 0, sourceUnavailable: 0,
    invalidAmbiguous: 0, duplicates: 0,
  };
  const seen = new Set<string>();
  for (const row of res.data.rows) {
    const sourceId = cellStr(row, 0, null);
    if (sourceId !== null) {
      if (seen.has(sourceId)) stats.duplicates++;
      else seen.add(sourceId);
    }
    const startedAt = cellStr(row, 1, null);
    if (startedAt !== null) {
      if (Number.isFinite(Date.parse(startedAt))) stats.dated++;
      else stats.invalidAmbiguous++;
    }
    const metadata = parseJsonObject(row[2]);
    switch (metadata.datetime_source) {
      case "meet_conference_start": stats.sourceMeet++; break;
      case "docs_content": stats.sourceDocs++; break;
      case "drive_created_time": stats.sourceDriveCreatedApprox++; break;
      default: stats.sourceUnavailable++; break;
    }
  }
  return { ok: true, data: stats };
}

/** Columns the upsert lookup reads, in the order the merge below unpacks them. */
const UPSERT_LOOKUP_COLUMNS =
  "id, created_at, title, started_at, duration_secs, organizer_email, participants, "
  + "summary_overview, summary_action_items, keywords, meeting_type, metadata";

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupt metadata is not worth failing an ingest over — the new payload
    // simply replaces it wholesale.
  }
  return {};
}

function datetimeConfidence(metadata: Record<string, unknown>, hasStartedAt: boolean): number {
  switch (metadata.datetime_source) {
    case "meet_conference_start": return 3;
    case "docs_content": return 2;
    case "drive_created_time": return 1;
    case "unavailable": return 0;
    default: return hasStartedAt ? 3 : 0;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Deleted markers retain no provider id in either their key or value. */
export type DeletableMeetingSource = "granola" | "fireflies" | "google-meet";

export async function deletedMeetingKvKey(source: DeletableMeetingSource, sourceId: string): Promise<string> {
  return `${CONNECTORS_KV_PREFIX}/${source}/deleted/${await sha256Hex(sourceId)}`;
}

export function granolaDeletedKvKey(sourceId: string): Promise<string> {
  return deletedMeetingKvKey("granola", sourceId);
}

function validMeetingSourceId(sourceId: string): boolean {
  return sourceId.length > 0 && sourceId !== "." && sourceId !== ".."
    && !sourceId.includes("/") && !sourceId.includes("\\") && !sourceId.includes("\0");
}

export async function isMeetingDeleted(tcw: TinyCloudWeb, source: DeletableMeetingSource, sourceId: string): Promise<StoreResult<boolean>> {
  if (source !== "granola" && source !== "fireflies" && source !== "google-meet") {
    return fail({ code: "INVALID_SOURCE", message: "invalid meeting source" }, "isMeetingDeleted", storageScopeFor(tcw));
  }
  if (!validMeetingSourceId(sourceId)) {
    return fail({ code: "INVALID_SOURCE_ID", message: "invalid meeting source id" }, "isMeetingDeleted", storageScopeFor(tcw));
  }
  try {
    const result = await tcw.kv.get(await deletedMeetingKvKey(source, sourceId), { source: "network" });
    if (result.ok) return { ok: true, data: (result.data as { data?: unknown } | undefined)?.data !== undefined };
    if (result.error.code === "KV_NOT_FOUND") return { ok: true, data: false };
    return fail(result.error, "isMeetingDeleted", storageScopeFor(tcw));
  } catch {
    return fail({ code: "KV_GET_TRANSPORT", message: "marker read rejected" }, "isMeetingDeleted", storageScopeFor(tcw));
  }
}

export function isGranolaMeetingDeleted(tcw: TinyCloudWeb, sourceId: string): Promise<StoreResult<boolean>> {
  return isMeetingDeleted(tcw, "granola", sourceId);
}

/** A late marker requires removing the SQL row and both potential KV bodies. */
async function removeSourceMeetingRows(tcw: TinyCloudWeb, source: DeletableMeetingSource, sourceId: string): Promise<StoreResult<void>> {
  for (const key of [meetingKvKey(source, sourceId), transcriptKvKey(source, sourceId)]) {
    const removed = await tcw.kv.delete(key);
    if (!removed.ok && removed.error.code !== "KV_NOT_FOUND") return fail(removed.error, "removeSourceMeetingRows(kv)", storageScopeFor(tcw));
  }
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const removed = await store(tcw).execute("DELETE FROM connector_meeting WHERE source = ? AND source_id = ?", [source, sourceId]);
  if (!removed.ok) return fail(removed.error, "removeSourceMeetingRows(sql)", storageScopeFor(tcw));
  invalidateConnectorStartupSummary(tcw);
  return { ok: true, data: undefined };
}

export async function deleteSourceMeeting(tcw: TinyCloudWeb, source: DeletableMeetingSource, sourceId: string): Promise<StoreResult<void>> {
  const marker = await isMeetingDeleted(tcw, source, sourceId);
  if (!marker.ok) return marker;
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const cascade = await deleteCombinedReferencing(tcw, source, sourceId);
  if (!cascade.ok) return fail(cascade.error, "deleteSourceMeeting(combined)", storageScopeFor(tcw));
  if (cascade.data.unverifiedIds.length) {
    return fail({ code: "COMBINED_MEMBERS_UNKNOWN", message: "combined meeting membership cannot be determined" }, "deleteSourceMeeting(combined)", storageScopeFor(tcw));
  }
  if (!marker.data) {
    let key: string;
    try {
      key = await deletedMeetingKvKey(source, sourceId);
    } catch {
      return fail({ code: "MARKER_KEY_FAILED", message: "marker key could not be derived" }, "deleteSourceMeeting(marker)", storageScopeFor(tcw));
    }
    const put = await tcw.kv.put(key, JSON.stringify({ v: 1, deleted_at: new Date().toISOString() }));
    if (!put.ok) return fail(put.error, "deleteSourceMeeting(marker)", storageScopeFor(tcw));
  }
  const rows = await removeSourceMeetingRows(tcw, source, sourceId);
  if (!rows.ok) return rows;
  const late = await deleteCombinedReferencing(tcw, source, sourceId);
  if (!late.ok) return fail(late.error, "deleteSourceMeeting(combined-late)", storageScopeFor(tcw));
  if (late.data.unverifiedIds.length) {
    return fail({ code: "COMBINED_MEMBERS_UNKNOWN", message: "combined meeting membership cannot be determined" }, "deleteSourceMeeting(combined-late)", storageScopeFor(tcw));
  }
  invalidateConnectorStartupSummary(tcw);
  return { ok: true, data: undefined };
}

export async function deleteGranolaMeeting(tcw: TinyCloudWeb, source: string, sourceId: string): Promise<StoreResult<void>> {
  if (source !== "granola") {
    return { ok: false, error: { code: "INVALID_SOURCE", message: "only Granola meetings can be deleted here" } };
  }
  return deleteSourceMeeting(tcw, "granola", sourceId);
}

export async function clearDeletedMeetings(tcw: TinyCloudWeb, source: DeletableMeetingSource): Promise<StoreResult<void>> {
  if (source !== "granola" && source !== "fireflies" && source !== "google-meet") {
    return fail({ code: "INVALID_SOURCE", message: "invalid meeting source" }, "clearDeletedMeetings", storageScopeFor(tcw));
  }
  const keys = await listKvPrefix(tcw, `${CONNECTORS_KV_PREFIX}/${source}/deleted/`);
  if (!keys.ok) return keys;
  for (const key of keys.data) {
    const removed = await tcw.kv.delete(key);
    if (!removed.ok && removed.error.code !== "KV_NOT_FOUND") return fail(removed.error, "clearDeletedMeetings", storageScopeFor(tcw));
  }
  invalidateConnectorStartupSummary(tcw);
  return { ok: true, data: undefined };
}

export function clearGranolaDeletedMeetings(tcw: TinyCloudWeb): Promise<StoreResult<void>> {
  return clearDeletedMeetings(tcw, "granola");
}

/**
 * Insert-or-update a meeting keyed on (source, source_id), then write/refresh
 * the transcript KV body.
 *
 * WHY this exists alongside `insertMeeting`: the v1 sync (`syncFireflies`)
 * lists newest-first and deliberately SKIPS ids it already has, so a
 * `meeting.summarized` webhook for an already-stored meeting would be
 * dropped forever. The webhook path supplies exact ids and must be able to
 * land late-arriving summary fields on the existing row. `insertMeeting`
 * keeps its skip semantics — v1 sync behaviour is unchanged.
 *
 * Merge rules (a re-delivery must never destroy data):
 *  - the existing row id and `created_at` are preserved; the throwaway
 *    `meeting.id` from normalize() is used only when inserting;
 *  - a `null` scalar in the new payload keeps the stored value — Fireflies
 *    summaries lag transcripts, so a later `meeting.transcribed` fetch with
 *    no summary must not erase one. The two fields explicitly owned by a
 *    standalone Notes by Gemini Doc are the exception: a later Doc revision
 *    can delete either section, which must clear the stored field;
 *  - an empty participants list / `null` keywords keep what's stored;
 *  - metadata is shallow-merged, new keys winning;
 *  - an empty sentence list on an UPDATE leaves the stored transcript body
 *    alone (on INSERT it is written, so the key always exists).
 *
 * All storage calls are sequential — TinyCloud drops concurrent responses on
 * one space. Every resolved `{ ok: false }` surfaces; nothing is swallowed.
 */
async function writeMeeting(
  tcw: TinyCloudWeb,
  meeting: NormalizedMeeting,
  sentences: FirefliesSentence[],
  options: { preserveExistingTitle?: boolean; preserveTranscriptBody?: boolean } = {},
): Promise<StoreResult<UpsertMeetingOutcome>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;

  const existing = await store(tcw).query(
    `SELECT ${UPSERT_LOOKUP_COLUMNS} FROM connector_meeting
     WHERE source = ? AND source_id = ? LIMIT 1`,
    [meeting.source, meeting.sourceId],
  );
  if (!existing.ok) return fail(existing.error, "upsertMeeting(lookup)", storageScopeFor(tcw));

  const now = new Date().toISOString();
  const row = existing.data.rows[0];

  if (!row) {
    const ins = await insertMeetingRow(tcw, meeting, now, "upsertMeeting(insert)");
    if (!ins.ok) return ins;
    const kv = await (options.preserveTranscriptBody ? putMissingTranscriptBody : putTranscriptBody)(tcw, meeting.source, meeting.sourceId, sentences);
    if (!kv.ok) return kv;
    return { ok: true, data: { id: meeting.id, inserted: true, createdAt: now } };
  }

  const existingId = cellStr(row, 0, null);
  const createdAt = cellStr(row, 1, null);
  if (existingId === null || createdAt === null) {
    return {
      ok: false,
      error: {
        code: "STORE_CORRUPT_ROW",
        message: "upsertMeeting: existing row is missing id or created_at",
      },
    };
  }

  const keepStr = (next: string | null, idx: number): string | null =>
    next !== null ? next : cellStr(row, idx, null);
  const notesOwnedFields = meeting.metadata.notes_owned_fields;
  const ownsStandaloneNotesField = (field: "summary_overview" | "summary_action_items") =>
    meeting.source === "google-meet"
    && meeting.metadata.notes_association === "standalone"
    && meeting.metadata.notes_kind === "gemini"
    && Array.isArray(notesOwnedFields)
    && notesOwnedFields.includes(field);
  const existingStartedAt = cellStr(row, 3, null);
  const existingMetadata = parseJsonObject(row[11]);
  // A CSV cannot replace content already fetched from Granola's API, including its freshness marker.
  if (meeting.source === "granola"
    && meeting.metadata.imported_from === "granola_csv"
    && Object.hasOwn(existingMetadata, "granola_updated_at")) {
    return { ok: true, data: { id: existingId, inserted: false, createdAt } };
  }
  const acceptsIncomingDatetime = meeting.startedAt !== null
    && (existingStartedAt === null
      || datetimeConfidence(meeting.metadata, true) >= datetimeConfidence(existingMetadata, true));
  const mergedMetadata: Record<string, unknown> = {
    ...existingMetadata,
    ...meeting.metadata,
  };
  if (!acceptsIncomingDatetime) {
    for (const key of ["datetime_source", "datetime_exact", "datetime_resolution_version"] as const) {
      if (key in existingMetadata) mergedMetadata[key] = existingMetadata[key];
      else delete mergedMetadata[key];
    }
  }

  // A title the user typed is not replaced by the provider's.
  const keptTitle = keepUserTitle({ title: cellStr(row, 2, null), metadata: existingMetadata }, { title: meeting.title, metadata: mergedMetadata });
  const updateValues = [
    options.preserveExistingTitle ? cellStr(row, 2, meeting.title) : keptTitle.title ?? keepStr(meeting.title, 2),
    acceptsIncomingDatetime ? meeting.startedAt : existingStartedAt,
    meeting.durationSecs !== null ? meeting.durationSecs : cellNum(row, 4, null),
    keepStr(meeting.organizerEmail, 5),
    meeting.participants.length > 0
      ? JSON.stringify(meeting.participants)
      : (cellStr(row, 6, null) ?? "[]"),
    ownsStandaloneNotesField("summary_overview")
      ? meeting.summaryOverview
      : keepStr(meeting.summaryOverview, 7),
    ownsStandaloneNotesField("summary_action_items")
      ? meeting.summaryActionItems
      : keepStr(meeting.summaryActionItems, 8),
    meeting.keywords !== null ? JSON.stringify(meeting.keywords) : cellStr(row, 9, null),
    keepStr(meeting.meetingType, 10),
    JSON.stringify(keptTitle.metadata),
  ];
  const currentValues = [
    cellStr(row, 2, null),
    existingStartedAt,
    cellNum(row, 4, null),
    cellStr(row, 5, null),
    cellStr(row, 6, null) ?? "[]",
    cellStr(row, 7, null),
    cellStr(row, 8, null),
    cellStr(row, 9, null),
    cellStr(row, 10, null),
    JSON.stringify(existingMetadata),
  ];
  if (updateValues.some((value, index) => value !== currentValues[index])) {
    const upd = await store(tcw).execute(
      `UPDATE connector_meeting SET
         title = ?, started_at = ?, duration_secs = ?, organizer_email = ?,
         participants = ?, summary_overview = ?, summary_action_items = ?,
         keywords = ?, meeting_type = ?, metadata = ?, updated_at = ?
       WHERE id = ?`,
      [...updateValues, now, existingId],
    );
    if (!upd.ok) return fail(upd.error, "upsertMeeting(update)", storageScopeFor(tcw));
  }

  if (sentences.length > 0 || options.preserveTranscriptBody) {
    const kv = await (options.preserveTranscriptBody ? putMissingTranscriptBody : putTranscriptBody)(tcw, meeting.source, meeting.sourceId, sentences);
    if (!kv.ok) return kv;
  }

  return { ok: true, data: { id: existingId, inserted: false, createdAt } };
}

/**
 * Read a deleted marker before writing, then again after writing; if another
 * device deleted it in between, remove the newly written SQL and KV data.
 */
export async function upsertMeeting(
  tcw: TinyCloudWeb,
  meeting: NormalizedMeeting,
  sentences: FirefliesSentence[],
  options: { preserveExistingTitle?: boolean; preserveTranscriptBody?: boolean } = {},
): Promise<StoreResult<UpsertMeetingOutcome>> {
  if (meeting.source !== "granola" && meeting.source !== "fireflies" && meeting.source !== "google-meet") {
    return writeMeeting(tcw, meeting, sentences, options);
  }
  const source = meeting.source;
  const deleted = { ok: false as const, error: {
    code: source === "granola" ? "GRANOLA_MEETING_DELETED" : "SOURCE_MEETING_DELETED",
    message: `${source} meeting is deleted`,
  } };
  const before = await isMeetingDeleted(tcw, source, meeting.sourceId);
  if (!before.ok) return before;
  if (before.data) return deleted;
  const written = await writeMeeting(tcw, meeting, sentences, options);
  if (written.ok) invalidateConnectorStartupSummary(tcw);
  if (!written.ok) return written;
  const after = await isMeetingDeleted(tcw, source, meeting.sourceId);
  if (!after.ok) return after;
  if (!after.data) return written;
  const removed = await deleteSourceMeeting(tcw, source, meeting.sourceId);
  return removed.ok ? deleted : removed;
}

// ── Transcript bodies (KV) ──────────────────────────────────────────────

/** A SQL row may survive a failed KV write. Repair it, including a valid empty transcript. */
async function putMissingTranscriptBody(
  tcw: TinyCloudWeb, source: string, sourceId: string, sentences: FirefliesSentence[],
): Promise<StoreResult<void>> {
  const existing = await tcw.kv.get(transcriptKvKey(source, sourceId), { source: "network" });
  if (existing.ok) return { ok: true, data: undefined };
  if (!/NOT_FOUND/i.test(existing.error.code ?? "")) return fail(existing.error, "putMissingTranscriptBody", storageScopeFor(tcw));
  return putTranscriptBody(tcw, source, sourceId, sentences);
}
export async function listTranscriptBodyIds(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<Set<string>>> {
  const prefix = `${CONNECTORS_KV_PREFIX}/${source}/transcript/`;
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (;;) {
      const page = await tcw.kv.list({ path: prefix, source: "network", ...(cursor === undefined ? {} : { cursor }) });
      if (!page.ok) return fail(page.error, "listTranscriptBodyIds", storageScopeFor(tcw));
      if (!page.data || !Array.isArray(page.data.keys)) {
        return fail({ code: "KV_LIST_MALFORMED", message: "invalid transcript listing" }, "listTranscriptBodyIds", storageScopeFor(tcw));
      }
      for (const key of page.data.keys) {
        if (typeof key !== "string" || !key.startsWith(prefix)) {
          return fail({ code: "KV_LIST_MALFORMED", message: "unexpected transcript key" }, "listTranscriptBodyIds", storageScopeFor(tcw));
        }
        ids.add(key.slice(prefix.length));
      }
      const metadata = page.data as typeof page.data & {
        cursor?: unknown;
        nextCursor?: unknown;
        truncated?: unknown;
      };
      const next = metadata.nextCursor ?? metadata.cursor;
      const more = metadata.truncated === true || typeof next === "string";
      if (!more) return { ok: true, data: ids };
      if (typeof next !== "string" || next.length === 0 || cursors.has(next)) {
        return fail({ code: "KV_LIST_MALFORMED", message: "invalid transcript listing cursor" }, "listTranscriptBodyIds", storageScopeFor(tcw));
      }
      cursors.add(next);
      cursor = next;
    }
  } catch {
    return fail({ code: "KV_LIST_TRANSPORT", message: "listing rejected" }, "listTranscriptBodyIds", storageScopeFor(tcw));
  }
}

/** Clear advisory continuation metadata without writing an attempt from disconnect. */
export async function clearFirefliesAttempt(tcw: TinyCloudWeb): Promise<StoreResult<void>> {
  const res = await tcw.kv.delete(firefliesAttemptKvKey());
  if (!res.ok && !/NOT_FOUND/i.test(res.error.code ?? "")) {
    return fail(res.error, "clearFirefliesAttempt", storageScopeFor(tcw));
  }
  return { ok: true, data: undefined };
}

export async function putTranscriptBody(
  tcw: TinyCloudWeb,
  source: string,
  sourceId: string,
  sentences: FirefliesSentence[],
): Promise<StoreResult<void>> {
  const key = transcriptKvKey(source, sourceId);
  const res = await tcw.kv.put(key, JSON.stringify(sentences));
  if (!res.ok) return fail(res.error, "putTranscriptBody", storageScopeFor(tcw));
  reportStorageWriteSucceeded(storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

export async function getDriveCursor(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<string | null>> {
  const res = await tcw.kv.get(driveCursorKvKey(source));
  if (!res.ok) {
    if (res.error?.code === "KV_NOT_FOUND") return { ok: true, data: null };
    return fail(res.error, "getDriveCursor", storageScopeFor(tcw));
  }
  const value = res.data.data;
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, error: { code: "STORE_CORRUPT_CURSOR", message: "getDriveCursor: cursor is not a string" } };
  }
  return { ok: true, data: value };
}

export async function putDriveCursor(
  tcw: TinyCloudWeb,
  source: string,
  cursor: string,
): Promise<StoreResult<void>> {
  if (!cursor) return { ok: false, error: { code: "STORE_INVALID_CURSOR", message: "putDriveCursor: cursor is required" } };
  const res = await tcw.kv.put(driveCursorKvKey(source), cursor);
  if (!res.ok) return fail(res.error, "putDriveCursor", storageScopeFor(tcw));
  reportStorageWriteSucceeded(storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

/** Resumable Drive snapshot checkpoint: the start token and the files already reconciled. */
export interface GmeetDriveProgress {
  startToken: string;
  doneIds: string[];
  /** ISO time of the last checkpoint; a stale one is ignored rather than resumed. */
  savedAt: string;
  /** Notes the reconcile had to go through; absent on a checkpoint an earlier build wrote. */
  total?: number;
}

export function driveProgressKvKey(source: string): string {
  return `${CONNECTORS_KV_PREFIX}/${source}/drive-snapshot-progress`;
}

export async function getDriveProgress(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<GmeetDriveProgress | null>> {
  const res = await tcw.kv.get(driveProgressKvKey(source));
  if (!res.ok) {
    if (res.error?.code === "KV_NOT_FOUND") return { ok: true, data: null };
    return fail(res.error, "getDriveProgress", storageScopeFor(tcw));
  }
  const raw = res.data.data;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  const value = parsed as Partial<GmeetDriveProgress> | null;
  // A checkpoint is only an optimisation: anything unreadable restarts the snapshot.
  if (!value || typeof value.startToken !== "string" || value.startToken.length === 0
    || !Array.isArray(value.doneIds) || typeof value.savedAt !== "string") {
    return { ok: true, data: null };
  }
  return {
    ok: true,
    data: {
      startToken: value.startToken,
      savedAt: value.savedAt,
      doneIds: value.doneIds.filter((id): id is string => typeof id === "string"),
      ...(typeof value.total === "number" && Number.isFinite(value.total) ? { total: value.total } : {}),
    },
  };
}

/** `null` clears the checkpoint (a snapshot that committed its cursor). */
export async function putDriveProgress(
  tcw: TinyCloudWeb,
  source: string,
  progress: GmeetDriveProgress | null,
): Promise<StoreResult<void>> {
  if (progress === null) {
    const del = await tcw.kv.delete(driveProgressKvKey(source));
    if (!del.ok && del.error?.code !== "KV_NOT_FOUND") return fail(del.error, "putDriveProgress(clear)", storageScopeFor(tcw));
    return { ok: true, data: undefined };
  }
  const res = await tcw.kv.put(driveProgressKvKey(source), JSON.stringify(progress));
  if (!res.ok) return fail(res.error, "putDriveProgress", storageScopeFor(tcw));
  reportStorageWriteSucceeded(storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

/** Id-only Notes association lookup over rows read once; `size` is the row count. */
export interface GmeetNotesIndex {
  size: number;
  find(fileId: string): GmeetNotesAssociation | null;
}

/**
 * Every stored row of a source, read with ONE query, for in-memory Notes
 * association matching. Replaces a LIKE scan per Drive document.
 */
export async function loadGmeetNotesIndex(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<GmeetNotesIndex>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  // Identity and metadata only: a hit is re-read by findGmeetNotesAssociation before any
  // write, so the (large) summary columns never need to travel.
  const res = await store(tcw).query(
    `SELECT id, source_id, metadata FROM connector_meeting
     WHERE source = ?`,
    [source],
  );
  if (!res.ok) return fail(res.error, "loadGmeetNotesIndex", storageScopeFor(tcw));
  const rows = res.data.rows.flatMap((row): GmeetNotesAssociation[] => {
    const id = cellStr(row, 0, null);
    const sourceId = cellStr(row, 1, null);
    if (id === null || sourceId === null) return [];
    return [{ id, sourceId, title: null, startedAt: null, summaryOverview: null, summaryActionItems: null, metadata: parseJsonObject(row[2]) }];
  });
  return { ok: true, data: { size: rows.length, find: buildGmeetNotesIndex(rows) } };
}

/**
 * Id-only association lookup over preloaded rows, with exactly the precedence of
 * `findGmeetNotesAssociation(…, title = null, startedAt = null)`: the standalone
 * source id, then `drive_file_id`, then a unique export-URI match.
 */
export function buildGmeetNotesIndex(rows: readonly GmeetNotesAssociation[]): (fileId: string) => GmeetNotesAssociation | null {
  const bySource = new Map<string, GmeetNotesAssociation>();
  const byDriveId = new Map<string, GmeetNotesAssociation>();
  const byExport = new Map<string, GmeetNotesAssociation[]>();
  for (const row of rows) {
    if (!bySource.has(row.sourceId)) bySource.set(row.sourceId, row);
    const driveId = row.metadata.drive_file_id;
    if (typeof driveId === "string" && !byDriveId.has(driveId)) byDriveId.set(driveId, row);
    if (!Array.isArray(row.metadata.docs_export_uris)) continue;
    for (const uri of row.metadata.docs_export_uris) {
      const id = typeof uri === "string" ? extractDriveFileId(uri) : null;
      if (id === null) continue;
      const list = byExport.get(id) ?? [];
      if (!list.includes(row)) list.push(row);
      byExport.set(id, list);
    }
  }
  return (fileId) => {
    const exportMatches = byExport.get(fileId);
    return bySource.get(fileId) ?? byDriveId.get(fileId) ?? (exportMatches?.length === 1 ? exportMatches[0]! : null);
  };
}

export interface GmeetNotesAssociation {
  id: string;
  sourceId: string;
  title: string | null;
  startedAt: string | null;
  /** Read when a standalone Notes row must move onto a later conference. */
  summaryOverview: string | null;
  summaryActionItems: string | null;
  metadata: Record<string, unknown>;
}

export type GmeetNotesRemovalOutcome = "deleted" | "cleared" | "unchanged";

/** Read only rows that can match the supplied Drive id or exact meeting identity. */
export async function findGmeetNotesAssociation(
  tcw: TinyCloudWeb,
  source: string,
  fileId: string,
  title: string | null,
  startedAt: string | null,
  excludeSourceId?: string,
): Promise<StoreResult<GmeetNotesAssociation | null>> {
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;
  const terms = ["source_id = ?", "metadata LIKE ? ESCAPE '\\'"];
  const params: (string | null)[] = [source, fileId, `%${fileId.replace(/[\\%_]/g, "\\$&")}%`];
  if (title !== null && startedAt !== null) {
    terms.push("(title = ? AND started_at = ?)");
    params.push(title, startedAt);
  }
  const res = await store(tcw).query(
    `SELECT id, source_id, title, started_at, summary_overview, summary_action_items, metadata FROM connector_meeting
     WHERE source = ? AND (${terms.join(" OR ")})`,
    params,
  );
  if (!res.ok) return fail(res.error, "findGmeetNotesAssociation", storageScopeFor(tcw));
  const rows = res.data.rows.map((row) => ({
    id: cellStr(row, 0, null), sourceId: cellStr(row, 1, null), title: cellStr(row, 2, null),
    startedAt: cellStr(row, 3, null), summaryOverview: cellStr(row, 4, null),
    summaryActionItems: cellStr(row, 5, null), metadata: parseJsonObject(row[6]),
  })).filter((row): row is GmeetNotesAssociation => row.id !== null && row.sourceId !== null);
  const candidates = excludeSourceId === undefined ? rows : rows.filter((row) => row.sourceId !== excludeSourceId);
  // During a migration both the standalone row and its new conference target
  // temporarily identify the same Drive file. The standalone source id wins so
  // removal deletes its row/body instead of clearing the target's fresh notes.
  const sourceMatch = candidates.find((row) => row.sourceId === fileId);
  if (sourceMatch) return { ok: true, data: sourceMatch };
  const idMatch = candidates.find((row) => row.metadata.drive_file_id === fileId);
  if (idMatch) return { ok: true, data: idMatch };
  const exportMatches = candidates.filter((row) => Array.isArray(row.metadata.docs_export_uris)
    && row.metadata.docs_export_uris.some((uri) => typeof uri === "string" && extractDriveFileId(uri) === fileId));
  if (exportMatches.length === 1) return { ok: true, data: exportMatches[0]! };
  // A missing date/title is not an identity. Treating two nulls as "exact"
  // would silently attach an arbitrary undated meeting Doc to an arbitrary row.
  if (title === null || startedAt === null) return { ok: true, data: null };
  const exact = candidates.filter((row) => row.title === title && row.startedAt === startedAt);
  return { ok: true, data: exact.length === 1 ? exact[0]! : null };
}

function extractDriveFileId(uri: string): string | null {
  const match = /\/d\/([A-Za-z0-9_-]+)/.exec(uri) ?? /[?&]id=([A-Za-z0-9_-]+)/.exec(uri);
  return match?.[1] ?? null;
}

/** Update only fields owned by one Notes document; never touch a Meet transcript KV body. */
export async function attachGmeetNotes(
  tcw: TinyCloudWeb,
  row: GmeetNotesAssociation,
  notes: Pick<NormalizedMeeting, "startedAt" | "summaryOverview" | "summaryActionItems" | "metadata">,
): Promise<StoreResult<void>> {
  const acceptsIncomingDatetime = notes.startedAt !== null
    && (row.startedAt === null
      || datetimeConfidence(notes.metadata, true) >= datetimeConfidence(row.metadata, true));
  const metadata: Record<string, unknown> = { ...row.metadata, ...notes.metadata, notes_association: "conference" };
  if (!acceptsIncomingDatetime) {
    for (const key of ["datetime_source", "datetime_exact", "datetime_resolution_version"] as const) {
      if (key in row.metadata) metadata[key] = row.metadata[key];
      else delete metadata[key];
    }
  }
  const res = await store(tcw).execute(
    "UPDATE connector_meeting SET summary_overview = ?, summary_action_items = ?, started_at = ?, metadata = ?, updated_at = ? WHERE id = ?",
    [notes.summaryOverview, notes.summaryActionItems,
      acceptsIncomingDatetime ? notes.startedAt : row.startedAt,
      JSON.stringify(metadata), new Date().toISOString(), row.id],
  );
  if (!res.ok) return fail(res.error, "attachGmeetNotes", storageScopeFor(tcw));
  return { ok: true, data: undefined };
}

/** Delete a standalone notes row/body, or clear fields proven owned by an associated file. */
export async function removeGmeetNotes(
  tcw: TinyCloudWeb,
  source: string,
  fileId: string,
): Promise<StoreResult<GmeetNotesRemovalOutcome>> {
  const found = await findGmeetNotesAssociation(tcw, source, fileId, null, null);
  if (!found.ok) return found;
  if (!found.data) return { ok: true, data: "unchanged" };
  const row = found.data;
  if (row.sourceId === fileId) {
    const kv = await tcw.kv.delete(transcriptKvKey(source, fileId));
    if (!kv.ok && kv.error?.code !== "KV_NOT_FOUND") return fail(kv.error, "removeGmeetNotes(kv)", storageScopeFor(tcw));
    const del = await store(tcw).execute("DELETE FROM connector_meeting WHERE id = ?", [row.id]);
    if (!del.ok) return fail(del.error, "removeGmeetNotes(row)", storageScopeFor(tcw));
    invalidateConnectorStartupSummary(tcw);
    return { ok: true, data: "deleted" };
  }
  const owned = row.metadata.notes_owned_fields;
  if (row.metadata.drive_file_id !== fileId || !Array.isArray(owned)
    || !owned.includes("summary_overview") || !owned.includes("summary_action_items")) {
    return { ok: true, data: "unchanged" };
  }
  const metadata = { ...row.metadata };
  delete metadata.drive_file_id;
  delete metadata.drive_modified_time;
  delete metadata.notes_kind;
  delete metadata.notes_owned_fields;
  delete metadata.notes_association;
  const clear = await store(tcw).execute(
    "UPDATE connector_meeting SET summary_overview = NULL, summary_action_items = NULL, metadata = ?, updated_at = ? WHERE id = ?",
    [JSON.stringify(metadata), new Date().toISOString(), row.id],
  );
  if (!clear.ok) return fail(clear.error, "removeGmeetNotes(clear)", storageScopeFor(tcw));
  return { ok: true, data: "cleared" };
}

// ── Purge ───────────────────────────────────────────────────────────────

/** List and validate every SDK page before purge mutates any stored data. */
async function listKvPrefix(
  tcw: TinyCloudWeb,
  path: string,
): Promise<StoreResult<string[]>> {
  const keys: string[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    let page: Awaited<ReturnType<typeof tcw.kv.list>>;
    try {
      page = await tcw.kv.list({ path, source: "network", ...(cursor ? { cursor } : {}) });
    } catch {
      return fail({ code: "KV_LIST_TRANSPORT", message: "listing rejected" }, `purgeConnector(list:${path})`, storageScopeFor(tcw));
    }
    if (!page || page.ok !== true) return fail(page?.error, `purgeConnector(list:${path})`, storageScopeFor(tcw));
    if (!page.data || typeof page.data !== "object" || Array.isArray(page.data) || !Array.isArray(page.data.keys)) {
      return fail({ code: "KV_LIST_MALFORMED", message: "invalid list envelope" }, `purgeConnector(list:${path})`, storageScopeFor(tcw));
    }
    for (const key of page.data.keys) {
      if (typeof key !== "string" || !key.startsWith(path)) {
        return fail({ code: "KV_LIST_MALFORMED", message: "unexpected listed key" }, `purgeConnector(list:${path})`, storageScopeFor(tcw));
      }
      keys.push(key);
    }
    const metadata = page.data as { cursor?: unknown; nextCursor?: unknown; truncated?: unknown };
    const next = metadata.nextCursor ?? metadata.cursor;
    const more = metadata.truncated === true || typeof next === "string";
    if (!more) return { ok: true, data: keys };
    if (typeof next !== "string" || next.length === 0 || seenCursors.has(next)) {
      return fail({ code: "KV_LIST_MALFORMED", message: "invalid list cursor" }, `purgeConnector(list:${path})`, storageScopeFor(tcw));
    }
    seenCursors.add(next);
    cursor = next;
  }
}

/**
 * Delete every source-scoped meeting and transcript KV record, Drive cursor,
 * Fireflies sync-attempt record, SQL rows, and state row. Listing and deletion
 * stay sequential because TinyCloud drops concurrent responses on one space.
 */
export async function purgeConnector(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<void>> {
  if (source.length === 0 || source.includes("/")) {
    return fail({ code: "KV_LIST_MALFORMED", message: "invalid connector source" }, "purgeConnector(source)", storageScopeFor(tcw));
  }
  const schema = await ensureSchema(tcw);
  if (!schema.ok) return schema;

  // Enumerate both prefixes before mutating either. This both captures
  // KV-only reconciled records and ensures a failed enumeration cannot report
  // a partially completed purge as successful.
  const meetingKeys = await listKvPrefix(tcw, `${CONNECTORS_KV_PREFIX}/${source}/meeting/`);
  if (!meetingKeys.ok) return meetingKeys;
  const transcriptKeys = await listKvPrefix(tcw, `${CONNECTORS_KV_PREFIX}/${source}/transcript/`);
  if (!transcriptKeys.ok) return transcriptKeys;

  // TC-1152: a combined (exo-merged) meeting quotes the text of the originals it lists, so it
  // must not outlive them. Runs BEFORE any original is touched and FAILS CLOSED: if the cascade
  // fails the purge stops here with the originals intact, and a retry finds the same combined rows.
  // A combined row whose members cannot be determined might quote this source, so it also stops
  // the purge (COMBINED_MEMBERS_UNKNOWN); the user clears it by deleting that combined meeting.
  // Purging exo-merged itself needs no cascade (a combined meeting is never a member) and deletes
  // every combined row below anyway, so an unreadable one must not block it.
  const cascade = source === EXO_MERGED_SOURCE ? null : await deleteCombinedReferencing(tcw, source);
  if (cascade && !cascade.ok) return fail(cascade.error, "purgeConnector(combined)", storageScopeFor(tcw));
  if (cascade?.ok && cascade.data.unverifiedIds.length > 0) {
    return fail({
      code: "COMBINED_MEMBERS_UNKNOWN",
      message: `a combined meeting's members cannot be determined, so it may quote this source; delete it, then purge again (ids: ${cascade.data.unverifiedIds.join(", ")})`,
    }, "purgeConnector(combined)", storageScopeFor(tcw));
  }

  for (const key of [...meetingKeys.data, ...transcriptKeys.data]) {
    const del = await tcw.kv.delete(key);
    if (!del.ok) {
      // KV_NOT_FOUND is fine — nothing to remove. Anything else is a real
      // failure and must surface.
      const code = del.error?.code ?? "";
      if (code !== "KV_NOT_FOUND") {
        return fail(del.error, `purgeConnector(kv:${key})`, storageScopeFor(tcw));
      }
    }
  }
  const cursor = await tcw.kv.delete(driveCursorKvKey(source));
  if (!cursor.ok && cursor.error?.code !== "KV_NOT_FOUND") return fail(cursor.error, "purgeConnector(cursor)", storageScopeFor(tcw));
  const progress = await tcw.kv.delete(driveProgressKvKey(source));
  if (!progress.ok && progress.error?.code !== "KV_NOT_FOUND") return fail(progress.error, "purgeConnector(progress)", storageScopeFor(tcw));
  if (source === "fireflies") {
    const attempt = await tcw.kv.delete(firefliesAttemptKvKey());
    if (!attempt.ok && attempt.error?.code !== "KV_NOT_FOUND") {
      return fail(attempt.error, "purgeConnector(firefliesAttempt)", storageScopeFor(tcw));
    }
  }
  const res = await store(tcw).batch([
    { sql: "DELETE FROM connector_meeting WHERE source = ?", params: [source] },
    { sql: "DELETE FROM connector_state WHERE connector_id = ?", params: [source] },
  ]);
  if (!res.ok) return fail(res.error, "purgeConnector(sql)", storageScopeFor(tcw));
  invalidateConnectorStartupSummary(tcw);
  // A combine in another tab or device may have read a member before the purge and written after
  // the first cascade. Its members are now gone, so a second (idempotent) pass removes it.
  const late = source === EXO_MERGED_SOURCE ? null : await deleteCombinedReferencing(tcw, source);
  if (late && !late.ok) return fail(late.error, "purgeConnector(combined-late)", storageScopeFor(tcw));
  if (late?.ok && late.data.unverifiedIds.length > 0) {
    return fail({
      code: "COMBINED_MEMBERS_UNKNOWN",
      message: `a combined meeting written during the purge has unknown members; delete it, then purge again (ids: ${late.data.unverifiedIds.join(", ")})`,
    }, "purgeConnector(combined-late)", storageScopeFor(tcw));
  }
  return { ok: true, data: undefined };
}

/** Extra passes after the first purge when listing still finds records (a late server write or another device). */
const PURGE_VERIFY_RETRIES = 3;

/**
 * {@link purgeConnector}, then list both prefixes again from the network. Records still there
 * (written by the server while the purge ran, or by another device) are purged again; if any
 * remain after the retries the purge fails with a retryable error rather than reporting a delete
 * that did not hold.
 */
export async function purgeConnectorVerified(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<void>> {
  try {
    return await purgeConnectorUntilEmpty(tcw, source);
  } finally {
    // Some records may be gone even when the purge did not finish: lists must read again either way.
    announceConnectorPurged(source);
  }
}

async function purgeConnectorUntilEmpty(
  tcw: TinyCloudWeb,
  source: string,
): Promise<StoreResult<void>> {
  const first = await purgeConnector(tcw, source);
  if (!first.ok) return first;
  for (let pass = 0; ; pass += 1) {
    const meetings = await listKvPrefix(tcw, `${CONNECTORS_KV_PREFIX}/${source}/meeting/`);
    if (!meetings.ok) return meetings;
    const transcripts = await listKvPrefix(tcw, `${CONNECTORS_KV_PREFIX}/${source}/transcript/`);
    if (!transcripts.ok) return transcripts;
    if (meetings.data.length + transcripts.data.length === 0) return { ok: true, data: undefined };
    if (pass >= PURGE_VERIFY_RETRIES) {
      return fail(
        { code: "KV_PURGE_INCOMPLETE", message: "some meetings were still in your space after the delete; try again" },
        "purgeConnectorVerified(relist)",
        storageScopeFor(tcw),
      );
    }
    const again = await purgeConnector(tcw, source);
    if (!again.ok) return again;
  }
}

// ── Normalization (Fireflies raw → NormalizedMeeting) ──────────────────

/** True when |a - b| exceeds max(120, 0.5 * b). Guards against unit drift. */
function durationMismatch(computed: number, sentenceEnd: number): boolean {
  if (!(sentenceEnd > 0)) return false;
  const tolerance = Math.max(120, 0.5 * sentenceEnd);
  return Math.abs(computed - sentenceEnd) > tolerance;
}

/** Coerce `date` (number epoch ms, or ISO string) to an ISO timestamp. */
function coerceStartedAt(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string") {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return null;
    return new Date(t).toISOString();
  }
  return null;
}

/**
 * Turn a raw Fireflies `GetTranscript` payload into a NormalizedMeeting and
 * the sentences body (stored separately in KV).
 *
 * Key decisions (spec §6):
 *  - `duration` is empirically MINUTES; we `*60` then cross-check against the
 *    last sentence's `end_time`. If off by more than max(120, 0.5*end) and the
 *    end is positive, we prefer the sentence end and record
 *    `metadata.duration_source = "sentences"`.
 *  - Participants merge attendees + speaker names; dedupe by name, first
 *    occurrence wins; email is best-effort — no fuzzy matching.
 *  - Summary fields are all nullable (Fireflies summaries can lag transcripts).
 */
export function normalizeFirefliesTranscript(
  raw: FirefliesTranscript,
): { meeting: NormalizedMeeting; sentences: FirefliesSentence[] } {
  const sentences = Array.isArray(raw.sentences) ? raw.sentences : [];
  const lastEnd =
    sentences.length > 0
      ? Number(sentences[sentences.length - 1]?.end_time ?? 0) || 0
      : 0;

  const metadata: Record<string, unknown> = {};
  let durationSecs: number | null = null;
  if (typeof raw.duration === "number" && Number.isFinite(raw.duration)) {
    const computed = Math.round(raw.duration * 60);
    if (durationMismatch(computed, lastEnd)) {
      durationSecs = Math.round(lastEnd);
      metadata.duration_source = "sentences";
    } else {
      durationSecs = computed;
    }
  } else if (lastEnd > 0) {
    durationSecs = Math.round(lastEnd);
    metadata.duration_source = "sentences";
  }

  // Participants: attendees (with email) first, then speaker names. Dedup by
  // name — first occurrence wins; email is `null` when not present on the
  // attendee entry. Deliberately no fuzzy match — listen's exact-match
  // silently loses emails, and guessing would be worse than honesty.
  const participants: { name: string; email: string | null }[] = [];
  const seenNames = new Set<string>();
  const pushParticipant = (name: string | null | undefined, email: string | null | undefined) => {
    if (typeof name !== "string") return;
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    if (seenNames.has(trimmed)) return;
    seenNames.add(trimmed);
    participants.push({
      name: trimmed,
      email: typeof email === "string" && email.length > 0 ? email : null,
    });
  };
  for (const att of raw.meeting_attendees ?? []) {
    pushParticipant(att?.displayName, att?.email);
  }
  for (const sp of raw.speakers ?? []) {
    pushParticipant(sp?.name, null);
  }

  const summary = raw.summary ?? null;
  const summaryOverview = summary && typeof summary.overview === "string" ? summary.overview : null;
  const summaryActionItems =
    summary && typeof summary.action_items === "string" ? summary.action_items : null;
  const keywords = summary && Array.isArray(summary.keywords) ? summary.keywords : null;
  const meetingType =
    summary && typeof summary.meeting_type === "string" ? summary.meeting_type : null;

  const meeting: NormalizedMeeting = {
    id: crypto.randomUUID(),
    source: "fireflies",
    sourceId: raw.id,
    title: typeof raw.title === "string" ? raw.title : null,
    startedAt: coerceStartedAt(raw.date),
    durationSecs,
    organizerEmail:
      typeof raw.organizer_email === "string" && raw.organizer_email.length > 0
        ? raw.organizer_email
        : null,
    participants,
    summaryOverview,
    summaryActionItems,
    keywords,
    meetingType,
    metadata,
  };

  return { meeting, sentences };
}
