import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { AudioDecoder } from "@/lib/voiceNotes/voiceNoteAudio";
import type { VoiceprintMatcher } from "./voiceprintCascade";
import { discoverVoiceprintPeers, voiceprintEnrollment } from "./voiceprintDelegationStore";
import { createOpenKeyVoiceprintMatcher, type VoiceprintMatchClientOptions } from "./voiceprintMatchClient";
import { createSpaceVoiceprintTrackLoader } from "./voiceprintTrackLoader";
import { getVoiceprintToken, voiceprintFetch } from "./voiceprintAuth";

// Session-only: a model mismatch is not a permanent revocation of the peer's grant.
const mismatches = new WeakMap<TinyCloudWeb, Set<string>>();

export function voiceprintModelMismatch(tcw: TinyCloudWeb, delegateId: string): boolean {
  return mismatches.get(tcw)?.has(delegateId) ?? false;
}

export interface LiveVoiceprintMatcherOptions {
  tcw: TinyCloudWeb;
  openkeyApiUrl: string;
  getAuthToken?: VoiceprintMatchClientOptions["getAuthToken"];
  embed?: VoiceprintMatchClientOptions["embed"];
  fetchImpl?: typeof fetch;
  decode?: AudioDecoder;
  now?: () => number;
}

export function createLiveVoiceprintMatcher(options: LiveVoiceprintMatcherOptions): VoiceprintMatcher {
  const { tcw, openkeyApiUrl } = options;
  const fetchImpl = options.fetchImpl ?? ((url, init) => voiceprintFetch(tcw, String(url), init!)) as typeof fetch;
  return createOpenKeyVoiceprintMatcher({
    openkeyApiUrl,
    getAuthToken: options.getAuthToken ?? (() => getVoiceprintToken(tcw, openkeyApiUrl)),
    loadDelegations: async (signal, token) => {
      const { peers } = await discoverVoiceprintPeers({
        tcw, openkeyApiUrl, signal, nowMs: options.now?.(),
        fetchImpl, getAuthToken: async () => token,
      });
      return peers;
    },
    loadTracks: createSpaceVoiceprintTrackLoader(tcw, { decode: options.decode }),
    embed: options.embed ?? (async (pcm, signal) => (await import("./titanetEmbed")).embedSpeaker(pcm, signal)),
    fetchImpl,
    onModelMismatch: (delegateId) => {
      const ids = mismatches.get(tcw) ?? new Set<string>();
      ids.add(delegateId);
      mismatches.set(tcw, ids);
    },
    beginEnrollmentCheck: voiceprintEnrollment(tcw).begin,
  });
}
