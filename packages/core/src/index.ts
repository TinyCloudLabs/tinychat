// ── Delegation ───────────────────────────────────────────────────────
export {
  APP_ID,
  CONNECTORS_SQL_DB_NAME,
  CONNECTORS_KV_PREFIX,
  CONNECTOR_SCHEMA,
  TRANSCRIBER_MEETING_SOURCE,
  EXO_MERGED_SOURCE,
  TRANSCRIPT_WRITER_POLICY,
  TRANSCRIPT_WRITER_PERMISSIONS,
  transcriptKvKey,
  archiveKvKey,
  connectorMeetingId,
  transcriberMeetingTitle,
  normalizeTranscriberTranscript,
  ensureConnectorSchema,
  writeTranscriberMeeting,
  transcriberMeetingInSpace,
  type NormalizedMeeting,
  type TranscriptSentence,
  type TranscriberMeetingJson,
  type TranscriberTranscriptJson,
  type PortResult,
  type ConnectorStorePort,
  type NormalizedTranscriberMeeting,
  type WrittenTranscriberMeeting,
} from "./connector-meeting.js";
export {
  FIREFLIES_MEETING_SOURCE,
  FIREFLIES_SERVER_IMPORT_TAG,
  FIREFLIES_MEETING_KV_PREFIX,
  FIREFLIES_TRANSCRIPT_KV_PREFIX,
  FIREFLIES_KV_RECORD_MAX_BYTES,
  FIREFLIES_KV_LIST_MAX_RECORDS,
  FIREFLIES_KV_LIST_MAX_PAGES,
  FIREFLIES_KV_TITLE_MAX_LENGTH,
  FIREFLIES_KV_SUMMARY_MAX_LENGTH,
  FIREFLIES_KV_ORGANIZER_MAX_LENGTH,
  FIREFLIES_KV_PARTICIPANTS_MAX_COUNT,
  FIREFLIES_KV_PARTICIPANT_NAME_MAX_LENGTH,
  FIREFLIES_KV_PARTICIPANT_EMAIL_MAX_LENGTH,
  FIREFLIES_KV_MAX_DURATION_SECS,
  emptyFirefliesKvDiscoveryStats,
  firefliesMeetingKvKey,
  isSafeFirefliesSourceId,
  extractFirefliesMeetingSourceId,
  parseFirefliesKvMeetingRecord,
  type FirefliesKvDiscoveryStats,
  type PromotedFirefliesKvRecord,
  type ParseFirefliesKvRecordResult,
} from "./fireflies-kv-record.js";

// ── Sign-in manifest bundle (revision "2") ───────────────────────────

export {
  SIGN_IN_BUNDLE_ENTRIES,
  manifestCarriesBundle,
  type RequiredManifestEntry,
} from "./manifest-bundle.js";

// ── Meeting Storage ──────────────────────────────────────────────────

export {
  MEETING_DB_SCHEMA_VERSION,
  MEETING_DB_DETAILS,
  MEETING_DB_SUMMARIES,
  MEETING_DB_TRANSCRIPTS,
  DETAILS_SCHEMA,
  SUMMARIES_SCHEMA,
  TRANSCRIPTS_SCHEMA,
  MEETING_DB_PATHS,
  DEFAULT_PRIVACY_LEVEL,
  databasesForLevel,
  assertExactMeetingDbPath,
  MeetingDbRowError,
  parseDetailsRow,
  parseParticipantRow,
  parseKeywordRow,
  parseSourceRefRow,
  parseConnectorStateRow,
  parseSummaryRow,
  parseActionItemRow,
  parseTranscriptRow,
  parseTranscriptSegmentRow,
  type MeetingDbPath,
  type PrivacyLevel,
  type MeetingDetailsRow,
  type MeetingParticipantRow,
  type MeetingKeywordRow,
  type MeetingSourceRefRow,
  type ConnectorStateRow,
  type MeetingSummaryRow,
  type MeetingActionItemRow,
  type MeetingTranscriptRow,
  type TranscriptSegmentRow,
} from "./meeting-db/index.js";

export type DelegationStatus = "active" | "expired" | "none" | "stale";

export interface StoredDelegation {
  /** Grant kind this record was written for. Absent on records written before kinds existed. */
  kind?: string;
  serialized: string;
  grantedAt: string;
  expiresAt: string;
  actions: string[];
  path: string;
  /** Hash of the backend permission policy this delegation was issued for. */
  policyHash?: string;
  /** Backend, worker, or agent DID this delegation was issued to. */
  delegateDid?: string;
  /** Full multi-resource grant metadata when available. */
  resources?: ServerInfoPermission[];
}

// ── Server Info ──────────────────────────────────────────────────────

/**
 * Permission entry shape used in {@link ServerInfo.permissions}. This is
 * deliberately kept as a plain object (no import from `@tinycloud/sdk-core`)
 * so the `core` package has no runtime TinyCloud deps — the frontend and
 * backend both massage this into a TinyCloud manifest `PermissionEntry`
 * when building or consuming the manifest.
 *
 * `service` uses the long form (e.g. `"tinycloud.kv"`) so the frontend
 * can turn these entries into a delegate manifest without translation.
 */
export interface ServerInfoPermission {
  service: string;
  space?: string;
  path: string;
  actions: string[];
  /** Skip the app-id prefix when resolving this manifest permission. */
  skipPrefix?: boolean;
  /** Optional user/agent-facing context for why the permission is needed. */
  description?: string;
}

/**
 * Shape of `/api/server-info`. The backend advertises its identity plus
 * the capabilities it needs the user to grant via a delegation. The
 * frontend composes this with the app manifest into a single signed
 * capability request, then materializes the delegation after sign-in.
 */
export interface ServerInfo {
  did: string;
  status: string;
  /**
   * Stable hash of the backend delegation policy. Required when this
   * server-info response advertises permissions for a delegation backend;
   * optional only for non-delegating endpoints.
   */
  policyHash?: string;
  /** Human-readable name for the permission modal. Optional. */
  name?: string;
  /**
   * Expiry override for the backend delegation as an ms-format duration
   * string (e.g. `"7d"`, `"1h"`). Optional — defaults to the manifest's
   * own expiry.
   */
  expiry?: string;
  /**
   * Permissions the backend needs the user to delegate to it. Always
   * present for backends that participate in delegation flows; omitted
   * (or empty array) for backends that operate without delegation.
   */
  permissions?: ServerInfoPermission[];
}

export type NonEmptyServerInfoPermissions = [ServerInfoPermission, ...ServerInfoPermission[]];

/**
 * Stricter `/api/server-info` contract for backends, workers, or agents that
 * participate in delegation. A delegating backend must publish a stable
 * `policyHash` and at least one requested permission so clients can detect
 * stale stored delegations after policy changes.
 */
export interface DelegatingServerInfo extends ServerInfo {
  policyHash: string;
  permissions: NonEmptyServerInfoPermissions;
}

// ── API Responses ────────────────────────────────────────────────────

export interface DelegationResponse {
  status: DelegationStatus;
  expiresAt: string | null;
  verified: boolean;
  delivery: "enabled" | "disabled" | "schema_missing";
}

export interface ApiError {
  error: string;
  message: string;
}

// ── Store Selection ──────────────────────────────────────────────────

export type StoreType = "kv" | "sql" | "duckdb";

export {
  BACKGROUND_CHAT_MODELS,
  DEFAULT_CHAT_MODEL,
  OFFERED_CHAT_MODELS,
  isBackgroundChatModel,
  isOfferedChatModel,
  offeredChatModelContextTokens,
  type BackgroundModelId,
  type OfferedModelId,
} from "./chatModels.js";

// ── Constants ────────────────────────────────────────────────────────

/** Default delegation expiry: 1 year */
export const DEFAULT_DELEGATION_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * TC-4601: the longest TinyCloud session TinyChat holds: the backend's own node session, the isolated sessions
 * that mint agent delegations (Notetaker, Calendar, hosted MCP, Feed; a delegation cannot outlive its parent
 * session) and native iOS/Android grants. Also the maximum lifetime of newly issued backend bearer tokens,
 * further capped by the signed SIWE expiration time. Existing bearers retain their embedded expiry. 90 days.
 * The general web/desktop sign-in asks for less: WEB_SIGN_IN_WINDOW_MS.
 */
export const SESSION_EXPIRATION_MS = 90 * DAY_MS;

/**
 * TC-4601: each signed window of the general web/desktop sign-in, renewed by its OpenKey renewal lease (Renewal
 * ON). The sign-in carries no secrets and no decrypt outside `default/share/`, so OpenKey offers renewal by
 * default and does not shorten the window. 30 days.
 */
export const WEB_SIGN_IN_WINDOW_MS = 30 * DAY_MS;

/**
 * TC-4601 split-secrets policy: a grant that reaches secrets or decrypts outside `default/share/` (connector keys,
 * the bot-history key, calendar link, TrustBot secret asks) is asked on demand, never with the sign-in. It starts at
 * SECRET_STEP_UP_DEFAULT_MS, a caller may ask longer up to OpenKey's cap, and renewal is opt-in and at most
 * SECRET_RENEWAL_MAX_MS.
 */
export const SECRET_STEP_UP_DEFAULT_MS = 60 * 60 * 1000;
export const SECRET_RENEWAL_MAX_MS = 30 * DAY_MS;

/** DelegatedAccess cache TTL: 50 minutes (under 1-hour sub-session cap) */
export const DELEGATION_CACHE_TTL_MS = 50 * 60 * 1000;

// ── Utilities ───────────────────────────────────────────────────────

/**
 * Derive the OpenKey API host from a frontend or API host.
 * "https://openkey.so" → "https://api.openkey.so"
 * "https://api.openkey.so" → "https://api.openkey.so" (no change)
 * "http://localhost:3000" → "http://localhost:3000" (no change)
 */
export function deriveApiHost(host: string): string {
  try {
    const url = new URL(host);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return host;
    }
    if (url.hostname.startsWith("api.")) {
      return host;
    }
    return `${url.protocol}//api.${url.host}`;
  } catch {
    return host;
  }
}

export {
  STITCH_ALGORITHM,
  MERGED_SOURCE,
  StitchInputError,
  stitchMeetings,
  stitchedSourceId,
  memberRef,
  STITCH_TIME_PAD_S,
  STITCH_MIN_ANCHORS_PER_MIN,
  STITCH_SPAN_CAP_S,
  STITCH_SPAN_FRACTION,
  STITCH_MIN_CAPTURE_S,
  type MeetingSnapshot,
  type SqlMeetingRow,
  type KvMeetingRecord,
  type StitchSegment,
  type StitchedSegment,
  type StitchedMeeting,
  type StitchResult,
  type StitchOptions,
  type StitchEvidence,
  type StitchRelation,
  type StitchMemberResult,
  type StitchSpeakerMapEntry,
  type StitchSeam,
  type SourceRef,
} from "./meeting-stitch.js";

// ── Notetaker meeting links ──────────────────────────────────────────
export { meetingLinkFromInput } from "./meeting-link.js";

// ── Calendar linking ─────────────────────────────────────────────────
export {
  CALENDAR_LINK_EARLY_START_MS,
  CALENDAR_LINK_EVENT_FIELDS,
  CALENDAR_LINK_KEY,
  CALENDAR_LINK_LATE_START_MS,
  CALENDAR_LINK_MAX_CANDIDATES,
  CALENDAR_LINK_MAX_INVITEES,
  CALENDAR_LINK_MIN_OVERLAP,
  ambiguousCalendarLink,
  calendarEventConference,
  calendarLinkInviteeNames,
  calendarLinkState,
  calendarMeetEvent,
  calendarOccurrenceKey,
  linkableCalendarEvent,
  linkedCalendarLink,
  matchCalendarEvent,
  normalizeGoogleMeetUrl,
  normalizeMeetCode,
  normalizeZoomMeetingId,
  parseCalendarInstant,
  parseCalendarLink,
  refreshedCalendarLink,
  unlinkedCalendarLink,
  type CalendarEventMatch,
  type CalendarInviteeResponse,
  type CalendarLink,
  type CalendarLinkCandidate,
  type CalendarLinkConference,
  type CalendarLinkInvitee,
  type CalendarLinkMatch,
  type CalendarLinkState,
  type CalendarNote,
  type EligibleCalendarEvent,
  type GoogleCalendarAttendee,
  type GoogleCalendarEvent,
  type GoogleCalendarEventTime,
  type LinkableCalendarEvent,
} from "./calendar-link.js";

// ── TinyCloud node hosts ─────────────────────────────────────────────
export { sameTinyCloudNode } from "./tinycloud-node.js";
// ── TrustBot runtime settings (TC-4558) ─────────────────────────────
export {
  TRUSTBOT_CONFIG_PATH,
  TRUSTBOT_PROVIDER_KINDS,
  LOCAL_PRESETS,
  LOCAL_PRESET_URLS,
  CURATED_LOCAL_TOOLS_V1,
  SENSITIVE_HOME_DIRS,
  SENSITIVE_SYSTEM_DIRS,
  SENSITIVE_FILE_NAMES,
  isTrustbotProviderKind,
  isLocalProvider,
  privacyRegimeFor,
  offlineFallbackDefaultFor,
  localPresetKind,
  defaultLocalScope,
  defaultTrustbotConfig,
  loopbackUrl,
  withProvider,
  parseTrustbotConfig,
  isSensitivePath,
  localPathAllowed,
  type TrustbotProviderKind,
  type LocalPreset,
  type PrivacyRegime,
  type OfflineFallback,
  type TrustbotProvider,
  type CuratedLocalTool,
  type LocalScope,
  type TrustbotConfigV1,
} from "./trustbot-config.js";
export { feedTaskAcceptV2, feedTaskCommand, feedTasksView, scheduledMeetingQuery, type FeedTaskCommand, type FeedTasksView } from "./feed-tasks.js";
export { feedPostCommand, feedPostsAcceptV2, feedPostsView, type FeedPostCommand, type FeedPostsView } from "./feed-posts.js";
// ── TinyCloud Agent Protocol (TCAP v1) ──────────────────────────────
export {
  HEX64_RE,
  isSha256Hex,
  sha256Hex,
  canonicalJson,
  sha256CanonicalJson,
  TCAP_VERSION,
  TCAP_CAPABILITIES_PATH,
  TCAP_RUNTIMES,
  TCAP_ENVIRONMENTS,
  PRIVACY_REGIMES,
  TCAP_TURN_MODES,
  TCAP_TURN_EVENT_TYPES,
  isTcapRuntimeKind,
  isTcapEnvironment,
  isTcapPrivacyRegime,
  isTcapTurnMode,
  privacyRegimeForProvider,
  defaultRuntimeDescriptor,
  isTcapRuntimeDescriptor,
  TCAP_ASK_TERMS_DOMAIN,
  TCAP_ACTION_TERMS_DOMAIN,
  TCAP_CARD_UNDO_SECONDS,
  TCAP_SNOOZE_DEADLINE_BUFFER_MS,
  TCAP_REPORT_FIELD_MAX_CHARS,
  TCAP_MAX_CARD_COMMENTS,
  TCAP_MAX_CARD_COMMENT_CHARS,
  computeAskTermsOf,
  computeActionTermsOf,
  checkSnoozeCard,
  canSnoozeCard,
  isTcapReportCard,
  isTcapCardComment,
  BOT_STATE_PREFIX,
  SOVEREIGN_STATE_FILES,
  OWNER_ONLY_STATE_FILES,
  SOVEREIGN_STATE_LIMITS,
  MAX_LAWS_RULES,
  TCAP_STATE_DOCUMENT_KINDS,
  TCAP_WARD_STATUSES,
  isSovereignStateFile,
  isOwnerOnlyStateFile,
  botStatePrefixFor,
  botStateKey,
  hasRawSecret,
  type TcapRuntimeKind,
  type TcapEnvironment,
  type TcapPrivacyRegime,
  type TcapTurnMode,
  type TcapTurnEventType,
  type TcapTurnEvent,
  type TcapCapabilities,
  type TcapRuntimeDescriptor,
  type RuntimeDescriptorOverrides,
  type TcapAskTermsInput,
  type TcapActionMessageBotsPayload,
  type TcapActionSecretCallPayload,
  type TcapActionTermsPayload,
  type TcapSnoozeCardInput,
  type TcapSnoozeBlockReason,
  type TcapSnoozeCheck,
  type TcapReportCard,
  type TcapCardComment,
  type SovereignStateFile,
  type OwnerOnlyStateFile,
  type TcapStateDocumentKind,
  type TcapStateCodec,
  type TcapStateFileDigest,
  type TcapStateManifestV1,
  type TcapStateDocumentV1,
  type TcapWardStatus,
  type TcapWardV1,
} from "./tcap/index.js";
