// What the upload runner needs to start, resume or finish an upload (TC-761):
// one place, used by the Upload sheet, the launch resumer and the In progress
// row's Continue. The upload's storage calls take turns with the Library's
// reads on this space (lib/spaceQueue.ts); the vault (secrets) is not storage
// and is not queued.
import { useMemo } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { AssemblyAiError, createHostedAssemblyAiClient } from "@/lib/assemblyai";
import type { UploadDeps } from "@/lib/audioUpload";
import { createLocalTranscriptSaver } from "@/lib/localTranscriber";
import { buildPtxUploadOrigin, createPrivateCloudApi, createPrivateCloudJob, type PrivateCloudApi } from "@/lib/privateCloud";
import { scheduledSpace } from "@/lib/spaceQueue";

type HostedAssemblyAiClient = ReturnType<typeof createHostedAssemblyAiClient>;

export interface UploadDepsInput {
  tcw: TinyCloudWeb;
  backendUrl: string;
  sessionStore: SessionStore;
  /** The private cloud relay's origin in this build, or null. */
  origin: string | null;
  api: PrivateCloudApi;
  hosted: HostedAssemblyAiClient;
}

export function buildUploadDeps({ tcw, backendUrl, sessionStore, origin, api, hosted }: UploadDepsInput): UploadDeps {
  const space = scheduledSpace(tcw);
  return {
    tcw: space,
    // Not gated on capabilities: a job started earlier must still resume; the relay itself refuses new ones.
    privateCloud:
      origin !== null ? { api, origin, create: (request) => createPrivateCloudJob(backendUrl, { sessionStore }, request) } : null,
    assemblyAiClient: async (mode) => {
      if (mode === "hosted") return hosted;
      throw new AssemblyAiError("rejected", "This older upload used a separate transcription key. Choose the file again to use Powerful through TinyCloud One's server.");
    },
    save: createLocalTranscriptSaver(space),
  };
}

/**
 * The upload runner sends audio to AssemblyAI only for an upload whose engine is Powerful, and AudioUploadPanel starts
 * one only through `usePowerfulUploadConsent` (the explicit "Use AssemblyAI? (Not private)" confirmation, or the
 * account's stored agreement to it); a resumed upload was confirmed when it started. So every audio-sending call this
 * client makes follows that confirmation and carries the opt-in header (TC-1441). Capability and state reads never do.
 */
export const uploadNonPrivateOptIn = (): boolean => true;

export interface UploadClients {
  deps: UploadDeps;
  origin: string | null;
  api: PrivateCloudApi;
  hosted: HostedAssemblyAiClient;
}

export function useUploadDeps(tcw: TinyCloudWeb, backendUrl: string, sessionStore: SessionStore): UploadClients {
  const origin = useMemo(() => buildPtxUploadOrigin(), []);
  const api = useMemo(() => createPrivateCloudApi(backendUrl, { sessionStore }), [backendUrl, sessionStore]);
  const hosted = useMemo(() => createHostedAssemblyAiClient({ backendUrl, sessionStore, nonPrivateOptIn: uploadNonPrivateOptIn }), [backendUrl, sessionStore]);
  const deps = useMemo(
    () => buildUploadDeps({ tcw, backendUrl, sessionStore, origin, api, hosted }),
    [tcw, backendUrl, sessionStore, origin, api, hosted],
  );
  return { deps, origin, api, hosted };
}
