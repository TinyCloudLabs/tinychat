// Browser/WebAudio speaker track clipper for Track 1 voiceprint matching.
//
// Match against the signed-in account's recording, including when audio upload is off.
// The matcher owns the resulting 16 kHz clips and must clear or transfer them.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { audioBaseKey, getAudio } from "@/lib/audio/audioStore";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { scheduledSpace } from "@/lib/spaceQueue";
import { captureEngineAvailable } from "@/lib/voiceNotes/captureEngine";
import { nativeRecordingSource, VoiceNotes } from "@/lib/voiceNotes/nativeVoiceNotes";
import { withSourceLease } from "@/lib/voiceNotes/sourcePins";
import {
  TRANSCRIPTION_SAMPLE_RATE,
  webAudioDecoder,
  type AudioDecoder,
  type DecodedAudio,
} from "@/lib/voiceNotes/voiceNoteAudio";
import { readTranscriptCommit } from "@/lib/voiceNotes/voiceNoteCommits";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { readTranscript } from "@/lib/connectors/meetingExplorer";
import type { VoiceprintAudioTrack } from "./voiceprintMatchClient";

/** Up to three ten-second windows per speaker. */
export const MAX_VOICEPRINT_CLIP_SECS = 30;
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
 * Exclude overlapping turns: they cannot establish which peer spoke.
 */
export function clipSpeakerTracks(
  decoded: DecodedAudio,
  sentences: readonly FirefliesSentence[],
  eligibleLabels: readonly string[],
  options: { maxClipSecs?: number; minClipSecs?: number } = {},
): { tracks: VoiceprintAudioTrack[] } {
  const sampleRate = decoded.sampleRate;
  if (sampleRate !== TRANSCRIPTION_SAMPLE_RATE || decoded.channels.length === 0) {
    return { tracks: [] };
  }
  const maxSamples = Math.round((options.maxClipSecs ?? MAX_VOICEPRINT_CLIP_SECS) * sampleRate);
  const minSamples = Math.round((options.minClipSecs ?? MIN_VOICEPRINT_CLIP_SECS) * sampleRate);
  const sharedLength = Math.min(...decoded.channels.map((channel) => channel.length));

  const byLabel = new Map<string, TimeRange[]>();
  for (const s of sentences) {
    const label = s.speaker_name?.trim();
    if (!label) continue;
    if (typeof s.start_time !== "number" || typeof s.end_time !== "number" || s.end_time <= s.start_time) continue;
    const list = byLabel.get(label) ?? [];
    const channel = typeof s.channel === "number" && decoded.channels[s.channel] ? s.channel : undefined;
    list.push({ start: s.start_time, end: s.end_time, channel });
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

    const ordered = own.filter((seg) => !overlapsOtherSpeaker(seg, others))
      .sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const slices: { channel?: Float32Array; start: number; count: number }[] = [];
    let totalSamples = 0;

    for (const seg of ordered) {
      if (totalSamples >= maxSamples) break;
      const channel = seg.channel === undefined ? undefined : decoded.channels[seg.channel];
      const start = Math.max(0, Math.floor(seg.start * sampleRate));
      const end = Math.min(channel?.length ?? sharedLength, Math.ceil(seg.end * sampleRate));
      const count = Math.min(end - start, maxSamples - totalSamples);
      if (!(count > 0)) continue;
      slices.push({ channel, start, count });
      totalSamples += count;
    }

    if (totalSamples < minSamples) continue;

    const combined = new Float32Array(totalSamples);
    let offset = 0;
    for (const { channel, start, count } of slices) {
      if (channel) {
        combined.set(channel.subarray(start, start + count), offset);
      } else {
        // Downmix only the selected spans, not the entire call.
        for (const source of decoded.channels) {
          for (let i = 0; i < count; i++) combined[offset + i] += source[start + i] / decoded.channels.length;
        }
      }
      offset += count;
    }
    tracks.push({ track_id: label, pcm: combined });
  }
  return { tracks };
}

async function recordingBytes(tcw: TinyCloudWeb, id: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
  const owner = tcw.did;
  if (owner && captureEngineAvailable()) {
    const local = await withSourceLease(owner, id, async () => {
      const { recordings } = await VoiceNotes.listPending();
      const note = recordings.find((item) => item.id === id && item.owner === owner);
      if (!note || note.ledger?.audio.verifiedInSpace || note.sizeBytes <= 0 ||
          note.sizeBytes > MAX_DOWNLOAD_AUDIO_BYTES || (note.ledger?.spaceId && note.ledger.spaceId !== tcw.spaceId)) return null;
      signal.throwIfAborted();
      const source = nativeRecordingSource(note);
      const bytes = new Uint8Array(source.size);
      try {
        const chunk = 1024 * 1024;
        for (let offset = 0; offset < source.size; offset += chunk) {
          signal.throwIfAborted();
          const part = await source.readPart(offset, Math.min(chunk, source.size - offset));
          bytes.set(part, offset);
          part.fill(0);
        }
        return bytes.buffer;
      } catch (error) {
        bytes.fill(0);
        throw error;
      }
    });
    if (local) return local;
  }
  signal.throwIfAborted();
  const blob = await getAudio(scheduledSpace(tcw).kv, audioBaseKey(VOICE_NOTE_SOURCE, id), {
    signal, maxBytes: MAX_DOWNLOAD_AUDIO_BYTES,
  });
  return blob && !signal.aborted ? blob.arrayBuffer() : null;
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
  ): Promise<{ tracks: readonly VoiceprintAudioTrack[] }> => {
    if (eligibleLabels.length === 0 || signal.aborted) return { tracks: [] };
    const space = scheduledSpace(tcw);
    const commit = await readTranscriptCommit(space, sourceId);
    if (!commit || commit.outcome !== "transcribed" || signal.aborted) return { tracks: [] };

    const transcript = await readTranscript(space, VOICE_NOTE_SOURCE, sourceId, commit.bodyKey);
    if (transcript.status !== "ok" || signal.aborted) return { tracks: [] };

    const rawBytes = await recordingBytes(tcw, sourceId, signal);
    if (!rawBytes) return { tracks: [] };
    let decoded: DecodedAudio | undefined;
    try {
      if (signal.aborted) return { tracks: [] };
      decoded = await decode(rawBytes, TRANSCRIPTION_SAMPLE_RATE);
      if (signal.aborted) return { tracks: [] };
      return clipSpeakerTracks(decoded, transcript.sentences, eligibleLabels);
    } finally {
      if (rawBytes.byteLength) new Uint8Array(rawBytes).fill(0);
      if (decoded) for (const ch of decoded.channels) ch.fill(0);
    }
  };
}
