// Browser/WebAudio speaker track clipper for Track 1 voiceprint matching.
//
// Reads a voice note's transcript timestamps and stored audio from `tcw.kv` (or an injected reader), decodes to
// 16 kHz PCM via WebAudio (`webAudioDecoder`), slices up to 15 seconds of non-overlapping speech per eligible
// speaker label from the right channel, encodes 16-bit mono WAV, and zeroes all transient PCM buffers in `finally`.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { audioBaseKey, getAudio } from "@/lib/audio/audioStore";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { scheduledSpace } from "@/lib/spaceQueue";
import {
  bytesToBase64,
  downmixToMono,
  encodeWavPcm16,
  TRANSCRIPTION_SAMPLE_RATE,
  webAudioDecoder,
  type AudioDecoder,
  type DecodedAudio,
} from "@/lib/voiceNotes/voiceNoteAudio";
import { readTranscriptCommit } from "@/lib/voiceNotes/voiceNoteCommits";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { readTranscript } from "@/lib/connectors/meetingExplorer";
import type { VoiceprintAudioTrack } from "./voiceprintMatchClient";

/** Maximum seconds clipped per speaker track (matches PTX pooled-window sweet spot). */
export const MAX_VOICEPRINT_CLIP_SECS = 15;
/** Minimum seconds needed to avoid sending tracks PTX will trivially abstain on. */
export const MIN_VOICEPRINT_CLIP_SECS = 2;
/** Cap on downloaded voice-note audio bytes decoded in-browser (100 MiB). */
const MAX_DOWNLOAD_AUDIO_BYTES = 100 * 1024 * 1024;

interface TimeRange {
  start: number;
  end: number;
  channel: number | undefined;
}

function overlapsOtherSpeaker(seg: TimeRange, others: readonly TimeRange[]): boolean {
  for (const other of others) {
    if (seg.channel !== undefined && other.channel !== undefined && seg.channel !== other.channel) continue;
    if (seg.start < other.end && other.start < seg.end) return true;
  }
  return false;
}

/**
 * Pure speaker-track clipper: slices up to `maxClipSecs` per eligible speaker label from decoded 16 kHz audio.
 * Prefers non-overlapping segments on the speaker's channel; zeroes temporary PCM/WAV buffers in `finally`.
 */
export function clipSpeakerTracks(
  decoded: DecodedAudio,
  sentences: readonly FirefliesSentence[],
  eligibleLabels: readonly string[],
  options: { maxClipSecs?: number; minClipSecs?: number } = {},
): { tracks: VoiceprintAudioTrack[]; allParticipantsOptedIn?: boolean } {
  const sampleRate = decoded.sampleRate;
  if (sampleRate !== TRANSCRIPTION_SAMPLE_RATE || decoded.channels.length === 0) {
    return { tracks: [] };
  }
  const maxSamples = Math.round((options.maxClipSecs ?? MAX_VOICEPRINT_CLIP_SECS) * sampleRate);
  const minSamples = Math.round((options.minClipSecs ?? MIN_VOICEPRINT_CLIP_SECS) * sampleRate);
  const monoFallback = decoded.channels.length === 1 ? decoded.channels[0]! : downmixToMono(decoded.channels);

  const byLabel = new Map<string, TimeRange[]>();
  for (const s of sentences) {
    const label = s.speaker_name?.trim();
    if (!label) continue;
    if (typeof s.start_time !== "number" || typeof s.end_time !== "number" || s.end_time <= s.start_time) continue;
    const list = byLabel.get(label) ?? [];
    list.push({ start: s.start_time, end: s.end_time, channel: typeof s.channel === "number" ? s.channel : undefined });
    byLabel.set(label, list);
  }

  const tracks: VoiceprintAudioTrack[] = [];
  for (const label of eligibleLabels) {
    const own = byLabel.get(label);
    if (!own || own.length === 0) continue;

    const others: TimeRange[] = [];
    for (const [otherLabel, segs] of byLabel.entries()) {
      if (otherLabel !== label) others.push(...segs);
    }

    // Prefer clean non-overlapping turns; fall back to all turns on this label's channel if everything overlaps.
    const clean = own.filter((seg) => !overlapsOtherSpeaker(seg, others));
    const chosen = clean.length > 0 ? clean : own;
    const isIsolated = clean.length > 0;

    // Sort longest turns first so we capture the cleanest contiguous speech within the 15s budget.
    const ordered = [...chosen].sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const slices: Float32Array[] = [];
    let totalSamples = 0;

    for (const seg of ordered) {
      if (totalSamples >= maxSamples) break;
      const chIdx = seg.channel !== undefined && seg.channel >= 0 && seg.channel < decoded.channels.length
        ? seg.channel
        : null;
      const pcm = chIdx !== null ? decoded.channels[chIdx]! : monoFallback;
      const startSample = Math.max(0, Math.floor(seg.start * sampleRate));
      const endSample = Math.min(pcm.length, Math.ceil(seg.end * sampleRate));
      if (endSample <= startSample) continue;
      const take = Math.min(endSample - startSample, maxSamples - totalSamples);
      if (take <= 0) continue;
      slices.push(pcm.subarray(startSample, startSample + take));
      totalSamples += take;
    }

    if (totalSamples < minSamples) continue;

    const combined = new Float32Array(totalSamples);
    let wav: Uint8Array | null = null;
    try {
      let offset = 0;
      for (const slice of slices) {
        combined.set(slice, offset);
        offset += slice.length;
      }
      wav = encodeWavPcm16(combined, TRANSCRIPTION_SAMPLE_RATE);
      tracks.push({
        track_id: label,
        track_mode: isIsolated ? "isolated_opted_in" : "mixed",
        encoding: "wav",
        sample_rate: 16000,
        audio_b64: bytesToBase64(wav),
      });
    } finally {
      combined.fill(0);
      wav?.fill(0);
    }
  }

  return { tracks };
}

export function createSpaceVoiceprintTrackLoader(
  tcw: TinyCloudWeb,
  options: { decode?: AudioDecoder } = {},
) {
  const decode = options.decode ?? webAudioDecoder;

  return async (
    sourceId: string,
    eligibleLabels: readonly string[],
    signal: AbortSignal,
  ): Promise<{ tracks: readonly VoiceprintAudioTrack[]; allParticipantsOptedIn?: boolean }> => {
    if (eligibleLabels.length === 0 || signal.aborted) return { tracks: [] };
    const space = scheduledSpace(tcw);
    const commit = await readTranscriptCommit(space, sourceId);
    if (!commit || commit.outcome !== "transcribed" || signal.aborted) return { tracks: [] };

    const transcript = await readTranscript(space, VOICE_NOTE_SOURCE, sourceId, commit.bodyKey);
    if (transcript.status !== "ok" || signal.aborted) return { tracks: [] };

    const blob = await getAudio(space.kv, audioBaseKey(VOICE_NOTE_SOURCE, sourceId), {
      signal,
      maxBytes: MAX_DOWNLOAD_AUDIO_BYTES,
    });
    if (!blob || signal.aborted) return { tracks: [] };

    const rawBytes = await blob.arrayBuffer();
    if (signal.aborted) return { tracks: [] };

    const decoded = await decode(rawBytes, TRANSCRIPTION_SAMPLE_RATE);
    try {
      return clipSpeakerTracks(decoded, transcript.sentences, eligibleLabels);
    } finally {
      for (const ch of decoded.channels) ch.fill(0);
    }
  };
}
