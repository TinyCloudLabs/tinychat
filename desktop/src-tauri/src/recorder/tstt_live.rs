//! In-process real-time `tstt` live transcription worker fed by `LiveAudioTap`.
//!
//! Runs on a dedicated OS thread with bounded channels and non-blocking capture pushes so
//! recording can never stall or fail because of live transcription.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tauri::Manager;

use super::audio_provider::{LiveAudioFrame, LiveAudioTap};
use crate::live_transcript_state::{RawPartialWord, RawSegmentUpsert};
use crate::live_worker::{partial_interval, StopSignal, WarmModel};
use crate::tstt_models::{self, ModelFingerprint, ModelSpec};

const LIVE_TAP_CAPACITY: usize = 128;
const MIN_PARTIAL_SAMPLES: usize = 7_680; // ~0.48 s at 16 kHz
const SAMPLE_RATE_U64: u64 = 16_000;
const RECV_TIMEOUT: Duration = Duration::from_millis(40);
const FLUSH_JOIN_TIMEOUT: Duration = Duration::from_millis(1_500);
const CANCEL_JOIN_TIMEOUT: Duration = Duration::from_millis(200);
const WORKER_STACK_BYTES: usize = 8 << 20;
/// How long the loaded model stays ready for the next recording after Stop.
const MODEL_IDLE_TTL: Duration = Duration::from_secs(60);

const DEGRADED_START_REASON: &str =
    "Live transcript could not start. Full transcript runs when you stop.";
const DEGRADED_RUNTIME_REASON: &str =
    "Live transcript stopped for now. Full transcript runs when you stop.";

type WarmLiveModel = WarmModel<Option<ModelFingerprint>, tstt_engine::LiveModel>;

/// The local model that writes the live transcript of one recording segment.
#[derive(Debug, Clone)]
pub struct LiveTarget {
    pub spec: &'static ModelSpec,
    pub model_dir: PathBuf,
    /// Spaces out partial decodes and shortens the longest utterance for the heaviest model.
    pub gentle_partials: bool,
}

struct ActiveWorker {
    tap_gen: u64,
    stop: Arc<StopSignal>,
    join: Option<JoinHandle<()>>,
}

/// Manages the active real-time `tstt` worker thread and its warm model across recording segments.
#[derive(Default)]
pub struct TsttLiveController {
    active: Mutex<Option<ActiveWorker>>,
    model: Arc<WarmLiveModel>,
}

struct WorkerExitGuard {
    tap: LiveAudioTap,
    tap_gen: u64,
    stop: Arc<StopSignal>,
}

impl Drop for WorkerExitGuard {
    fn drop(&mut self) {
        self.tap.detach_if_current(self.tap_gen);
        self.stop.mark_done();
    }
}

fn samples_to_ms(samples: u64) -> i64 {
    i64::try_from(samples.saturating_mul(1_000) / SAMPLE_RATE_U64).unwrap_or(i64::MAX)
}

fn feed_frame(
    frame: &LiveAudioFrame,
    system_audio: bool,
    mic_seg: &mut tstt_engine::LiveSegmenter,
    remote_seg: &mut tstt_engine::LiveSegmenter,
    queue: &mut VecDeque<(i32, tstt_engine::FinalizedUtterance)>,
) -> Result<(), tstt_engine::TsttError> {
    for utt in mic_seg.feed_at(frame.start_sample, &frame.mic)? {
        queue.push_back((0, utt));
    }
    if system_audio && frame.system_captured {
        for utt in remote_seg.feed_at(frame.start_sample, &frame.speaker)? {
            queue.push_back((1, utt));
        }
    }
    Ok(())
}

fn build_partial_words(active: &[Option<(i64, i64, String)>; 2]) -> Vec<RawPartialWord> {
    let mut words = Vec::with_capacity(2);
    for (channel, slot) in active.iter().enumerate() {
        if let Some((start_ms, end_ms, text)) = slot {
            if !text.is_empty() {
                words.push(RawPartialWord {
                    channel: channel as i32,
                    start_ms: *start_ms,
                    end_ms: *end_ms,
                    text: text.clone(),
                });
            }
        }
    }
    words
}

/// The live words of a channel after a forced split, or `None` when none were heard past it.
fn live_words_after_split(
    live: Option<(i64, i64, String)>,
    stabilizer: &mut tstt_engine::PartialStabilizer,
    piece: &RawSegmentUpsert,
) -> Option<(i64, i64, String)> {
    let Some((_, end_ms, _)) = live.filter(|(_, end_ms, _)| *end_ms > piece.end_ms) else {
        stabilizer.reset();
        return None;
    };
    let words = stabilizer.carry_over(&piece.text);
    (!words.is_empty()).then(|| (piece.end_ms, end_ms, words.to_string()))
}

/// Writes the final text of an utterance, or `None` when it has no words.
fn transcribe_finalized(
    model: &mut tstt_engine::LiveModel,
    channel: i32,
    utt: &tstt_engine::FinalizedUtterance,
) -> Option<RawSegmentUpsert> {
    let start_ms = samples_to_ms(utt.start_sample);
    let end_ms = samples_to_ms(utt.end_sample).max(start_ms);
    let raw = match model.transcribe_16k(&utt.samples) {
        Ok(raw) => raw,
        Err(error) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "tstt_live",
                channel,
                start_ms,
                end_ms,
                error = %error,
                "live tstt utterance decode failed"
            );
            return None;
        }
    };
    let text = tstt_engine::clean_live_transcript(&raw);
    (!text.is_empty()).then(|| RawSegmentUpsert {
        id: format!("tstt:{channel}:{}:{}", utt.start_sample, utt.end_sample),
        channel,
        start_ms,
        end_ms,
        text,
        words: Vec::new(),
    })
}

/// Verifies and loads the model, stopping early once the worker is cancelled.
fn load_model(
    spec: &'static ModelSpec,
    model_dir: &Path,
    fingerprint: &Option<ModelFingerprint>,
    stop: &StopSignal,
) -> Result<tstt_engine::LiveModel, String> {
    let cancelled = || stop.is_cancelled();
    if !tstt_models::verify_model_integrity_unless(model_dir, spec, &cancelled)? {
        return Err("cancelled".into());
    }
    let file = spec.files.first().ok_or("the model has no file")?;
    let path = std::fs::canonicalize(model_dir)
        .map_err(|error| error.to_string())?
        .join(file.name);
    let model = tstt_engine::LiveModel::load(
        &path,
        Some(tstt_engine::AUTO_LANGUAGE),
        tstt_engine::default_threads(),
    )
    .map_err(|error| error.to_string())?;
    // The verified file must still be the one that was loaded.
    if tstt_models::fingerprint(model_dir, spec) != *fingerprint {
        return Err("the model file changed while it was loading".into());
    }
    Ok(model)
}

#[allow(clippy::too_many_arguments)]
fn run_worker(
    app: tauri::AppHandle,
    session_id: String,
    target: LiveTarget,
    system_audio: bool,
    rx: std::sync::mpsc::Receiver<LiveAudioFrame>,
    tap: LiveAudioTap,
    tap_gen: u64,
    stop: Arc<StopSignal>,
    warm: Arc<WarmLiveModel>,
) {
    let _guard = WorkerExitGuard {
        tap,
        tap_gen,
        stop: Arc::clone(&stop),
    };
    let LiveTarget {
        spec,
        model_dir,
        gentle_partials,
    } = target;
    let degrade = |reason: &str| {
        if !stop.is_stopped() {
            super::live_transcript::mark_tstt_degraded(&app, &session_id, reason.into());
        }
    };

    // Held until this worker ends, so the next one waits instead of loading a second model.
    let Some(mut held) = warm.hold(|| stop.is_cancelled()) else {
        return;
    };
    let loaded = held.get_or_load(tstt_models::fingerprint(&model_dir, spec), |fingerprint| {
        load_model(spec, &model_dir, fingerprint, &stop)
    });
    if stop.is_cancelled() {
        return;
    }
    let model = match loaded {
        Ok(model) => model,
        Err(error) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "tstt_live",
                model = spec.id,
                error = %error,
                "live tstt model failed to load"
            );
            degrade(DEGRADED_START_REASON);
            return;
        }
    };

    let params = tstt_engine::LiveSegmenterParams::for_live(gentle_partials);
    let (mut mic_seg, mut remote_seg) = match (
        tstt_engine::LiveSegmenter::new(params),
        tstt_engine::LiveSegmenter::new(params),
    ) {
        (Ok(mic), Ok(remote)) => (mic, remote),
        (Err(err), _) | (_, Err(err)) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "tstt_live",
                model = spec.id,
                error = %err,
                "live tstt segmenter failed to initialize"
            );
            degrade(DEGRADED_START_REASON);
            return;
        }
    };

    super::live_transcript::mark_tstt_live(&app, &session_id);

    let base_interval = partial_interval(spec.id, gentle_partials);
    let mut queue: VecDeque<(i32, tstt_engine::FinalizedUtterance)> = VecDeque::new();
    let mut last_partial_version: [Option<i64>; 2] = [None, None];
    let mut stabilizers: [tstt_engine::PartialStabilizer; 2] = Default::default();
    let mut active_partials: [Option<(i64, i64, String)>; 2] = [None, None];
    let mut next_partial_at = Instant::now();

    loop {
        if stop.is_stopped() {
            break;
        }

        let first = match rx.recv_timeout(RECV_TIMEOUT) {
            Ok(frame) => Some(frame),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if let Some(first) = first {
            for frame in std::iter::once(first).chain(rx.try_iter()) {
                if let Err(err) =
                    feed_frame(&frame, system_audio, &mut mic_seg, &mut remote_seg, &mut queue)
                {
                    tracing::warn!(
                        target: "exo_dev::whisper",
                        operation = "tstt_live",
                        error = %err,
                        "live tstt segmenter error"
                    );
                    degrade(DEGRADED_RUNTIME_REASON);
                    return;
                }
            }
        }

        if stop.is_stopped() {
            break;
        }

        // Priority 1: drain finalized utterances before decoding any partial hypotheses.
        if let Some((channel, utt)) = queue.pop_front() {
            let piece = transcribe_finalized(model, channel, &utt);
            let idx = channel as usize;
            let live = active_partials[idx].take();
            let was_live = live.is_some();
            last_partial_version[idx] = None;
            match piece {
                Some(piece) if utt.is_split() => {
                    active_partials[idx] =
                        live_words_after_split(live, &mut stabilizers[idx], &piece);
                    super::live_transcript::push_tstt_split(
                        &app,
                        &session_id,
                        piece,
                        build_partial_words(&active_partials),
                    );
                    continue;
                }
                Some(piece) => {
                    super::live_transcript::push_tstt_segment(&app, &session_id, piece);
                }
                None => {}
            }
            stabilizers[idx].reset();
            if was_live {
                super::live_transcript::push_tstt_partials(
                    &app,
                    &session_id,
                    build_partial_words(&active_partials),
                );
            }
            continue;
        }

        // Priority 2: update active partial hypotheses when idle and backoff elapsed.
        if Instant::now() >= next_partial_at {
            let mut changed = false;
            let mut max_decode = Duration::ZERO;
            let channel_count = if system_audio { 2 } else { 1 };
            for idx in 0..channel_count {
                let seg = if idx == 0 { &mic_seg } else { &remote_seg };
                let Some((samples, start_sample, end_sample, version)) =
                    seg.current_speech(MIN_PARTIAL_SAMPLES)
                else {
                    // Right after a split the rest is too short to decode, and its words stay.
                    if seg.current_speech(1).is_some() {
                        continue;
                    }
                    if active_partials[idx].take().is_some() {
                        stabilizers[idx].reset();
                        last_partial_version[idx] = None;
                        changed = true;
                    }
                    continue;
                };
                if last_partial_version[idx] == Some(version) {
                    continue;
                }
                let decode_started = Instant::now();
                let decoded = model.transcribe_16k(&samples);
                max_decode = max_decode.max(decode_started.elapsed());
                last_partial_version[idx] = Some(version);
                let raw = match decoded {
                    Ok(raw) => raw,
                    Err(error) => {
                        tracing::debug!(
                            target: "exo_dev::whisper",
                            operation = "tstt_live",
                            channel = idx,
                            error = %error,
                            "live tstt partial decode failed"
                        );
                        continue;
                    }
                };
                let cleaned = tstt_engine::clean_live_transcript(&raw);
                if cleaned.is_empty() {
                    continue;
                }
                let shown = stabilizers[idx].update(&cleaned);
                if shown.is_empty() {
                    continue;
                }
                let start_ms = samples_to_ms(start_sample);
                let end_ms = samples_to_ms(end_sample).max(start_ms);
                changed |= active_partials[idx]
                    .as_ref()
                    .is_none_or(|(_, _, text)| text != shown);
                active_partials[idx] = Some((start_ms, end_ms, shown.to_string()));
            }
            if changed {
                super::live_transcript::push_tstt_partials(
                    &app,
                    &session_id,
                    build_partial_words(&active_partials),
                );
            }
            if max_decode > Duration::ZERO {
                let adaptive = max_decode.mul_f64(1.25).max(base_interval);
                next_partial_at = Instant::now() + adaptive;
            }
        }
    }

    if !stop.is_cancelled() {
        for frame in rx.try_iter() {
            if let Err(err) =
                feed_frame(&frame, system_audio, &mut mic_seg, &mut remote_seg, &mut queue)
            {
                tracing::warn!(
                    target: "exo_dev::whisper",
                    operation = "tstt_live",
                    error = %err,
                    "live tstt segmenter error"
                );
                break;
            }
        }
        if let Some(utt) = mic_seg.flush() {
            queue.push_back((0, utt));
        }
        if system_audio {
            if let Some(utt) = remote_seg.flush() {
                queue.push_back((1, utt));
            }
        }
        for (channel, utt) in queue {
            if stop.is_cancelled() {
                break;
            }
            if let Some(piece) = transcribe_finalized(model, channel, &utt) {
                super::live_transcript::push_tstt_segment(&app, &session_id, piece);
            }
        }
    }

    if active_partials.iter().any(Option::is_some) {
        super::live_transcript::push_tstt_partials(&app, &session_id, Vec::new());
    }
}

/// Starts the live transcript of the current recording segment.
/// Always stops any previous worker first and attaches the audio tap before returning. Without a
/// local model for this segment, frees the one that is still loaded.
pub fn start_segment(
    app: &tauri::AppHandle,
    session_id: &str,
    target: Option<LiveTarget>,
    system_audio: bool,
) {
    stop_worker(app, false);
    let Some(target) = target else {
        release_model_after(app, Duration::ZERO);
        return;
    };

    let controller = app.state::<TsttLiveController>();
    let warm = Arc::clone(&controller.model);
    warm.begin_use();

    let (tx, rx) = std::sync::mpsc::sync_channel::<LiveAudioFrame>(LIVE_TAP_CAPACITY);
    let tap = app.state::<LiveAudioTap>().inner().clone();
    let tap_gen = tap.attach(tx);
    let stop = Arc::new(StopSignal::default());

    let worker_app = app.clone();
    let worker_session = session_id.to_owned();
    let worker_tap = tap.clone();
    let worker_stop = Arc::clone(&stop);

    match std::thread::Builder::new()
        .name("exo-tstt-live".into())
        .stack_size(WORKER_STACK_BYTES)
        .spawn(move || {
            run_worker(
                worker_app,
                worker_session,
                target,
                system_audio,
                rx,
                worker_tap,
                tap_gen,
                worker_stop,
                warm,
            );
        }) {
        Ok(join) => {
            let mut active = controller.active.lock().unwrap_or_else(|e| e.into_inner());
            *active = Some(ActiveWorker {
                tap_gen,
                stop,
                join: Some(join),
            });
        }
        Err(error) => {
            tap.detach_if_current(tap_gen);
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "tstt_live",
                error = %error,
                "could not spawn live tstt worker thread"
            );
            super::live_transcript::mark_tstt_degraded(
                app,
                session_id,
                DEGRADED_START_REASON.into(),
            );
        }
    }
}

fn stop_worker<R: tauri::Runtime>(app: &tauri::AppHandle<R>, flush: bool) {
    let Some(controller) = app.try_state::<TsttLiveController>() else {
        return;
    };
    let worker = controller
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let Some(mut worker) = worker else {
        return;
    };
    if let Some(tap) = app.try_state::<LiveAudioTap>() {
        tap.detach_if_current(worker.tap_gen);
    }
    if worker
        .stop
        .stop_and_wait(flush, FLUSH_JOIN_TIMEOUT, CANCEL_JOIN_TIMEOUT)
    {
        if let Some(join) = worker.join.take() {
            let _ = join.join();
        }
    }
}

/// Frees the loaded model after `delay` unless a segment starts using it before then.
fn release_model_after(app: &tauri::AppHandle, delay: Duration) {
    let Some(controller) = app.try_state::<TsttLiveController>() else {
        return;
    };
    let warm = Arc::clone(&controller.model);
    let uses = warm.uses();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        let _ = tauri::async_runtime::spawn_blocking(move || warm.release_if_unused_since(uses))
            .await;
    });
}

/// Stops the live `tstt` worker off the async runtime thread with a bounded wait. The model stays
/// loaded, so Resume continues at once.
pub async fn stop_segment(app: &tauri::AppHandle, flush: bool) {
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || stop_worker(&handle, flush)).await;
}

/// Stops the worker at the end of a recording and frees the model after a short idle time.
pub async fn finish_recording(app: &tauri::AppHandle, flush: bool) {
    stop_segment(app, flush).await;
    release_model_after(app, MODEL_IDLE_TTL);
}

/// Best-effort bounded cleanup on application exit.
pub fn stop_on_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    stop_worker(app, false);
    if let Some(controller) = app.try_state::<TsttLiveController>() {
        controller.model.release_if_free();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn piece(end_ms: i64, text: &str) -> RawSegmentUpsert {
        RawSegmentUpsert {
            id: "tstt:0:0:1".into(),
            channel: 0,
            start_ms: 0,
            end_ms,
            text: text.into(),
            words: Vec::new(),
        }
    }

    #[test]
    fn live_words_after_a_forced_split_stay_on_screen() {
        let mut stabilizer = tstt_engine::PartialStabilizer::default();
        stabilizer.update("the main reason why I think");
        let shown = stabilizer.update("the main reason why I think").to_string();
        let live = Some((0, 15_800, shown.clone()));
        assert_eq!(
            live_words_after_split(live, &mut stabilizer, &piece(15_000, "The main reason why")),
            Some((15_000, 15_800, "I think".into()))
        );

        // The live words were all heard before the split, so the finished piece has them.
        let live = Some((0, 14_900, shown));
        let finished = piece(15_000, "The main reason why I think");
        assert_eq!(live_words_after_split(live, &mut stabilizer, &finished), None);
        assert_eq!(stabilizer.update("so"), "", "the next words start afresh");
        assert_eq!(live_words_after_split(None, &mut stabilizer, &finished), None);
    }
}
