import { localDataEpoch } from "../localDataEpoch";
import { installOnDeviceStt } from "../onDeviceStt";
import { createWebLocalStt, type WebLocalSttOptions } from "./webLocalStt";
import { isWebTsttSupported } from "./webTsttSupport";
import { readableError } from "@/lib/readableError";
// The browser VoiceNotes engine: the webStore (IndexedDB) and webCapture (getUserMedia +
// MediaRecorder + level meter) composed into a VoiceNotesPlugin the existing recorder
// controller, saves pipeline and quarantine UI can use unchanged. W1a installs it into
// the VoiceNotes seam; nothing in the app imports this file otherwise.

import type { PluginListenerHandle } from "@capacitor/core";
import { VOICE_NOTE_SAFETY_CAP_MS } from "../nativeVoiceNotes";
import type {
  AudioInput, CaptureOptions, CaptureStatus, MicState, MicStateReason, MissingAudioSpan, VoiceNoteRecording,
  VoiceNotesPlugin,
} from "../nativeVoiceNotes";
import {
  browserCaptureEnv, createWebCapture, TIMESLICE_MS, type CaptureEnv, type InputLoss, type WebCapture,
} from "./webCapture";
import {
  durableBytesOf, failure, RECORDING_LOCK, recordingFromSession, sessionLock, type RecoveryResult, type SessionRecord, type WebStore,
} from "./webStore";

export type { RecoveryResult };

export const WEB_CAPABILITIES = {
  nativeShortcuts: false,
  presentRecorder: false,
  openSettings: false,
  micDeniedPresentation: false,
  background: false,
  localTranscription: false,
  desktopWhisper: false,
  offlineRecorder: false,
  nativeFileUpload: false,
} as const;
export type WebCapabilities = { -readonly [K in keyof typeof WEB_CAPABILITIES]: boolean };

export function webCapabilities(localTranscription: boolean): WebCapabilities {
  return { ...WEB_CAPABILITIES, localTranscription };
}

/** The three-hour default note limit, the eight-hour safety cap and the shortest limit the recorder accepts (same bounds as the native shells). */
export const WEB_MAX_DURATION_MS = 3 * 60 * 60 * 1000;
export const WEB_SAFETY_CAP_MS = VOICE_NOTE_SAFETY_CAP_MS;
export const WEB_MIN_DURATION_LIMIT_MS = 1000;

const clampLimitMs = (requested: number | undefined): number =>
  Math.min(WEB_SAFETY_CAP_MS, Math.max(WEB_MIN_DURATION_LIMIT_MS, requested ?? WEB_MAX_DURATION_MS));

/** Methods with no meaning in a browser reject with this code. */
export const UNSUPPORTED_METHODS = ["dismissShortcutRecovery", "consumeShortcutRecord", "openSettings"] as const;

type EventName = "micState" | "captureAlert" | "level" | "autoStopped" | "presentRecorder" | "recovered"
  | "recoveryFailed" | "writeFailure" | "committed" | "inputs";
type Listener = (value: unknown) => void;
type StopReason = "user" | "max_duration" | "disk_full" | "write_failed" | "permission_revoked";
type Availability = NonNullable<CaptureStatus["availability"]>;

interface Live {
  id: string;
  record: SessionRecord;
  capture: WebCapture;
  availability: Availability;
  reason: MicStateReason;
  detail?: string;
  /** Chunk writes run strictly in order; a chunk counts only after its write resolves. */
  queue: Promise<void>;
  writeFailed: Error | null;
  lastDurableAt: number;
  /** Device picked with selectInput while the capture was held; undefined: keep the one in use. */
  pendingDevice: string | null | undefined;
  releaseLocks: (() => void)[];
  finishing: boolean;
  /** Set once finish() has emitted its closing events; a later fault is then reported at once. */
  closed: boolean;
}

export interface WebVoiceNotesOptions {
  store: WebStore;
  captureEnv?: () => CaptureEnv;
  now?: () => number;
  newId?: () => string;
  localTranscription?: boolean;
  localStt?: Omit<WebLocalSttOptions, "store">;
}

export interface WebVoiceNotes {
  plugin: VoiceNotesPlugin;
  capabilities: WebCapabilities;
  /** Commits sessions whose tab died mid-recording and emits recovered / recoveryFailed. */
  recoverInterrupted(): Promise<RecoveryResult>;
  /** Boot: recoverInterrupted, then announces recordings already in quarantine from earlier runs (as the Android shell does). */
  recoverAtBoot(): Promise<RecoveryResult>;
  /** Stops capturing and drops listeners; for tests and teardown. Recordings stay on disk. */
  dispose(): void;
}

const clone = <T>(value: T): T => structuredClone(value);

function mapGetUserMediaError(error: unknown): Error {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") {
      return Object.assign(failure("permission_denied", "Microphone access was denied."), { cause: error });
    }
    if (error.name === "NotFoundError" || error.name === "OverconstrainedError") {
      return Object.assign(failure("mic_unavailable", "That microphone is not available."), { cause: error });
    }
    if (error.name === "NotReadableError" || error.name === "AbortError") {
      return Object.assign(failure("mic_unavailable", "The microphone is busy or could not be opened."), { cause: error });
    }
  }
  return error instanceof Error ? error : new Error(readableError(error));
}

function resumeFailureReason(error: unknown): { reason: "resume_not_allowed" | "resume_blocked" | "mic_unavailable"; detail: string } {
  const name = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "Error";
  if (name === "NotAllowedError" || name === "SecurityError") return { reason: "resume_not_allowed", detail: name };
  if (name === "NotReadableError" || name === "AbortError") return { reason: "resume_blocked", detail: name };
  return { reason: "mic_unavailable", detail: name };
}

export function createWebVoiceNotes(options: WebVoiceNotesOptions): WebVoiceNotes {
  const { store } = options;
  const now = options.now ?? (() => Date.now());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const captureEnv = options.captureEnv ?? (() => ({ ...browserCaptureEnv(), now }));
  const hasLocalTranscription = options.localTranscription ?? isWebTsttSupported();
  const localStt = hasLocalTranscription ? createWebLocalStt({ store, ...options.localStt }) : null;
  const restoreOnDeviceStt = localStt ? installOnDeviceStt(localStt.plugin) : null;

  const listeners = new Map<EventName, Set<Listener>>();
  const retained = new Map<EventName, { value: unknown; owner: string | null }[]>();
  // Recordings that failed recovery stay announced until they are retried, discarded or recovered, so a controller
  // that attaches later (after sign-in, or on an account switch) is told again. Never one-shot.
  const recoveryIssues = new Map<string, { id: string; reason: string; error: string }>();
  const objectUrls = new Map<string, string>();
  const accountEpoch = localDataEpoch("exo.capture.accountEpoch");
  let live: Live | null = null;
  let selectedId: string | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let deviceChangeCleanup: (() => void) | null = null;

  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = chain.then(fn);
    chain = result.catch(() => undefined);
    return result;
  };

  const ownerVisible = async (owner: string | null): Promise<boolean> => {
    if (!owner) return true;
    const account = await store.getCaptureDefaults();
    return account.status !== "signed_out" && account.accountDid === owner;
  };
  const assertLiveAccess = async (l: Live): Promise<void> => {
    if (!await ownerVisible(l.record.owner)) throw failure("owner_mismatch");
  };
  const deliverEvent = async (name: EventName, payload: { value: unknown; owner: string | null }, listener: Listener) => {
    try {
      if (payload.owner && !await ownerVisible(payload.owner)) return;
      const value = payload.value as { id?: string; recording?: VoiceNoteRecording | null };
      // A formerly unowned completed note may since have been explicitly assigned to an account.
      if (value.recording && value.id) await store.assertAccess(value.id);
    } catch {
      // An inaccessible or removed recording has no event for this account.
      return;
    }
    if (listeners.get(name)?.has(listener)) listener(clone(payload.value));
  };
  const emit = async (name: EventName, value: unknown, owner = live?.record.owner ?? null) => {
    const set = listeners.get(name);
    const payload = { value: clone(value), owner };
    if (retained.get(name)?.length || !set?.size) {
      if (name === "level" || name === "inputs") return;
      const queue = retained.get(name) ?? [];
      queue.push(payload);
      retained.set(name, queue);
    } else await Promise.all([...set].map((listener) => deliverEvent(name, payload, listener)));
  };

  const openSpanOf = (s: SessionRecord) => s.spans.find((span) => span.endedAt === null) ?? null;
  const closeSpan = (s: SessionRecord) => {
    const span = openSpanOf(s);
    if (!span) return;
    span.endedAt = now();
    if (span.kind === "silenced") span.audioMs = Math.max(0, s.audioMs - span.atAudioMs);
  };
  const openSpan = (s: SessionRecord, kind: MissingAudioSpan["kind"], reason: string) => {
    closeSpan(s);
    s.spans.push({ kind, reason, startedAt: now(), endedAt: null, atAudioMs: s.audioMs, audioMs: 0 });
  };

  const elapsedMs = (l: Live): number => {
    const s = l.record;
    if (s.intent !== "recording" || l.availability !== "available") return s.audioMs;
    return s.audioMs + Math.min(Math.max(0, now() - l.lastDurableAt), 2 * TIMESLICE_MS);
  };
  const pausedMs = (l: Live) => l.record.pausedMs + (l.record.pauseStartedAt === null ? 0 : now() - l.record.pauseStartedAt);

  const mic = (l: Live): { state: MicState; reason: MicStateReason } => {
    const span = openSpanOf(l.record);
    if (l.record.intent === "paused") return { state: "paused", reason: "user" };
    if (l.availability === "interrupted") return { state: "interrupted", reason: l.reason };
    if (l.availability === "blocked") return { state: "needs_user", reason: l.reason };
    if (span?.kind === "silenced") return { state: "silenced", reason: "input_muted" };
    return { state: "recording", reason: null };
  };

  const emitMicState = () => {
    const l = live;
    return emit("micState", { ...(l ? mic(l) : { state: "idle", reason: null }), detail: l?.detail, options: l?.record.options,
      input: l?.capture.activeInput ?? l?.record.input ?? null, at: now(), id: l?.id ?? null,
      audioMs: l?.record.audioMs ?? 0, elapsedMs: l ? elapsedMs(l) : 0, pausedMs: l ? pausedMs(l) : 0,
      openSpan: l ? openSpanOf(l.record) : null });
  };

  const journal = (l: Live, patch: Partial<SessionRecord>) => store.updateSession(l.id, patch);

  const releaseLive = (l: Live) => {
    for (const release of l.releaseLocks.splice(0)) release();
    if (live === l) live = null;
  };

  const onWriteFailure = (l: Live, error: unknown) => {
    if (l.writeFailed) return;
    l.writeFailed = error instanceof Error ? error : new Error(readableError(error));
    console.error("[webVoiceNotes] A recording chunk could not be stored", error);
    // Reported by finish() after committed/autoStopped, which resolve the note's capture issue by design.
    if (l.closed) emit("writeFailure", { id: l.id, error: l.writeFailed.message }, l.record.owner);
    const reason: StopReason = error instanceof DOMException && error.name === "QuotaExceededError" ? "disk_full" : "write_failed";
    scheduleAutoStop(l, reason);
  };

  const scheduleAutoStop = (l: Live, reason: StopReason) => {
    queueMicrotask(() => {
      void run(async () => {
        if (live !== l || l.finishing) return;
        // setMaxDuration may have raised the limit after this stop was scheduled.
        if (reason === "max_duration" && l.record.audioMs < l.record.maxDurationMs) return;
        await finish(l, reason);
      }).catch((error: unknown) => console.error("[webVoiceNotes] Auto-stop failed", error));
    });
  };

  const enqueueChunk = (l: Live, blob: Blob, durationMs: number) => {
    if (l.writeFailed) return;
    l.queue = l.queue.then(async () => {
      if (l.writeFailed) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const audioMs = l.record.audioMs + durationMs;
      const firstAudioAt = l.record.firstAudioAt ?? now();
      const count = () => {
        l.record.audioMs = audioMs;
        l.record.firstAudioAt = firstAudioAt;
        l.record.bytes += bytes.byteLength;
        l.lastDurableAt = now();
      };
      try {
        await store.appendChunk(l.id, bytes, { audioMs, firstAudioAt });
      } catch (error) {
        // A blob store that cannot join the journal's transaction made the bytes durable before the
        // journal failed: they count, and finish() commits them (the blob store's size is the truth).
        if (durableBytesOf(error) !== null) count();
        throw error;
      }
      count();
      if (audioMs >= l.record.maxDurationMs && !l.finishing) scheduleAutoStop(l, "max_duration");
    }).catch((error: unknown) => onWriteFailure(l, error));
  };

  const reportLoss = (l: Live, tailLost: boolean) => {
    l.closed = true;
    if (l.writeFailed) emit("writeFailure", { id: l.id, error: l.writeFailed.message }, l.record.owner);
    if (tailLost) {
      console.error("[webVoiceNotes] The recorder never delivered the last slice before the pause", l.id);
      emit("writeFailure", { id: l.id, error: "pause_flush_timeout" }, l.record.owner);
    }
  };

  /** Ends the live session: stops capture, drains writes, commits what is durable. Never throws for an empty recording. */
  async function finish(l: Live, reason: StopReason): Promise<{ recording: VoiceNoteRecording | null; error: string | null }> {
    l.finishing = true;
    const s = l.record;
    let outcome: { recording: VoiceNoteRecording | null; error: string | null };
    let tailLost = false;
    try {
      ({ tailLost } = await l.capture.stop());
      await l.queue;
      // The blob store, not the in-memory count, says whether anything is durable: a write that
      // reported failure may still have landed, and durable audio is never dropped.
      if ((await store.audio.size(l.id)) === 0) {
        await store.dropEmptySession(l.id);
        outcome = { recording: null, error: "no_audio_captured" };
      } else {
        // Built from the session as journaled inside the commit transaction, so an owner another tab
        // claimed meanwhile is kept; only the durable progress counters come from this tab.
        const recording = await store.commitSession(l.id, (journaled, sizeBytes) =>
          recordingFromSession(journaled, sizeBytes, {
            endedAt: now(), durationMs: journaled.audioMs, recovered: false, endedUnexpectedly: reason === "permission_revoked", exitReason: null,
          }), { audioMs: s.audioMs, bytes: s.bytes, firstAudioAt: s.firstAudioAt });
        outcome = { recording, error: recording ? null : "tombstoned" };
      }
    } catch (error) {
      releaseLive(l);
      emitMicState();
      if (reason !== "user") {
        emit("autoStopped", { id: l.id, reason, maxDurationMs: s.maxDurationMs, at: now(), recording: null,
          error: (error as { code?: string }).code ?? "finalization_failed" }, s.owner);
      }
      reportLoss(l, tailLost);
      throw error;
    }
    releaseLive(l);
    if (outcome.recording) {
      await emit("committed", { id: outcome.recording.id, recording: outcome.recording }, outcome.recording.owner);
      if (localStt && outcome.recording.options?.transcriber === "on-device") {
        void localStt.plugin.enqueue({ id: outcome.recording.id }).catch((err: unknown) => {
          console.error("[webVoiceNotes] Could not enqueue note for local transcription", outcome.recording?.id, err);
        });
      }
    }
    await emitMicState();
    if (reason !== "user") {
      await emit("autoStopped", { id: l.id, reason, maxDurationMs: s.maxDurationMs, at: now(), recording: outcome.recording, error: outcome.error }, s.owner);
    }
    // Last: committed and autoStopped resolve the note's capture issue, and a lost slice must outlive them.
    reportLoss(l, tailLost);
    return outcome;
  }

  const requireLive = async (): Promise<Live> => {
    const l = live;
    if (!l) throw failure("not_recording");
    await assertLiveAccess(l);
    return l;
  };

  const snapshotInputs = async (): Promise<{ inputs: AudioInput[]; labelsAvailable: boolean }> => {
    const devices = (await captureEnv().mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput");
    const labelsAvailable = devices.some((device) => device.label !== "");
    return {
      labelsAvailable,
      inputs: devices.map((device, index) => ({ id: device.deviceId, name: device.label || `Microphone ${index + 1}`, kind: inputKind(device.label) })),
    };
  };

  const inputsState = async () => {
    const { inputs, labelsAvailable } = await snapshotInputs();
    const l = live;
    const visible = !l || await ownerVisible(l.record.owner);
    return { inputs, labelsAvailable, selectedId: visible ? selectedId : null, activeId: visible ? l?.capture.activeInput?.id ?? null : null };
  };

  const callbacksFor = (holder: { live: Live | null }) => ({
    onChunk: ({ blob, durationMs }: { blob: Blob; durationMs: number }) => {
      if (holder.live) enqueueChunk(holder.live, blob, durationMs);
    },
    onLevel: (sample: { level: number; peak: number; active: boolean }) => {
      const l = holder.live;
      if (l && live === l && l.record.intent === "recording") emit("level", sample);
    },
    onInputLost: (loss: InputLoss) => {
      const l = holder.live;
      if (!l) return;
      void run(async () => {
        if (live !== l || l.record.intent !== "recording") return;
        l.availability = "blocked";
        l.reason = loss.reason;
        l.detail = loss.detail;
        openSpan(l.record, "omitted", loss.reason);
        await l.queue;
        await journal(l, { spans: l.record.spans });
        emitMicState();
      }).catch((error: unknown) => console.error("[webVoiceNotes] Could not record the lost microphone", error));
    },
    onMute: (muted: boolean) => {
      const l = holder.live;
      if (!l) return;
      void run(async () => {
        if (live !== l || l.record.intent !== "recording" || l.availability !== "available") return;
        if (muted) openSpan(l.record, "silenced", "input_muted");
        else if (openSpanOf(l.record)?.kind === "silenced") closeSpan(l.record);
        await journal(l, { spans: l.record.spans });
        emitMicState();
      }).catch((error: unknown) => console.error("[webVoiceNotes] Could not record the muted microphone", error));
    },
    onRecorderError: (error: unknown) => {
      const l = holder.live;
      if (l) onWriteFailure(l, error);
    },
    onFlushStalled: () => {
      const l = holder.live;
      if (!l) return;
      console.warn("[webVoiceNotes] The recorder has not yet delivered the last slice before the pause; stop will wait for it", l.id);
    },
  });

  const plugin: VoiceNotesPlugin = {
    async start(startOptions) {
      return run(async () => {
        if (live) throw failure("already_recording");
        const holder: { live: Live | null } = { live: null };
        const capture = createWebCapture(captureEnv(), callbacksFor(holder));
        const releaseRecording = await store.locks.hold(RECORDING_LOCK);
        if (!releaseRecording) throw failure("already_recording", "Another tab is already recording.");
        const releases: (() => void)[] = [releaseRecording];
        let id = "";
        let began = false;
        try {
          const defaults = await store.getCaptureDefaults();
          id = newId();
          const releaseSession = await store.locks.hold(sessionLock(id));
          if (releaseSession) releases.push(releaseSession);
          const signedIn = defaults.status === "signed_in" && !!defaults.accountDid;
          const opts: CaptureOptions = {
            transcriber: signedIn ? (startOptions?.transcriber ?? defaults.transcriber) : "on-device",
            identifySpeakers: startOptions?.identifySpeakers ?? defaults.identifySpeakers,
            uploadAudio: startOptions?.uploadAudio ?? defaults.uploadAudio ?? false,
          };
          const maxDurationMs = clampLimitMs(startOptions?.maxDurationMs);
          const begun = await store.beginSession({ id, startedAt: now(), source: "in_app", owner: defaults.accountDid,
            transitionGen: defaults.transitionGen, options: opts, mimeType: capture.mimeType, input: null, maxDurationMs }, true);
          began = true;
          const l: Live = { id, record: begun, capture, availability: "available", reason: null, queue: Promise.resolve(),
            writeFailed: null, lastDurableAt: now(), pendingDevice: undefined, releaseLocks: releases, finishing: false, closed: false };
          holder.live = l;
          let input: AudioInput;
          try {
            input = await capture.start(await knownDeviceOrNull(selectedId));
          } catch (error) {
            throw mapGetUserMediaError(error);
          }
          const startedAt = now();
          begun.startedAt = startedAt;
          begun.input = input;
          l.lastDurableAt = startedAt;
          await store.updateSession(id, { startedAt, input });
          await assertLiveAccess(l);
          live = l;
          emitMicState();
          return { id, startedAt, maxDurationMs };
        } catch (error) {
          capture.abort();
          if (began) await store.dropEmptySession(id);
          for (const release of releases) release();
          throw error;
        }
      });
    },

    async setMaxDuration({ maxDurationMs }) {
      return run(async () => {
        const l = live;
        if (!l || l.finishing) throw failure("no_recording");
        await assertLiveAccess(l);
        await l.queue;
        await assertLiveAccess(l);
        const limit = clampLimitMs(maxDurationMs);
        l.record.maxDurationMs = limit;
        await journal(l, { maxDurationMs: limit });
        // A limit at or below what is already recorded stops the note the way the limit always does.
        if (l.record.audioMs >= limit && !l.finishing) scheduleAutoStop(l, "max_duration");
        return { maxDurationMs: limit };
      });
    },

    async stop() {
      return run(async () => {
        const l = await requireLive();
        const { recording, error } = await finish(l, "user");
        if (!recording) throw failure(error ?? "no_audio_captured");
        await assertLiveAccess(l);
        if (!recording.owner) await store.assertAccess(recording.id);
        return clone(recording);
      });
    },

    async status() {
      const current = live;
      const l = current && await ownerVisible(current.record.owner) ? current : null;
      const s = l?.record;
      return clone({
        ...(l ? mic(l) : { state: "idle" as const, reason: null }), detail: l?.detail, id: l?.id ?? null,
        intent: s?.intent ?? "stopped", availability: l?.availability ?? "available", startedAt: s?.startedAt ?? null,
        elapsedMs: l ? elapsedMs(l) : 0, audioMs: s?.audioMs ?? 0, pausedMs: l ? pausedMs(l) : 0,
        maxDurationMs: s?.maxDurationMs ?? WEB_MAX_DURATION_MS, spans: s?.spans ?? [], openSpan: s ? openSpanOf(s) : null,
        source: s?.source, options: s?.options, owner: s?.owner, input: l?.capture.activeInput ?? s?.input ?? null,
        transitionGen: s?.transitionGen ?? (await store.getCaptureDefaults()).transitionGen,
      }) as CaptureStatus;
    },

    async pause() {
      return run(async () => {
        const l = await requireLive();
        if (l.record.intent === "paused") return;
        try {
          await l.capture.pause();
        } catch (error) {
          throw Object.assign(failure("pause_failed"), { cause: error });
        }
        await l.queue;
        await assertLiveAccess(l);
        closeSpan(l.record);
        l.record.intent = "paused";
        l.record.pauseStartedAt = now();
        l.availability = "available";
        l.reason = null;
        l.detail = undefined;
        await journal(l, { intent: "paused", pauseStartedAt: l.record.pauseStartedAt, spans: l.record.spans });
        emitMicState();
      });
    },

    async resume() {
      return run(async () => {
        const l = await requireLive();
        const wasPaused = l.record.intent === "paused";
        if (!wasPaused && l.availability === "available") return;
        const at = now();
        if (wasPaused) {
          l.record.pausedMs += at - (l.record.pauseStartedAt ?? at);
          l.record.pauseStartedAt = null;
          l.record.intent = "recording";
        }
        try {
          await l.capture.resume(l.pendingDevice);
        } catch (error) {
          const { reason, detail } = resumeFailureReason(error);
          l.availability = "blocked";
          l.reason = reason;
          l.detail = detail;
          if (!openSpanOf(l.record)) openSpan(l.record, "omitted", reason);
          await journal(l, { intent: "recording", pausedMs: l.record.pausedMs, pauseStartedAt: null, spans: l.record.spans });
          emitMicState();
          throw Object.assign(failure(reason === "resume_blocked" ? "resume_failed" : reason), { cause: error });
        }
        await assertLiveAccess(l);
        l.pendingDevice = undefined;
        closeSpan(l.record);
        l.availability = "available";
        l.reason = null;
        l.detail = undefined;
        l.lastDurableAt = now();
        await journal(l, { intent: "recording", pausedMs: l.record.pausedMs, pauseStartedAt: null, spans: l.record.spans });
        emitMicState();
      });
    },

    async discard() {
      return run(async () => {
        const l = live;
        if (!l) return { id: null };
        await assertLiveAccess(l);
        l.finishing = true;
        l.capture.abort();
        await l.queue;
        try {
          await assertLiveAccess(l);
          await store.discardSession(l.id);
        } finally {
          releaseLive(l);
        }
        revokeUrl(l.id);
        emitMicState();
        return { id: l.id };
      });
    },

    async setRecordingOptions(next) {
      return run(async () => {
        const l = await requireLive();
        const merged: CaptureOptions = { ...l.record.options, ...next,
          transcriber: l.record.owner ? (next.transcriber ?? l.record.options.transcriber) : "on-device" };
        l.record.options = merged;
        await journal(l, { options: merged });
        emitMicState();
      });
    },

    setCaptureDefaults: (next) => store.setCaptureDefaults(next),

    async deleteAudio({ id }) {
      if (live?.id === id) throw failure("recording_in_progress");
      await store.deleteAudio({ id });
      revokeUrl(id);
    },
    async evictCachedAudio({ id }) {
      if (live?.id === id) throw failure("recording_in_progress");
      await store.evictCachedAudio({ id });
      revokeUrl(id);
    },

    async localAudioUrl({ id }) {
      const epoch = accountEpoch.read();
      await store.assertAccess(id);
      const cached = objectUrls.get(id);
      if (cached) return { url: cached };
      const { bytes, mimeType } = await store.readNoteAudio(id);
      if (epoch !== accountEpoch.read()) throw failure("owner_mismatch");
      await store.assertAccess(id);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType }));
      objectUrls.set(id, url);
      return { url };
    },
    async localAudioSize({ id }) {
      await store.assertAccess(id);
      const size = await store.audio.size(id);
      await store.assertAccess(id);
      return { size };
    },
    async audioMetadata() { throw failure("not_available_on_web"); },
    async uploadAudio() { throw failure("not_available_on_web"); },
    async cancelAudioUpload() {},

    async listInputs() {
      return clone(await inputsState());
    },

    async selectInput({ id }) {
      return run(async () => {
        const { inputs } = await snapshotInputs();
        if (id !== null && !inputs.some((input) => input.id === id)) throw failure("input_not_found");
        const l = live;
        if (l) await assertLiveAccess(l);
        if (l?.record.intent === "recording" && l.availability === "available") {
          let input: AudioInput;
          try {
            input = await l.capture.switchInput(id);
          } catch (error) {
            throw mapGetUserMediaError(error);
          }
          await assertLiveAccess(l);
          l.record.input = input;
          await journal(l, { input });
        } else if (l) l.pendingDevice = id;
        selectedId = id;
        emit("inputs", await inputsState());
        if (l) emitMicState();
      });
    },

    async retryRecovery({ id }) {
      if (live?.id === id) throw failure("recording_in_progress");
      await store.rearmQuarantined(id);
      recoveryIssues.delete(id);
      await recoverInterrupted();
    },

    async discardFailedRecording({ id }) {
      if (live?.id === id) throw failure("recording_in_progress");
      await store.discardFailedRecording({ id });
      recoveryIssues.delete(id);
      revokeUrl(id);
    },

    async deleteQuarantined({ id }) {
      if (live?.id === id) throw failure("recording_in_progress");
      await store.deleteQuarantined({ id });
      recoveryIssues.delete(id);
    },

    async dismissShortcutRecovery() { throw failure("unsupported", "App shortcuts do not exist on the web."); },
    async consumeShortcutRecord() { throw failure("unsupported", "App shortcuts do not exist on the web."); },
    async openSettings() { throw failure("unsupported", "A web page cannot open the browser's microphone settings."); },

    readAudioChunk: (args) => store.readAudioChunk(args),
    listPending: () => store.listPending(),
    getCaptureDefaults: () => store.getCaptureDefaults(),
    async setAccountState(args) {
      return run(async () => {
        if (args.transitionGen < (await store.getCaptureDefaults()).transitionGen) throw failure("stale_transition");
        if (args.status === "signed_out" && live) await finish(live, "user");
        await store.setAccountState(args);
        accountEpoch.advance();
        retained.clear();
        for (const id of [...objectUrls.keys()]) revokeUrl(id);
      });
    },
    beginRemoteOp: (receipt) => store.beginRemoteOp(receipt),
    recordRemoteResult: (args) => store.recordRemoteResult(args),
    claim: (args) => store.claim(args),
    updateLedger: (args) => store.updateLedger(args),
    putTranscript: (args) => store.putTranscript(args),
    getTranscript: (args) => store.getTranscript(args),
    listQuarantine: () => store.listQuarantine(),
    listOutbox: (args) => store.listOutbox(args),
    completeOutbox: (args) => store.completeOutbox(args),

    addListener: ((event: EventName, listener: Listener): Promise<PluginListenerHandle> => {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
      if (event === "inputs") watchDevices();
      if (event === "recoveryFailed") for (const issue of recoveryIssues.values()) deliverRecoveryIssue(issue, listener);
      if (retained.get(event)?.length) {
        const pending = retained.get(event)!;
        retained.delete(event);
        void (async () => {
          for (const payload of pending) await deliverEvent(event, payload, listener);
        })();
      }
      return Promise.resolve({
        remove: async () => {
          set?.delete(listener);
          if (event === "inputs" && !set?.size) deviceChangeCleanup?.();
        },
      });
    }) as VoiceNotesPlugin["addListener"],
  };

  async function knownDeviceOrNull(id: string | null): Promise<string | null> {
    if (id === null) return null;
    const { inputs } = await snapshotInputs();
    if (inputs.some((input) => input.id === id)) return id;
    selectedId = null;
    emit("inputs", await inputsState());
    return null;
  }

  function revokeUrl(id: string) {
    const url = objectUrls.get(id);
    if (!url) return;
    URL.revokeObjectURL(url);
    objectUrls.delete(id);
  }

  function watchDevices() {
    if (deviceChangeCleanup) return;
    const devices = captureEnv().mediaDevices as MediaDevices;
    const onChange = () => void inputsState().then((state) => emit("inputs", state))
      .catch((error: unknown) => console.error("[webVoiceNotes] Could not list audio inputs", error));
    devices.addEventListener("devicechange", onChange);
    deviceChangeCleanup = () => {
      devices.removeEventListener("devicechange", onChange);
      deviceChangeCleanup = null;
    };
  }

  function announceRecoveryFailed(failed: { id: string; reason: string; error: string }) {
    const issue = { ...failed };
    recoveryIssues.set(issue.id, issue);
    for (const listener of listeners.get("recoveryFailed") ?? []) deliverRecoveryIssue(issue, listener);
  }

  /** Resolve ownership when delivering, including after account changes in another tab. */
  function deliverRecoveryIssue(issue: { id: string; reason: string; error: string }, listener: Listener) {
    store.recoveryOwner(issue.id).then((owner) => {
      if (recoveryIssues.get(issue.id) !== issue) return;
      if (owner === undefined) { recoveryIssues.delete(issue.id); return; }
      if (listeners.get("recoveryFailed")?.has(listener)) listener({ ...issue, owner });
    }).catch((error: unknown) => console.error("[webVoiceNotes] Could not announce a failed recovery", issue.id, error));
  }

  async function recoverInterrupted(): Promise<RecoveryResult> {
    await store.sweepTombstones();
    const result = await store.recoverInterruptedSessions();
    for (const recording of result.recovered) {
      recoveryIssues.delete(recording.id);
      await emit("recovered", { id: recording.id, recording }, recording.owner);
      if (localStt && recording.options?.transcriber === "on-device" && recording.stt?.state !== "done") {
        void localStt.plugin.enqueue({ id: recording.id }).catch((err: unknown) => {
          console.error("[webVoiceNotes] Could not enqueue recovered note for local transcription", recording.id, err);
        });
      }
    }
    for (const failed of result.failed) announceRecoveryFailed(failed);
    return result;
  }

  async function recoverAtBoot(): Promise<RecoveryResult> {
    const result = await recoverInterrupted();
    const announced = new Set(result.failed.map((failed) => failed.id));
    const { items } = await store.listQuarantine();
    for (const item of items) {
      if (!announced.has(item.id)) announceRecoveryFailed({ id: item.id, reason: item.reason, error: "" });
    }
    return result;
  }

  return {
    plugin,
    capabilities: hasLocalTranscription ? webCapabilities(true) : WEB_CAPABILITIES,
    recoverInterrupted,
    recoverAtBoot,
    dispose() {
      if (localStt) {
        localStt.dispose();
        restoreOnDeviceStt?.();
      }
      deviceChangeCleanup?.();
      const l = live;
      if (l) { l.finishing = true; l.capture.abort(); releaseLive(l); }
      for (const id of [...objectUrls.keys()]) revokeUrl(id);
      listeners.clear();
      retained.clear();
      recoveryIssues.clear();
    },
  };
}

function inputKind(label: string): AudioInput["kind"] {
  return /bluetooth|airpods|hands-?free/i.test(label) ? "bluetooth"
    : /usb/i.test(label) ? "usb"
    : /built-?in|internal|macbook/i.test(label) ? "built_in"
    : "other";
}
