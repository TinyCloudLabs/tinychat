// Runs the naming of a voice note's speakers and stores what it finds as suggestions on the note's row.
//
// One runner per signed-in space (CaptureSurface owns it). A run is asked for when a voice note changes or is
// opened (`consider`: it runs only if "Suggest speaker names" is on, the note qualifies and has no suggestions for
// the transcript it now shows) or by the note menu's "Suggest names" (`suggest`: it always runs on a note that
// qualifies). At most one run per note at a time.
//
// Which notes qualify: a voice note whose committed transcript is `transcribed` by Private or Powerful (never an
// on-device or a pasted one), with at least one label a name may be suggested for, and whose request fits the
// API's body limit. A note that does not qualify gets no run and nothing is written.
//
// A run reads the transcript and the candidate names from the space, asks the model NAMING_READINGS times, and
// writes `metadata.speaker_name_suggestions` while auto-applying agreed names onto `metadata.speaker_names` (marked
// in `metadata.speaker_suggestions` as `"ai_transcript"` or `"voiceprint"`, never overwriting an existing name) in
// one atomic UPDATE. A run with no names still writes an empty result, so the note is not read again. A failed run
// writes nothing, retries once on the next change (or after a short backoff timer), and backs off with cooldowns
// instead of giving up permanently for the whole session. Diagnostic warnings log only fixed stage/reason codes,
// counts, byte sizes, and HTTP status codes: never transcript text, model text, speaker names, or raw error messages.
import { CALENDAR_LINK_KEY, parseCalendarLink } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { captureEvents } from "@/capture/captureEvents";
import { CALL_PARTICIPANTS_KEY, parseCallParticipants } from "@/capture/library/callParticipants";
import { EARLIER_SPEAKER_NAMES_KEY } from "@/capture/library/speakerNames";
import { calendarLinkingEnabled } from "@/lib/calendarLink/calendarLinkFeature";
import { CONNECTORS_SQL_DB_NAME } from "@/lib/connectors/connectorStore";
import { readTranscript } from "@/lib/connectors/meetingExplorer";
import { logPipeline } from "@/lib/debugLog";
import { scheduledSpace } from "@/lib/spaceQueue";
import { readTranscriptCommit } from "@/lib/voiceNotes/voiceNoteCommits";
import { writeRowNameSuggestions } from "@/lib/voiceNotes/nameSuggestionRows";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";

import { readCalendarOwnerName } from "./calendarTitleName";
import { readCandidateNames } from "./candidateNames";
import { inviteeSuggestion, type InviteeSuggestion } from "./inviteeSuggestion";
import { NAME_SUGGESTIONS_KEY, NAMED_ENGINES } from "./nameSuggestions";
import { classifyNamingChatError, MAX_NAMING_REQUEST_BYTES, NAMING_MODEL, namingRequestBytes, type ReadNames } from "./namingChat";
import { buildNamingPrompt, flatText, suggestibleLabels } from "./namingPrompt";
import { agreeOnNames, parseReading, type SuggestedName } from "./parseNaming";
import { extractVoiceprintMatches, reconcileCascadeNames, type VoiceprintMatcher } from "./voiceprintCascade";
import { voiceprintNamingEnabled } from "./voiceprintFeature";

/** Immediate automatic attempts before cooldown gating kicks in. */
const AUTOMATIC_ATTEMPTS = 2;
/**
 * Cooldown schedule (ms) for transient automatic failures:
 *   failure 1 -> background retry after 1 min (immediate change/open still retries right away)
 *   failure 2 -> 5 min cooldown + background retry
 *   failure 3 -> 15 min cooldown + background retry
 *   failure 4+ -> 60 min cooldown on later change/open (no further background timers)
 */
const DEFAULT_RETRY_SCHEDULE_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** Automatic background retry timers are scheduled up to this many failures per note. */
const MAX_SCHEDULED_RETRIES = 3;
/** Cooldown after a 402 credit refusal before automatic runs try again (1 hour, not forever). */
const DEFAULT_PAYWALL_COOLDOWN_MS = 60 * 60_000;

export interface NamingRunnerDeps {
  /** The signed-in account's space. Reads take the Library's queue (scheduledSpace); the write takes the space write lane. */
  tcw: TinyCloudWeb;
  read: ReadNames;
  /** The "Suggest speaker names" setting. A setting that cannot be read starts no run: the next change asks again. */
  automatic: () => Promise<boolean>;
  /** Called when a run's model calls have returned: they have spent credits. */
  onSpent?: () => void;
  /** Optional Track 1 voiceprint matcher run ahead of Calendar elimination & Kimi when `voiceprintEnabled()` is true. */
  matchVoiceprints?: VoiceprintMatcher;
  /** Feature-flag override for tests; defaults to `voiceprintNamingEnabled` (`VITE_BIOMETRICS_VOICEPRINTS === "true"`). */
  voiceprintEnabled?: () => boolean;
  /** Clock override for deterministic cooldown tests. */
  now?: () => number;
  /** Backoff schedule override for tests (ms per failure count, 1-indexed). */
  retryScheduleMs?: readonly number[];
  /** Paywall cooldown override for tests (ms). */
  paywallCooldownMs?: number;
}

export interface NamingRunner {
  /** A voice note changed, or was opened: name its speakers unless that is off, done, or not for this note. */
  consider: (sourceId: string) => void;
  /** The user's "Suggest names": run now, and replace what is stored (dismissed suggestions included). */
  suggest: (sourceId: string) => void;
  /** Stop every run (another account, or unmount). */
  cancelAll: () => void;
  /** Resolves once no run is going. */
  idle: () => Promise<void>;
}

interface Job {
  controller: AbortController;
  /** The user asked for this run; an automatic one becomes the user's when "Suggest names" is chosen while it runs. */
  menu: boolean;
  /** The note changed while this run was going: it is considered again afterwards. */
  again: boolean;
}

/**
 * What a run needs of the note's row. The row's whole `metadata` is never read: it can hold the transcript's text.
 * Its calendar link is small (an event's title and times and at most 100 invitees).
 */
const NOTE_QUERY = `SELECT id, started_at, duration_secs, json_extract(metadata, '$.capture'),
    json_extract(metadata, '$.${NAME_SUGGESTIONS_KEY}.hash'), json_extract(metadata, '$.${EARLIER_SPEAKER_NAMES_KEY}'),
    json_extract(metadata, '$.${CALL_PARTICIPANTS_KEY}'), json_extract(metadata, '$.${CALENDAR_LINK_KEY}')
  FROM connector_meeting WHERE source = '${VOICE_NOTE_SOURCE}' AND source_id = ? AND json_valid(metadata)`;

/** A list or an object as `json_extract` returns it (its JSON text); null when there is none or it cannot be read. */
function extracted(cell: unknown): unknown {
  try { return typeof cell === "string" ? JSON.parse(cell) as unknown : null; } catch { return null; }
}

/** The row's `earlier_speaker_names`. */
function earlierNames(cell: unknown): string[] {
  const list = extracted(cell);
  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/**
 * Drops a conflicting weak `inferred` LLM guess on a 1:1 when the linked calendar event already identifies the remote
 * guest, so an incidental third-party mention never hides the 1:1 calendar suggestion. Strong evidence
 * (`self-introduction`, `introduced`, `thanked`) still wins.
 */
export function reconcileWithCalendarGuest(
  names: Record<string, SuggestedName>,
  calendarGuest: InviteeSuggestion | null,
): Record<string, SuggestedName> {
  if (!calendarGuest) return names;
  const guess = names[calendarGuest.label];
  if (!guess || guess.basis !== "inferred") return names;
  const calNorm = flatText(calendarGuest.name);
  const guessNorm = flatText(guess.name);
  const calFirst = calNorm.split(" ")[0] ?? "";
  const guessFirst = guessNorm.split(" ")[0] ?? "";
  if (calNorm === guessNorm || (calFirst !== "" && calFirst === guessFirst)) return names;
  const filtered: Record<string, SuggestedName> = { ...names };
  delete filtered[calendarGuest.label];
  return filtered;
}

type NamingStage =
  | "query_note"
  | "read_commit"
  | "read_transcript"
  | "read_candidates"
  | "voiceprint_match"
  | "model_read"
  | "parse_readings"
  | "write_suggestions";

type NamingDiagReason =
  | "request_too_large"
  | "session_paywall_refused"
  | "max_attempts_reached"
  | "transcript_unreadable"
  | "paywall"
  | "too_few_readings"
  | "aborted"
  | "error";

interface NamingReadDiag {
  replies: number;
  emptyReplies: number;
  parsed: number;
  paywall: boolean;
  errors?: readonly string[];
}

function logNamingDiag(
  sourceId: string,
  event: "skipped" | "failed",
  details: {
    trigger: "auto" | "menu";
    reason: NamingDiagReason;
    stage?: NamingStage;
    attempt?: number | null;
    bodyBytes?: number;
    maxBytes?: number;
    read?: NamingReadDiag;
    errorCode?: string;
  },
): void {
  const payload = {
    event,
    sourceId,
    trigger: details.trigger,
    reason: details.reason,
    ...(details.stage ? { stage: details.stage } : {}),
    ...(details.attempt !== undefined ? { attempt: details.attempt } : {}),
    ...(details.bodyBytes !== undefined ? { bodyBytes: details.bodyBytes } : {}),
    ...(details.maxBytes !== undefined ? { maxBytes: details.maxBytes } : {}),
    ...(details.errorCode ? { errorCode: details.errorCode } : {}),
    ...(details.read ? {
      replies: details.read.replies,
      emptyReplies: details.read.emptyReplies,
      parsed: details.read.parsed,
      paywall: details.read.paywall,
      ...(details.read.errors && details.read.errors.length > 0 ? { errors: details.read.errors } : {}),
    } : {}),
  };
  console.warn("[SpeakerNaming]", payload);
  logPipeline("speaker_naming", sourceId, `${event}:${details.reason}`, {
    ...(details.bodyBytes !== undefined ? { bodyBytes: details.bodyBytes } : {}),
  });
}

export function createNamingRunner(deps: NamingRunnerDeps): NamingRunner {
  const space = scheduledSpace(deps.tcw);
  const now = deps.now ?? (() => Date.now());
  const retrySchedule = deps.retryScheduleMs && deps.retryScheduleMs.length > 0
    ? deps.retryScheduleMs : DEFAULT_RETRY_SCHEDULE_MS;
  const paywallCooldownMs = deps.paywallCooldownMs ?? DEFAULT_PAYWALL_COOLDOWN_MS;
  const jobs = new Map<string, Job>();
  const runs = new Set<Promise<void>>();
  /** Automatic runs that failed, by note, with the earliest timestamp the next automatic run may start. */
  const failures = new Map<string, { count: number; retryAt: number }>();
  /** Pending background retry timers for notes whose automatic run hit a transient failure. */
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The transcript revision for which a note needs no further automatic run in this session: it got suggestions, or does not qualify. */
  const settled = new Map<string, string>();
  /** Skip keys already logged for a note in this cooldown window, to avoid spamming on repeated library-changed events. */
  const loggedSkips = new Map<string, string>();
  /** Timestamp until which automatic runs pause after a 402 credit refusal (0 = not refused). */
  let refusedUntil = 0;

  const clearRetryTimer = (sourceId: string) => {
    const timer = retryTimers.get(sourceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(sourceId);
    }
  };

  const scheduleRetry = (sourceId: string, delayMs: number) => {
    clearRetryTimer(sourceId);
    const timer = setTimeout(() => {
      retryTimers.delete(sourceId);
      consider(sourceId);
    }, delayMs);
    retryTimers.set(sourceId, timer);
  };

  const run = async (sourceId: string, job: Job): Promise<void> => {
    const current = () => jobs.get(sourceId) === job;
    let failed = false;
    let sawPaywall = false;
    /** An automatic run found nothing to do: the note has its suggestions, or the setting is off. */
    let nothingToDo = false;
    let stage: NamingStage = "query_note";
    let bodyBytes: number | undefined;
    let failureReason: NamingDiagReason | undefined;
    let readDiag: NamingReadDiag | undefined;
    try {
      const rows = await space.sql.db(CONNECTORS_SQL_DB_NAME).query(NOTE_QUERY, [sourceId]);
      if (!rows.ok) throw new Error(rows.error.message);
      const row = rows.data.rows[0] as unknown[] | undefined;
      if (!current() || !row || row[3] === "pasted") return;
      stage = "read_commit";
      const commit = await readTranscriptCommit(space, sourceId);
      if (!current() || !commit || commit.outcome !== "transcribed" || !NAMED_ENGINES.has(commit.engine)) return;
      if (!job.menu) {
        nothingToDo = row[4] === commit.hash || settled.get(sourceId) === commit.hash || !await deps.automatic().catch(() => false);
        if (nothingToDo || !current()) return;
      }
      stage = "read_transcript";
      const transcript = await readTranscript(space, VOICE_NOTE_SOURCE, sourceId, commit.bodyKey);
      if (!current()) return;
      if (transcript.status !== "ok") {
        failureReason = "transcript_unreadable";
        throw new Error("The transcript could not be read");
      }
      const eligible = suggestibleLabels(transcript.sentences);
      if (eligible.size === 0) {
        settled.set(sourceId, commit.hash);
        return;
      }
      stage = "read_candidates";
      const callParticipants = parseCallParticipants(extracted(row[6]));
      const calLink = calendarLinkingEnabled() ? parseCalendarLink(extracted(row[7])) : null;
      const calendarOwner = calLink ? await readCalendarOwnerName(space) : null;
      const selfNames = [
        ...(callParticipants?.people ?? [])
          .filter((person) => person.self && person.name)
          .map((person) => person.name),
        ...(calendarOwner ? [calendarOwner] : []),
      ];
      const candidates = await readCandidateNames(space, {
        // The people of this call, as the names in the call read them (the same reader, so the same cleaning).
        call: callParticipants?.people.map((person) => person.name) ?? [],
        // The people invited to the linked event, by display name (or strict 1:1 title person name when Google omits displayName).
        calendarLink: calLink,
        selfNames,
        earlier: earlierNames(row[5]),
        startedAt: typeof row[1] === "string" ? row[1] : null,
        durationSecs: typeof row[2] === "number" ? row[2] : null,
      });
      if (!current()) return;

      // Cascade step 1: Track 1 voiceprint matching (behind VITE_BIOMETRICS_VOICEPRINTS=true).
      // Fails open to Calendar + Kimi if the voiceprint matcher errors transiently.
      stage = "voiceprint_match";
      let vpMatched: Record<string, SuggestedName> = {};
      let vpMatchedNames: Record<string, string> = {};
      let vpAbstained = new Set<string>();
      const useVoiceprints = (deps.voiceprintEnabled ?? voiceprintNamingEnabled)();
      if (useVoiceprints && deps.matchVoiceprints) {
        try {
          const vpResults = await deps.matchVoiceprints(
            { sourceId, eligibleLabels: [...eligible], candidateNames: candidates },
            job.controller.signal,
          );
          if (!current()) return;
          const extractedVp = extractVoiceprintMatches(vpResults, eligible);
          vpMatched = extractedVp.matched;
          vpMatchedNames = extractedVp.matchedNames;
          vpAbstained = extractedVp.abstainedLabels;
        } catch (err) {
          if (job.controller.signal.aborted) throw err;
          // Non-fatal: continue with Calendar + Kimi.
        }
      }

      // Cascade step 2: Calendar invitee suggestion (1:1, or N-1 group elimination using voiceprint matches).
      const calGuest = calLink ? inviteeSuggestion(calLink, callParticipants, transcript.sentences, selfNames, vpMatchedNames) : null;

      // Short-circuit Kimi when voiceprints (plus optional N-1 calendar elimination) already cover every eligible speaker.
      const remainingEligible = new Set(
        [...eligible].filter((label) => !Object.hasOwn(vpMatched, label) && calGuest?.label !== label),
      );
      if (Object.keys(vpMatched).length > 0 && remainingEligible.size === 0) {
        stage = "write_suggestions";
        await writeRowNameSuggestions(deps.tcw, String(row[0]),
          { hash: commit.hash, model: "voiceprint", at: new Date().toISOString(), names: vpMatched, dismissed: [] }, job.menu);
        settled.set(sourceId, commit.hash);
        failures.delete(sourceId);
        loggedSkips.delete(sourceId);
        clearRetryTimer(sourceId);
        captureEvents.emit("library-changed", { source: VOICE_NOTE_SOURCE, sourceId });
        return;
      }

      // Cascade step 3: Kimi 3x consensus for remaining unknown speakers, anchored with voiceprint-identified speakers.
      const prompt = buildNamingPrompt(
        transcript.sentences,
        candidates,
        Object.keys(vpMatchedNames).length > 0 ? vpMatchedNames : undefined,
      );
      bodyBytes = namingRequestBytes(prompt.messages);
      if (bodyBytes > MAX_NAMING_REQUEST_BYTES) {
        settled.set(sourceId, commit.hash);
        logNamingDiag(sourceId, "skipped", {
          trigger: job.menu ? "menu" : "auto",
          reason: "request_too_large",
          bodyBytes,
          maxBytes: MAX_NAMING_REQUEST_BYTES,
        });
        return;
      }
      stage = "model_read";
      const { replies, paywall, errors } = await deps.read(prompt.messages, job.controller.signal);
      deps.onSpent?.();
      if (paywall) {
        sawPaywall = true;
        refusedUntil = now() + paywallCooldownMs;
      }
      if (!current()) return;
      stage = "parse_readings";
      const outcome = agreeOnNames(replies, prompt, candidates, eligible);
      if (!outcome.ok) {
        const parsed = replies.filter((reply) => parseReading(reply) !== null).length;
        const emptyReplies = replies.filter((reply) => reply.trim() === "").length;
        readDiag = {
          replies: replies.length,
          emptyReplies,
          parsed,
          paywall,
          ...(errors && errors.length > 0 ? { errors } : {}),
        };
        failureReason = paywall ? "paywall" : "too_few_readings";
        throw new Error("Too few readings");
      }
      stage = "write_suggestions";
      const reconciledNames = Object.keys(vpMatched).length > 0 || vpAbstained.size > 0
        ? reconcileCascadeNames({
          voiceprintNames: vpMatched,
          llmNames: outcome.names,
          calendarGuest: calGuest,
          abstainedLabels: vpAbstained,
        })
        : reconcileWithCalendarGuest(outcome.names, calGuest);
      await writeRowNameSuggestions(deps.tcw, String(row[0]),
        { hash: commit.hash, model: NAMING_MODEL, at: new Date().toISOString(), names: reconciledNames, dismissed: [] }, job.menu);
      settled.set(sourceId, commit.hash);
      failures.delete(sourceId);
      loggedSkips.delete(sourceId);
      clearRetryTimer(sourceId);
      if (!sawPaywall) refusedUntil = 0;
      // The open note reads its row again. A listener that asks the runner about the note again ends at the hash.
      captureEvents.emit("library-changed", { source: VOICE_NOTE_SOURCE, sourceId });
    } catch (caught) {
      failed = true;
      if (current()) {
        const attempt = job.menu ? null : (failures.get(sourceId)?.count ?? 0) + 1;
        const aborted = job.controller.signal.aborted || (caught instanceof Error && caught.name === "AbortError");
        const reason: NamingDiagReason = aborted ? "aborted" : (failureReason ?? "error");
        const errorCode = stage === "model_read" ? classifyNamingChatError(caught) : undefined;
        logNamingDiag(sourceId, "failed", {
          trigger: job.menu ? "menu" : "auto",
          stage,
          reason,
          attempt,
          ...(bodyBytes !== undefined ? { bodyBytes } : {}),
          ...(readDiag ? { read: readDiag } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
      }
    } finally {
      if (current()) {
        jobs.delete(sourceId);
        if (failed && !job.menu) {
          const count = (failures.get(sourceId)?.count ?? 0) + 1;
          const delayMs = retrySchedule[Math.min(count - 1, retrySchedule.length - 1)]!;
          const retryAt = count < AUTOMATIC_ATTEMPTS ? now() : now() + delayMs;
          failures.set(sourceId, { count, retryAt });
          if (!sawPaywall && count <= MAX_SCHEDULED_RETRIES) {
            scheduleRetry(sourceId, delayMs);
          }
        }
        // "Suggest names" was chosen while an automatic run was finding nothing to do: it runs after all.
        if (nothingToDo && job.menu) begin(sourceId, true);
        else if (job.again) consider(sourceId);
      }
    }
  };

  const begin = (sourceId: string, menu: boolean) => {
    clearRetryTimer(sourceId);
    const job: Job = { controller: new AbortController(), menu, again: false };
    jobs.set(sourceId, job);
    const going = run(sourceId, job).finally(() => runs.delete(going));
    runs.add(going);
  };

  const consider = (sourceId: string) => {
    const job = jobs.get(sourceId);
    if (job) { job.again = true; return; }
    const currentNow = now();
    const failure = failures.get(sourceId);
    const attempts = failure?.count ?? 0;
    const paywallPaused = refusedUntil > currentNow;
    const inCooldown = failure !== undefined && attempts >= AUTOMATIC_ATTEMPTS && currentNow < failure.retryAt;
    if (paywallPaused || inCooldown) {
      const reason: NamingDiagReason = paywallPaused ? "session_paywall_refused" : "max_attempts_reached";
      const skipKey = `${reason}:${paywallPaused ? refusedUntil : failure!.retryAt}`;
      if (loggedSkips.get(sourceId) !== skipKey) {
        loggedSkips.set(sourceId, skipKey);
        logNamingDiag(sourceId, "skipped", { trigger: "auto", reason, attempt: attempts });
      }
      return;
    }
    begin(sourceId, false);
  };

  return {
    consider,
    suggest: (sourceId) => {
      const job = jobs.get(sourceId);
      if (job) job.menu = true;
      else begin(sourceId, true);
    },
    cancelAll: () => {
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      for (const job of jobs.values()) job.controller.abort();
      jobs.clear();
    },
    idle: async () => { while (runs.size > 0) await Promise.all(runs); },
  };
}
