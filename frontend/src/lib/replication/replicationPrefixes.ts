// The ONE place that decides which KV folders a local replica may mirror.
//
// Rules (TC-1189 / exo-replication plan §1, §4):
//  - text only: transcript bodies and the audio-free immutable transcript revisions;
//  - never audio (`…/<source>/audio/…`), never `note.md` (it lives INSIDE the audio folder,
//    voiceNoteStore.ts voiceNoteMarkdownKvKey), never `vault/` or secrets;
//  - never mutable control state (sync-attempt, Drive cursor/progress, pending-reconcile snapshot,
//    transcript-history): a stale local copy of those could drive a wrong write;
//  - thread SQL is NOT listed: thread data lives in SQL (threadStore.ts). The KV records under
//    `threads/shares/` (snapshot bodies) and `threads/share-index/` (owner share records) are
//    owner-side state and are not listed here either.
//
// Every prefix is built by the same key builders the app writes with, so a key-layout change
// cannot silently drift from what is mirrored. Prefixes are full in-space paths
// (`xyz.tinycloud.tinychat/connectors/<source>/transcript/`), the same string `tcw.kv.get(key)`
// receives, each its own folder ending in `/`.
import { transcriptKvKey } from "@tinyboilerplate/core";
import { SUPPORTED_MEETING_SOURCES } from "../meetingChat/corpus";
import { transcriptRevKvPrefix } from "../voiceNotes/voiceNoteRows";
import { VOICE_NOTE_SOURCE } from "../voiceNotes/voiceNoteStore";

/** Folder of transcript bodies for one source: `<app>/connectors/<source>/transcript/`. */
export function transcriptBodyPrefix(source: string): string {
  return transcriptKvKey(source, "");
}

function validateAudioFreePrefixes(prefixes: string[]): string[] {
  for (const prefix of prefixes) {
    if (!prefix.endsWith("/") || prefix.includes("/audio/") || prefix.includes("vault/")) {
      throw new Error("Replication prefix is not an audio-free text folder");
    }
  }
  return prefixes;
}

export function replicationPrefixes(): string[] {
  return validateAudioFreePrefixes([
    ...SUPPORTED_MEETING_SOURCES.map(transcriptBodyPrefix),
    transcriptRevKvPrefix(VOICE_NOTE_SOURCE),
  ]);
}

/**
 * Subset of `replicationPrefixes()` for the given active meeting/recording sources.
 * Keeps canonical prefix ordering and includes immutable voice-note revisions whenever
 * `exo-voice-note` is active. Unknown sources are ignored.
 */
export function replicationPrefixesForSources(sources: Iterable<string>): string[] {
  const active = new Set(sources);
  const prefixes = SUPPORTED_MEETING_SOURCES
    .filter((source) => active.has(source))
    .map(transcriptBodyPrefix);
  if (active.has(VOICE_NOTE_SOURCE)) {
    prefixes.push(transcriptRevKvPrefix(VOICE_NOTE_SOURCE));
  }
  return validateAudioFreePrefixes(prefixes);
}
