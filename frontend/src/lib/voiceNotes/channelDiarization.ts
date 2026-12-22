// Local channel-1 speaker diarization: aligns raw diarizer speaker turns (e.g. Pyannote Community-1 CoreML on Mac)
// onto stereo `private-cloud` or `on-device` transcripts so channel 0 stays "Me" and channel 1 becomes "Them" (with
// `speaker_id`) or "Them 1", "Them 2", … (with `speaker_id`).
//
// Loaded lazily via `import("./channelDiarization")` so the web entry chunk never carries it.
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { logPipeline, logPipelineError } from "@/lib/debugLog";

import { captureEngineKind } from "./captureEngine";
import { subscribeAccountGeneration } from "./accountContext";
import { commandAbsent } from "./desktop/tauriDesktopCaptureExtras";
import { getDesktopCaptureExtras } from "./desktopCaptureExtras";
import type { LocalTranscript } from "./nativeVoiceNotes";
import type { VoiceNoteTranscriptSave } from "./voiceNoteStore";

const STRAY_VOICE_MAX_SHARE = 0.05;
const STRAY_VOICE_MAX_SECONDS = 30;
const BACKCHANNEL_MAX_AVG_TURN_SECONDS = 1;
const BACKCHANNEL_MAX_SHARE = 0.12;

function sentenceGap(a: FirefliesSentence, b: FirefliesSentence): number {
  return Math.max(0, a.start_time - b.end_time, b.start_time - a.end_time);
}

/**
 * Normalises speaker names for a stereo note's sentences: channel 0 stays "Me", channel 1 becomes "Them" (when 0–1
 * main voices) or "Them 1", "Them 2", … in order of first appearance, folding stray / backchannel ghost voices into
 * the nearest main voice in time.
 */
function nameChannelSpeakers(sentences: readonly FirefliesSentence[]): FirefliesSentence[] {
  const others = sentences.filter((sentence) => sentence.channel === 1);
  const stats = new Map<string, { spoke: number; turns: number }>();
  for (const sentence of others) {
    if (!sentence.speaker_id) continue;
    const entry = stats.get(sentence.speaker_id) ?? { spoke: 0, turns: 0 };
    entry.spoke += Math.max(0, sentence.end_time - sentence.start_time);
    entry.turns += 1;
    stats.set(sentence.speaker_id, entry);
  }
  const total = [...stats.values()].reduce((sum, entry) => sum + entry.spoke, 0);
  const voices = [...stats]
    .filter(([, { spoke, turns }]) => {
      const share = total > 0 ? spoke / total : 0;
      const isStray = spoke < STRAY_VOICE_MAX_SECONDS && share < STRAY_VOICE_MAX_SHARE;
      const isBackchannel = turns > 0 && spoke / turns < BACKCHANNEL_MAX_AVG_TURN_SECONDS && share < BACKCHANNEL_MAX_SHARE;
      return !isStray && !isBackchannel;
    })
    .map(([id]) => id);
  const names = new Map(voices.map((id, index) => [id, `Them ${index + 1}`]));
  const named = others.filter((sentence) => sentence.speaker_id && names.has(sentence.speaker_id));

  return sentences.map((sentence) => {
    if (sentence.channel === 0) return { ...sentence, speaker_name: "Me" };
    if (sentence.channel !== 1) return sentence;
    if (voices.length < 2) return { ...sentence, speaker_name: "Them" };
    const own = sentence.speaker_id ? names.get(sentence.speaker_id) : undefined;
    if (own) return { ...sentence, speaker_name: own };
    const nearest = named.reduce((best, candidate) => (sentenceGap(candidate, sentence) < sentenceGap(best, sentence) ? candidate : best));
    return { ...sentence, speaker_name: names.get(nearest.speaker_id!)! };
  });
}

export interface DiarizationTurn {
  start: number;
  end: number;
  speaker: string;
}

const SPEAKER_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_TURNS = 50_000;
const MAX_TIME_SECONDS = 24 * 60 * 60;

/**
 * Validated diarization turns returned by `recorder_diarize_channel`, sorted by start time, or null when absent /
 * malformed.
 */
export function parseDiarizationTurns(raw: unknown): DiarizationTurn[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TURNS) return null;
  const turns: DiarizationTurn[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const { start, end, speaker } = item as Record<string, unknown>;
    if (
      typeof start !== "number" || !Number.isFinite(start) || start < 0 || start > MAX_TIME_SECONDS
      || typeof end !== "number" || !Number.isFinite(end) || end <= start || end > MAX_TIME_SECONDS
      || typeof speaker !== "string" || !SPEAKER_ID_RE.test(speaker)
    ) {
      return null;
    }
    turns.push({ start, end, speaker });
  }
  turns.sort((a, b) => a.start - b.start || a.end - b.end);
  return turns;
}

/**
 * Merges Pyannote-style short-turn / single-window ghost voices into their nearest real speaker before alignment onto
 * coarser ASR segments.
 *
 * A voice is kept as real when it accounts for at least 12% of remote speech, OR speaks for at least 25 s with either
 * sustained turns (avg >= 1.3 s) or a real turn (>= 5 s) spanning >= 70% of the call. Every dropped ghost turn takes
 * the speaker of the nearest kept turn in time.
 */
export function cleanDiarizationTurns(turns: readonly DiarizationTurn[]): DiarizationTurn[] {
  if (turns.length === 0) return [];
  const ordered = [...turns].sort((a, b) => a.start - b.start || a.end - b.end);
  const callStart = ordered[0]!.start;
  const callSpan = Math.max(1, ordered[ordered.length - 1]!.end - callStart);
  const stats = new Map<string, { n: number; secs: number; maxTurn: number; minT: number; maxT: number }>();
  let total = 0;
  for (const turn of ordered) {
    const duration = Math.max(0, turn.end - turn.start);
    total += duration;
    const cur = stats.get(turn.speaker) ?? { n: 0, secs: 0, maxTurn: 0, minT: Infinity, maxT: 0 };
    cur.n += 1;
    cur.secs += duration;
    cur.maxTurn = Math.max(cur.maxTurn, duration);
    cur.minT = Math.min(cur.minT, turn.start);
    cur.maxT = Math.max(cur.maxT, turn.end);
    stats.set(turn.speaker, cur);
  }
  if (stats.size <= 1 || total === 0) return ordered;
  const kept = new Set<string>();
  for (const [speaker, s] of stats) {
    const share = s.secs / total;
    const avg = s.secs / s.n;
    const spanShare = (s.maxT - s.minT) / callSpan;
    const isReal = share >= 0.12 || (s.secs >= 25 && (avg >= 1.3 || (s.maxTurn >= 5 && spanShare >= 0.7)));
    if (isReal) kept.add(speaker);
  }
  if (kept.size === 0) {
    const dominant = [...stats.entries()].sort((a, b) => b[1].secs - a[1].secs)[0]![0];
    kept.add(dominant);
  }
  if (kept.size === stats.size) return ordered;
  const keptTurns = ordered.filter((turn) => kept.has(turn.speaker));
  return ordered.map((turn) => {
    if (kept.has(turn.speaker)) return turn;
    const mid = (turn.start + turn.end) / 2;
    let best = keptTurns[0]!.speaker;
    let bestDist = Infinity;
    for (const candidate of keptTurns) {
      const dist = mid < candidate.start ? candidate.start - mid : mid > candidate.end ? mid - candidate.end : 0;
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate.speaker;
      }
    }
    return { ...turn, speaker: best };
  });
}

function bestSpeakerForSpan(start: number, end: number, turns: readonly DiarizationTurn[]): string | null {
  if (turns.length === 0) return null;
  const overlap = new Map<string, number>();
  for (const turn of turns) {
    if (turn.end <= start || turn.start >= end) continue;
    const amount = Math.min(end, turn.end) - Math.max(start, turn.start);
    if (amount > 0) overlap.set(turn.speaker, (overlap.get(turn.speaker) ?? 0) + amount);
  }
  let best: string | null = null;
  let bestOverlap = 0;
  for (const [speaker, amount] of overlap) {
    if (amount > bestOverlap) {
      bestOverlap = amount;
      best = speaker;
    }
  }
  if (best !== null) return best;
  const mid = (start + end) / 2;
  let bestDist = Infinity;
  for (const turn of turns) {
    const dist = mid < turn.start ? turn.start - mid : mid > turn.end ? turn.end - mid : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = turn.speaker;
    }
  }
  return best;
}

/**
 * Aligns channel-1 diarization turns onto stereo `FirefliesSentence[]`, setting `speaker_id` ("local:<speaker>") on
 * remote sentences and normalising names via `nameChannelSpeakers` ("Me" on channel 0; "Them" or "Them 1", "Them 2", …
 * on channel 1). Returns the input unchanged when `turns` is empty or no remote sentences exist.
 */
export function attachChannelDiarization(
  sentences: readonly FirefliesSentence[],
  turns: readonly DiarizationTurn[],
): FirefliesSentence[] {
  const cleaned = cleanDiarizationTurns(turns);
  if (cleaned.length === 0 || !sentences.some((sentence) => sentence.channel === 1)) {
    return [...sentences];
  }
  const tagged = sentences.map((sentence) => {
    if (sentence.channel !== 1) return sentence;
    const speaker = bestSpeakerForSpan(sentence.start_time, sentence.end_time, cleaned);
    if (speaker === null) return sentence;
    return {
      ...sentence,
      speaker_id: `local:${speaker}`,
      speaker_name: `Speaker ${speaker}`,
    };
  });
  return nameChannelSpeakers(tagged);
}

/**
 * Aligns channel-1 diarization turns onto a desktop stereo `LocalTranscript` (Whisper / Parakeet), leaving channel 0
 * ("Me") and any segments already assigned by the live call-window timeline (`call:`) untouched.
 */
export function attachLocalTranscriptDiarization(
  transcript: LocalTranscript,
  turns: readonly DiarizationTurn[],
): LocalTranscript {
  const cleaned = cleanDiarizationTurns(turns);
  if (cleaned.length === 0) return transcript;
  const hasRemote = transcript.segments.some((seg) => seg.channel === 1 && !seg.speakerId?.startsWith("call:"));
  if (!hasRemote) return transcript;
  const asSentences: FirefliesSentence[] = transcript.segments.map((seg, index) => ({
    index,
    speaker_name: seg.speaker,
    text: seg.text,
    start_time: seg.start / 1000,
    end_time: seg.end / 1000,
    ...(seg.channel === undefined ? {} : { channel: seg.channel }),
    ...(seg.speakerId === undefined ? {} : { speaker_id: seg.speakerId }),
    ...(seg.timing === undefined ? {} : { timing: seg.timing }),
  }));
  const aligned = attachChannelDiarization(asSentences, cleaned);
  return {
    ...transcript,
    diarized: true,
    segments: transcript.segments.map((seg, index) => {
      if (seg.channel !== 1 || seg.speakerId?.startsWith("call:")) return seg;
      const next = aligned[index];
      if (!next?.speaker_id) return seg;
      return {
        ...seg,
        speaker: next.speaker_name,
        speakerId: next.speaker_id,
      };
    }),
  };
}

// Reuse the job's actual acoustic intervals on detail/reopen. Keep only the last recording's
// anonymous intervals in memory; no samples, features, names or cross-recording speaker profile.
let recent: { owner: string; id: string; bridge: ReturnType<typeof getDesktopCaptureExtras>;
  result: Promise<DiarizationTurn[] | null> } | null = null;
subscribeAccountGeneration(() => { recent = null; });

export function localSpeakerTurns(id: string, owner?: string | null): Promise<DiarizationTurn[] | null> {
  if (!owner) return diarizeChannelOnThisMac(id, false);
  const bridge = getDesktopCaptureExtras();
  if (recent?.id === id && recent.owner === owner && recent.bridge === bridge) return recent.result;
  const result = diarizeChannelOnThisMac(id, false);
  recent = { owner, id, bridge, result };
  void result.then((turns) => { if (!turns && recent?.result === result) recent = null; });
  return result;
}

let nativeDiarizerAbsent = false;

/** Asks this Mac's native Pyannote Community-1 CoreML diarizer for channel-1 turns of `id`, or null when unavailable. */
export async function diarizeChannelOnThisMac(id: string, allowDownload = false): Promise<DiarizationTurn[] | null> {
  const injected = getDesktopCaptureExtras()?.channelDiarizer;
  let raw: unknown;
  try {
    if (injected) {
      raw = await injected.diarizeChannel(id, 1, allowDownload);
    } else if (!nativeDiarizerAbsent && captureEngineKind() === "tauri") {
      const { invoke } = await import("@tauri-apps/api/core");
      try {
        raw = await invoke<unknown>("recorder_diarize_channel", { id, channel: 1, allowDownload });
      } catch (error) {
        if (commandAbsent("recorder_diarize_channel", error)) {
          nativeDiarizerAbsent = true;
          return null;
        }
        throw error;
      }
    } else {
      return null;
    }
    const turns = parseDiarizationTurns(raw);
    logPipeline("channel_diarizer", id, turns ? "diarized" : "none");
    return turns;
  } catch (error) {
    logPipelineError("channel_diarizer", error, id);
    return null;
  }
}

/**
 * Finalises a prepared stereo `private-cloud` transcript:
 * - When PTX already diarized channel 1 (`speaker_labels === "diarized"`), normalises speaker labels and merges
 *   backchannel ghost voices via `nameChannelSpeakers`.
 * - When PTX returned channel-only labels (`speaker_labels === "channels"`), runs this Mac's local Pyannote
 *   channel-1 diarizer when available.
 * Never throws; returns `prepared` unchanged when no local diarizer is available.
 */
export async function finalizeStereoPrivateTranscript(
  id: string,
  prepared: VoiceNoteTranscriptSave,
): Promise<VoiceNoteTranscriptSave> {
  if (!prepared.sentences.some((s) => s.channel === 1)) return prepared;
  if (prepared.metadata.speaker_labels === "diarized") {
    const sentences = nameChannelSpeakers(prepared.sentences);
    return {
      ...prepared,
      sentences,
      speakers: [...new Set(sentences.map((s) => s.speaker_name).filter((name): name is string => name !== null))],
    };
  }
  return diarizePreparedTranscriptOnThisMac(id, prepared);
}

/**
 * Enriches a prepared stereo `private-cloud` transcript on this Mac when PTX did not diarize channel 1 itself.
 * Never throws; returns `prepared` unchanged when the local diarizer is unavailable or returns no turns.
 */
export async function diarizePreparedTranscriptOnThisMac(
  id: string,
  prepared: VoiceNoteTranscriptSave,
): Promise<VoiceNoteTranscriptSave> {
  if (prepared.metadata.speaker_labels !== "channels" || !prepared.sentences.some((s) => s.channel === 1)) {
    return prepared;
  }
  const turns = await diarizeChannelOnThisMac(id, true);
  if (!turns) return prepared;
  const sentences = attachChannelDiarization(prepared.sentences, turns);
  if (!sentences.some((s) => s.channel === 1 && s.speaker_id)) return prepared;
  return {
    ...prepared,
    sentences,
    speakers: [...new Set(sentences.map((s) => s.speaker_name).filter((name): name is string => name !== null))],
    metadata: {
      ...prepared.metadata,
      speaker_labels: "diarized",
    },
  };
}
