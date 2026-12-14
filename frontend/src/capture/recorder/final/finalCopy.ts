import { deviceName, type AppPlatform } from "@/lib/platform";
import { captureDeviceName } from "@/lib/voiceNotes/captureEngine";
import type { TranscriptionAvailability } from "@/lib/voiceNotes/voiceNoteTranscription";

const MODE_NAMES = {
  skip: "Audio only",
  local: "Local",
  private: "Private",
  powerful: "Powerful",
} as const;

export const PRIVATE_CONSENT_TITLE = "Use Private transcription?";
export const PRIVATE_CONSENT_ACTION = "Use Private transcription";
export const POWERFUL_CONSENT_TITLE = "Use Powerful transcription?";
export const POWERFUL_CONSENT_ACTION = "Use Powerful transcription";
/**
 * The Powerful provider's name. The ONE place it is written: it appears only in the consent small print, About and
 * the privacy-contrast clause below (where a Private failure offers Powerful); change a provider here.
 */
export const POWERFUL_PROVIDER_NAME = "AssemblyAI";
/**
 * Where a Private (or file) problem mentions Powerful as a way forward, it says plainly what that costs (TC-1441):
 * never a bare "use Powerful" nudge. The user still has to switch engines and confirm Powerful's consent.
 */
export const POWERFUL_SWITCH_CONTRAST = `explicitly switch to Powerful (not private: it sends your audio to ${POWERFUL_PROVIDER_NAME}, which processes it outside TinyCloud's private enclave)`;
/** The one "not private" line every Powerful explanation uses: recorder mode scale, upload route text, Settings. */
export const POWERFUL_NOT_PRIVATE_LINE = "Not private: Powerful sends your audio through TinyCloud One's server to an outside transcription service. TinyCloud One deletes the service's copy once the transcript is saved.";
function powerfulConsentBody(audio: string): string {
  return `Powerful sends ${audio} through TinyCloud One's server to an outside transcription service, for the most accurate transcript with speaker labels. It isn't private. TinyCloud One deletes the service's copy as soon as the transcript is saved.`;
}
export const POWERFUL_CONSENT_BODY = powerfulConsentBody("this note's audio");
export const POWERFUL_CONSENT_UPLOAD_BODY = powerfulConsentBody("this audio");
/** Small print under the Powerful consent body. */
export const POWERFUL_CONSENT_SMALL_PRINT = `Provided by ${POWERFUL_PROVIDER_NAME}.`;
export function privateConsentDevice(platform: AppPlatform): string {
  return deviceName(platform).slice("this ".length);
}

export function privateConsentBody(device: string): string {
  return `Private transcription sends this note's audio from this ${device} to TinyCloud Private Transcription, a sealed hardware enclave. It's deleted there once the transcript is ready. TinyCloud One never sees it.`;
}

/** One name per transcription mode, keyed by the provider's transcriber id; every surface that names a mode reads this. */
export const TRANSCRIBER_NAME = {
  off: MODE_NAMES.skip,
  "on-device": MODE_NAMES.local,
  "private-cloud": MODE_NAMES.private,
  assemblyai: MODE_NAMES.powerful,
} as const;

/** The first stop of a route diagram: the device the audio starts on. */
export function routeSourceName(platform: AppPlatform): string {
  return deviceName(platform).replace(/^t/, "T");
}

/** Why Private cannot be chosen right now, and whether checking again can change it. */
export function privateNotOffered(availability: TranscriptionAvailability | undefined, errorCode?: string): { reason: string; canRecheck: boolean } {
  if (availability === "checking") return { reason: "Checking…", canRecheck: false };
  if (availability === "failed" && errorCode === "native_status_failed")
    return { reason: `Couldn't check ${deviceName()}'s file upload`, canRecheck: true };
  if (availability === "failed") return { reason: "Couldn't check right now", canRecheck: true };
  return { reason: "Not available right now", canRecheck: false };
}

export const CHECK_AGAIN = "Check again";

export const FINAL_COPY = {
  listening: "Listening",
  resting: "Resting · tap to continue",
  interrupted: "Interrupted",
  tapToResume: "Tap to resume",
  tapToTryAgain: "Tap to try again",
  microphoneOff: "Microphone off",
  idle: "Ready",
  starting: "Starting…",
  saving: "Finishing…",
  discarding: "Discarding…",
  noSoundFrom: (input: string) => `No sound from ${input}`,
  noSoundFromMicrophone: "No sound from the microphone",
  resumesWhenCallEnds: "Resumes when the call ends",
  stalledReconnecting: "The microphone stopped sending sound. Reconnecting…",
  callOrSiriPause: "Paused by a call or Siri. Resumes when it ends.",
  resumeBlockedReason:
    "The microphone could not resume because the audio session is blocked.",
  micUnavailable:
    "The microphone is unavailable. Choose another input or reconnect it.",
  stalledNeedsUser: "The microphone stopped sending sound.",
  writerStalled: (action: string) => `The recording stopped responding. Try again, or use ${action} to save what was captured.`,
  sourceStillRunning: (action: string) => `The microphone may still be running. Try again, or use ${action} to save what was captured.`,
  sourceUnusable: (action: string) => `The microphone could not be stopped. Try again, or use ${action} to save what was captured.`,
  snapshotUnavailable: (action: string) => `The recording isn't saved yet. Try again, or use ${action} to finish saving it.`,
  snapshotEmpty: (action: string) => `Nothing was recorded. Try again to check, or use ${action} to close without saving.`,
  statusUnknown: "Could not read the microphone state.",
  inputChanged: "The microphone input changed. Waiting for capture to recover.",
  audioServicesReset:
    "Audio services restarted. Waiting for capture to recover.",
  microphoneReadFailed:
    "The microphone could not be read. Waiting for capture to recover.",
  appSuspended: "Recording was interrupted while the app was inactive.",
  permissionRevoked:
    "Microphone permission was revoked. Open Settings to allow access.",
  denied: "Microphone access is off. Open Settings to allow access.",
  unexpectedMicState:
    "The microphone state is unexpected. Check the recording.",
  savingAtLimit: "Saving at the limit…",
  savingAfterDiskFull: "Saving the audio captured before storage ran out…",
  writeFailed: "The recording could not be saved.",
  unsafeSessionsFolder:
    "Recording is blocked by an unsafe entry in the vault sessions folder. Remove unexpected links or files there, then try again.",
  sessionExists:
    "This recording session already exists. Discard this attempt and start a new recording.",
  stopAndSaveRecorded: "Stop and save what's recorded.",
  stopAt: (text: string) => `Stops at ${text}`,
  stopsIn: (text: string) => `Stops in ${text}`,
  recordingStopsAt: (clock: string) => `Recording stops at ${clock}`,
  needsApp: "needs the app",
  inThisBrowser: "in this browser",
  get onThisPhone() { return `on ${captureDeviceName()}`; },
  onThisMac: "on this Mac",
  sealedEnclave: "sealed enclave",
  identifySpeakers: "Identify speakers",
  notSupported: "Not supported",
  speakerTurns: "Labels each speaker's turns",
  whisperUnavailable: "Get a local model for this Mac",
  modelUnavailable: "Get the on-device model",
  modelTryAgain: "Try again",
  speechGet: "Get speech from iOS",
  speechGetting: "Getting speech from iOS…",
  speechFailed: "Couldn't get speech from iOS",
  speechNotInstalled: "Speech from iOS isn't on this iPhone yet",
  speechUnsupported: "On-device transcription isn't available on this iPhone",
  speechLocaleUnsupported: "On-device transcription doesn't support this language yet",
  modes: {
    skipName: MODE_NAMES.skip,
    localName: MODE_NAMES.local,
    privateName: MODE_NAMES.private,
    powerfulName: MODE_NAMES.powerful,
    noTranscript: "no transcript",
    skipCaption: {
      phone: "Just the recording. Audio follows your Upload audio to TinyCloud setting.",
      desktop: "Just the recording. Audio follows your Upload audio to TinyCloud setting.",
      web: "Just the recording. Audio follows your Upload audio to TinyCloud setting.",
    },
    skipExplanation:
      "Saves the recording without a transcript. Audio follows your Upload audio to TinyCloud setting.",
    localPhoneCaption: "Nothing leaves it; a little slower.",
    localDesktopCaption: "On this Mac, after you stop.",
    get localPhoneExplanation() { return `${captureDeviceName().replace(/^t/, "T")} transcribes it after you stop. Nothing leaves it.`; },
    /** The same, naming the iPhone's chosen local model ("Apple Speech", "Parakeet TDT 0.6B v3"). */
    localPhoneNamedExplanation: (label: string) => `${label} transcribes it on ${captureDeviceName()} after you stop. Nothing leaves it.`,
    localDesktopExplanation: (model: string) =>
      `Whisper ${model} transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.`,
    /** The same, for a model whose label names its engine ("Parakeet TDT 0.6B v3"). */
    localDesktopNamedExplanation: (label: string) =>
      `${label} transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.`,
    localWebExplanation:
      "Runs on your phone or Mac in the TinyCloud One app. Not available in the browser.",
    localWebAvailableCaption: "Nothing leaves this browser; runs after you stop.",
    localWebAvailableExplanation: (label: string) =>
      `${label} transcribes in this browser after you stop, and nothing leaves it.`,
    privateCaption: "Fast, accurate, and sealed from TinyCloud One.",
    privateExplanation:
      "Sent to a sealed hardware enclave, transcribed, then deleted. TinyCloud One never sees it.",
    powerfulCaption: "Most accurate, with speaker labels.",
    powerfulExplanation: POWERFUL_NOT_PRIVATE_LINE,
  },
} as const;
