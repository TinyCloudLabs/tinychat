import { createContext } from "react";
import type { AudioInputsSource } from "../useAudioInputs";
import type { LiveTranscriptSnapshot } from "./useLiveTranscript";

/** Harness and unit-test overrides for NoteView; production never sets this context. */
export interface NoteViewSeed {
  inputs?: AudioInputsSource | null;
  defaultTab?: "notes" | "transcript";
  defaultAudioMenuOpen?: boolean;
  liveTranscript?: LiveTranscriptSnapshot | null;
}

export const NoteViewSeedContext = createContext<NoteViewSeed>({});
