// Voiceprint -> Calendar Elimination -> Kimi Anchors cascade helpers (pure functions).
//
// Integrates Track 1 match-only voiceprint results (`POST /v1/biometrics/voiceprint/match`) ahead of
// Calendar invitee elimination and Kimi transcript consensus without ever handling raw biometric templates.
import { cleanSpeakerName } from "@/capture/library/speakerNames";
import { isPersonName } from "@/lib/meetingTitle";

import type { InviteeSuggestion } from "./inviteeSuggestion";
import { flatText } from "./namingPrompt";
import { VOICEPRINT_BASIS, type SuggestedName } from "./parseNaming";

/** Mirrors `ptx#183`'s `maxCandidates` cap for a single `/v1/biometrics/voiceprint/match` request. */
export const MAX_VOICEPRINT_CANDIDATES = 30;

/** Metadata-only reference to an active delegated voiceprint (never contains raw template floats). */
export interface VoiceprintDelegationRef {
  delegateId: string;
  displayName: string;
  lastUsedAt?: string | null;
}

/** Match-only response item returned by `POST /v1/biometrics/voiceprint/match` (`ptx#183`). */
export interface VoiceprintTrackMatchResult {
  track_id: string;
  delegate_id: string | null;
  display_name: string | null;
  confidence: number;
  matched: boolean;
  abstained: boolean;
}

export interface VoiceprintMatchRequest {
  sourceId: string;
  /** Stored speaker labels eligible for naming (e.g. "Them", "Them 1", "Them 2"). */
  eligibleLabels: readonly string[];
  /** Prioritized names from call participants, linked calendar invitees, and recent meetings. */
  candidateNames: readonly string[];
}

export type VoiceprintMatcher = (
  request: VoiceprintMatchRequest,
  signal: AbortSignal,
) => Promise<readonly VoiceprintTrackMatchResult[]>;

export interface VoiceprintExtraction {
  /** Eligible stored label -> voiceprint suggestion (`basis: "voiceprint"`). */
  matched: Record<string, SuggestedName>;
  /** Eligible stored label -> display name, convenient for Calendar elimination & Kimi anchors. */
  matchedNames: Record<string, string>;
  /** Labels that cleared the similarity floor but abstained on margin (strong signal of a merged speaker cluster). */
  abstainedLabels: Set<string>;
  /** Delegate IDs that matched 2+ distinct labels (signals over-split diarizer clusters of the same voice). */
  duplicateDelegates: Map<string, string[]>;
}

const STRONG_TRANSCRIPT_BASES = new Set(["self-introduction", "introduced", "thanked"]);

function samePerson(a: string, b: string): boolean {
  const na = flatText(a);
  const nb = flatText(b);
  if (na === "" || nb === "") return false;
  if (na === nb) return true;
  const fa = na.split(" ")[0] ?? "";
  const fb = nb.split(" ")[0] ?? "";
  return fa !== "" && fa === fb;
}

/**
 * Selects up to `maxCandidates` (default 30) active delegated voiceprints for a match request, prioritizing people
 * present in `prioritizedNames` (call window participants -> calendar invitees -> earlier/frequent contacts) before
 * filling remaining slots by most recent use. Never duplicates a `delegateId`.
 */
export function selectVoiceprintCandidates<T extends VoiceprintDelegationRef>(
  delegations: readonly T[],
  prioritizedNames: readonly string[],
  maxCandidates = MAX_VOICEPRINT_CANDIDATES,
): T[] {
  if (maxCandidates <= 0 || delegations.length === 0) return [];
  const seenIds = new Set<string>();
  const unique: T[] = [];
  for (const item of delegations) {
    if (!item.delegateId || seenIds.has(item.delegateId)) continue;
    seenIds.add(item.delegateId);
    unique.push(item);
  }
  if (unique.length <= maxCandidates) {
    // Still rank prioritized names first so callers get deterministic ordering.
    return rankCandidates(unique, prioritizedNames);
  }
  return rankCandidates(unique, prioritizedNames).slice(0, maxCandidates);
}

function rankCandidates<T extends VoiceprintDelegationRef>(
  delegations: readonly T[],
  prioritizedNames: readonly string[],
): T[] {
  const priority = new Map<string, number>();
  const firstNamePriority = new Map<string, number>();
  prioritizedNames.forEach((raw, idx) => {
    const norm = flatText(raw);
    if (!norm) return;
    if (!priority.has(norm)) priority.set(norm, idx);
    const first = norm.split(" ")[0] ?? "";
    if (first && !firstNamePriority.has(first)) firstNamePriority.set(first, idx);
  });

  const rankOf = (d: T): number => {
    const norm = flatText(d.displayName);
    if (priority.has(norm)) return priority.get(norm)!;
    const first = norm.split(" ")[0] ?? "";
    if (first && firstNamePriority.has(first)) return prioritizedNames.length + firstNamePriority.get(first)!;
    return Number.MAX_SAFE_INTEGER;
  };

  return delegations
    .map((item, originalIndex) => ({ item, rank: rankOf(item), originalIndex }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const ta = a.item.lastUsedAt ?? "";
      const tb = b.item.lastUsedAt ?? "";
      if (ta !== tb) return tb.localeCompare(ta);
      return a.originalIndex - b.originalIndex;
    })
    .map(({ item }) => item);
}

/**
 * Converts `/v1/biometrics/voiceprint/match` results into TinyCloud One suggestion records while tracking
 * margin-abstaining clusters (merged speakers) and duplicate delegate matches (over-split clusters).
 */
export function extractVoiceprintMatches(
  results: readonly VoiceprintTrackMatchResult[],
  eligible: ReadonlySet<string>,
): VoiceprintExtraction {
  const matched: Record<string, SuggestedName> = {};
  const matchedNames: Record<string, string> = {};
  const abstainedLabels = new Set<string>();
  const byDelegate = new Map<string, string[]>();

  for (const row of results) {
    const label = row.track_id;
    if (!eligible.has(label)) continue;
    if (row.abstained) {
      abstainedLabels.add(label);
      continue;
    }
    if (!row.matched || !row.display_name || !row.delegate_id) continue;
    const name = cleanSpeakerName(row.display_name);
    if (!isPersonName(name) || name === label) continue;
    matched[label] = { name, basis: VOICEPRINT_BASIS, quote: "" };
    matchedNames[label] = name;
    const labels = byDelegate.get(row.delegate_id);
    if (labels) labels.push(label);
    else byDelegate.set(row.delegate_id, [label]);
  }

  const duplicateDelegates = new Map<string, string[]>();
  for (const [delegateId, labels] of byDelegate) {
    if (labels.length >= 2) duplicateDelegates.set(delegateId, labels);
  }
  return { matched, matchedNames, abstainedLabels, duplicateDelegates };
}

/**
 * Combines voiceprint matches, Kimi consensus suggestions, and Calendar guest reconciliation with two safety guards:
 *   1. Conflict guard: if voiceprint matched a label AND Kimi found strong verbatim transcript evidence
 *      (`self-introduction`, `introduced`, `thanked`) naming a different person on that same label, abstain (drop both).
 *   2. Merged-cluster guard: if a label abstained in voiceprint matching (margin collision between two enrolled voices),
 *      drop weak `inferred` LLM guesses on that label so Kimi does not pin one name onto a merged speaker.
 */
export function reconcileCascadeNames(input: {
  voiceprintNames: Readonly<Record<string, SuggestedName>>;
  llmNames: Readonly<Record<string, SuggestedName>>;
  calendarGuest: InviteeSuggestion | null;
  abstainedLabels?: ReadonlySet<string>;
}): Record<string, SuggestedName> {
  const { voiceprintNames, llmNames, calendarGuest, abstainedLabels = new Set() } = input;
  const combined: Record<string, SuggestedName> = {};

  // 1. Apply LLM suggestions for non-voiceprint labels, respecting merged-cluster and calendar guards.
  for (const [label, guess] of Object.entries(llmNames)) {
    if (Object.hasOwn(voiceprintNames, label)) continue;
    if (abstainedLabels.has(label) && guess.basis === "inferred") continue;
    if (calendarGuest && calendarGuest.label === label && guess.basis === "inferred" && !samePerson(calendarGuest.name, guess.name)) {
      continue;
    }
    combined[label] = guess;
  }

  // 2. Apply voiceprint matches unless Kimi has strong verbatim evidence for a different person.
  for (const [label, vp] of Object.entries(voiceprintNames)) {
    const llm = llmNames[label];
    if (llm && STRONG_TRANSCRIPT_BASES.has(llm.basis) && !samePerson(vp.name, llm.name)) {
      // Conflict between acoustic match and explicit verbatim transcript evidence -> abstain safely.
      continue;
    }
    combined[label] = vp;
  }

  return combined;
}
