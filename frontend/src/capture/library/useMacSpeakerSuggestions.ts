import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { withDeadline } from "@/lib/abortTimeout";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { identifyLocalSpeakers, macTranscriptEngine } from "@/lib/speakerNaming/localSpeakers";
import { currentNameSuggestions, type ShownNameSuggestions } from "@/lib/speakerNaming/nameSuggestions";
import { speakerNameSuggestionsEnabled } from "@/lib/speakerNaming/namingFeature";
import { localNamingPreference, subscribeNamingPreference } from "@/lib/speakerNaming/suggestSpeakerNames";
import { currentAccountGeneration, subscribeAccountGeneration } from "@/lib/voiceNotes/accountContext";
import { readCallNamesOnThisMac } from "@/lib/voiceNotes/callNames";
import { localSpeakerTurns } from "@/lib/voiceNotes/channelDiarization";
import { getDesktopCaptureExtras, readCallNamesState } from "@/lib/voiceNotes/desktopCaptureExtras";
import { VoiceNotes } from "@/lib/voiceNotes/nativeVoiceNotes";
import { readCallParticipants } from "./callParticipants";
import { isCallPersonLabel } from "./speakerNamesCopy";
import type { SpeakerNames } from "./speakerNames";
import type { NameSuggestionsController } from "./useNameSuggestions";

interface Input {
  did: string;
  id: string;
  engine: unknown;
  lines: readonly FirefliesSentence[];
  metadata: Record<string, unknown> | null;
}

type Result = { names: ShownNameSuggestions; ended: readonly string[] } | "disabled" | "unavailable" | "failed";

/** No space client, remote matcher, download, or transcript write. A saved row alone never authorizes
 * reading an audio file: check the currently visible local recording and account before native work. */
async function analyse(input: Input, signal: AbortSignal): Promise<Result> {
  const { did, id, engine, lines, metadata } = input;
  if (!lines.some((line) => line.channel === 1 && line.speaker_id?.startsWith("local:"))) return { names: {}, ended: [] };
  const calls = getDesktopCaptureExtras()?.callNames;
  if (!calls || !macTranscriptEngine(engine)) return "unavailable";
  const allowed = async () => {
    const state = readCallNamesState(await calls.get());
    return state?.enabled && state.permission === "granted";
  };
  if (!await allowed()) return "disabled";
  const { recordings } = await VoiceNotes.listPending();
  const note = recordings.find((item) => item.id === id);
  if (!note || note.owner !== did || note.ownerUnknown || note.channels !== 2 || note.options?.transcriber !== "on-device") return "unavailable";
  signal.throwIfAborted();
  const participants = readCallParticipants(metadata) ?? await readCallNamesOnThisMac(id);
  if (!participants || participants.truncated) return "unavailable";
  const timeline = await calls.readSpeaking?.(id);
  if (!timeline && !lines.some((line) => line.channel === 1 && /\b(?:my name is|i['’]m|i am)\s+/iu.test(line.text))) return { names: {}, ended: [] };
  signal.throwIfAborted();
  const turns = await localSpeakerTurns(id, did);
  if (!turns) return "unavailable";
  signal.throwIfAborted();
  if (!await allowed()) return "disabled";
  signal.throwIfAborted();
  return { names: identifyLocalSpeakers(lines, turns, participants, timeline, engine), ended: note.ledger?.speakerSuggestionsEnded ?? [] };
}

// Only the dismissal is durable. Never store the quote, inferred identity, or a voice identifier.
const dismissedKey = (did: string, id: string, label: string) => `exo.localNaming.dismissed:${JSON.stringify([did, id, label])}`;
function hidden(did: string, id: string, label: string) {
  try { return localStorage.getItem(dismissedKey(did, id, label)) !== null; } catch { return true; }
}

export function useMacSpeakerSuggestions(options: {
  tcw: TinyCloudWeb | null; did: string | null; id: string | null; engine: unknown; metadata: Record<string, unknown> | null;
  lines: readonly FirefliesSentence[] | null | undefined; overrides: SpeakerNames | undefined;
}): NameSuggestionsController | undefined {
  const { tcw, did, id, engine, metadata, lines, overrides } = options;
  const automatic = useSyncExternalStore(subscribeNamingPreference, () => localNamingPreference(tcw), () => null);
  const generation = useSyncExternalStore(subscribeAccountGeneration, currentAccountGeneration, currentAccountGeneration);
  const eligible = !!overrides && speakerNameSuggestionsEnabled() && macTranscriptEngine(engine);
  const input = useMemo((): Input | null => eligible && id && did && lines?.some((line) => isCallPersonLabel(line.speaker_name ?? "")
    && !line.speaker_id?.startsWith("call:")) ? { did, id, engine, lines, metadata } : null,
  [eligible, id, did, engine, lines, metadata, generation]);
  const [request, setRequest] = useState<{ input: Input; automatic: boolean | null } | null>(null);
  const [finished, setFinished] = useState<{ input: Input; result: Result } | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [saveError, setSaveError] = useState(false);
  const named = input !== null && input.lines.every(({ speaker_name: label }) =>
    !label || !isCallPersonLabel(label) || (overrides && Object.hasOwn(overrides, label)));
  const run = !named && (automatic === true || (request !== null && request.input === input && request.automatic === automatic));
  useEffect(() => {
    if (!input || !run) { setFinished(null); return; }
    const controller = new AbortController();
    const complete = (result: Result) => { if (!controller.signal.aborted) setFinished({ input, result }); };
    void withDeadline(120_000, (signal) => analyse(input, signal), controller.signal).then(complete, () => complete("failed"));
    return () => controller.abort();
  }, [input, run, request]);
  if (!input || !overrides) return undefined;
  const result = run && finished?.input === input ? finished.result : null;
  const names: Record<string, ShownNameSuggestions[string]> = {};
  const made = metadata?.speaker_suggestions_made;
  const earlier = currentNameSuggestions(metadata)?.dismissed;
  if (result && typeof result !== "string") {
    const taken = Object.values(overrides).map((name) => name.trim().toLowerCase());
    for (const [label, suggestion] of Object.entries(result.names)) {
      if (Object.hasOwn(overrides, label) || taken.includes(suggestion.name.toLowerCase()) || result.ended.includes(label)
        || (made && typeof made === "object" && Object.hasOwn(made, label)) || earlier?.includes(label)
        || dismissed.has(dismissedKey(input.did, input.id, label)) || hidden(input.did, input.id, label)) continue;
      names[label] = suggestion;
    }
  }
  const dismiss = (label: string) => {
    const key = dismissedKey(input.did, input.id, label);
    setDismissed((before) => new Set(before).add(key));
    try { localStorage.setItem(key, "1"); } catch { setSaveError(true); }
  };
  // Keep the dismissal action for “Go back to Them N”, even if the last open suggestion was just accepted.
  if (named) return { names, dismiss, local: { status: "named", saveError }, suggest: null };
  const status = !run ? "idle" : result === null ? "checking" : typeof result === "string" ? result : "done";
  return { names, dismiss, local: { status, saveError }, suggest: status === "checking" ? null : () => {
    setFinished(null);
    setRequest({ input, automatic });
  } };
}
