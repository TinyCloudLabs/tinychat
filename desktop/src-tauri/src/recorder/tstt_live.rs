//! In-process real-time `tstt` live transcription worker fed by `LiveAudioTap`.
//!
//! Runs on a dedicated OS thread with bounded channels and non-blocking capture pushes so
//! recording can never stall or fail because of live transcription.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tauri::Manager;

use super::audio_provider::{LiveAudioFrame, LiveAudioTap};
use crate::live_transcript_state::RawPartialWord;
use crate::tstt_models::{self, ModelSpec};

const LIVE_TAP_CAPACITY: usize = 128;
const MIN_PARTIAL_SAMPLES: usize = 7_680; // ~0.48 s at 16 kHz
const SAMPLE_RATE_U64: u64 = 16_000;
const RECV_TIMEOUT: Duration = Duration::from_millis(40);
const FLUSH_JOIN_TIMEOUT: Duration = Duration::from_millis(1_500);
const CANCEL_JOIN_TIMEOUT: Duration = Duration::from_millis(200);
const WORKER_STACK_BYTES: usize = 8 << 20;

const DEGRADED_START_REASON: &str =
    "Live transcript could not start. Full transcript runs when you stop.";
const DEGRADED_RUNTIME_REASON: &str =
    "Live transcript stopped for now. Full transcript runs when you stop.";

struct StopSignal {
    requested: AtomicBool,
    flush: AtomicBool,
    done: Mutex<bool>,
    done_cv: Condvar,
}

impl StopSignal {
    fn new() -> Self {
        Self {
            requested: AtomicBool::new(false),
            flush: AtomicBool::new(false),
            done: Mutex::new(false),
            done_cv: Condvar::new(),
        }
    }

    fn request_stop(&self, flush: bool) {
        self.flush.store(flush, Ordering::Release);
        self.requested.store(true, Ordering::Release);
    }

    fn is_stopped(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    fn should_flush(&self) -> bool {
        self.flush.load(Ordering::Acquire)
    }

    fn mark_done(&self) {
        let mut done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        *done = true;
        self.done_cv.notify_all();
    }

    fn wait_done(&self, timeout: Duration) -> bool {
        let done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        if *done {
            return true;
        }
        let (done, _) = self
            .done_cv
            .wait_timeout_while(done, timeout, |finished| !*finished)
            .unwrap_or_else(|e| e.into_inner());
        *done
    }
}

struct ActiveWorker {
    tap_gen: u64,
    stop: Arc<StopSignal>,
    join: Option<JoinHandle<()>>,
}

/// Manages the active real-time `tstt` worker thread across recording segments.
#[derive(Default)]
pub struct TsttLiveController {
    active: Mutex<Option<ActiveWorker>>,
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

fn base_partial_interval(model_id: &str) -> Duration {
    match model_id {
        tstt_models::PARAKEET_110M_ID => Duration::from_millis(300),
        tstt_models::NANO_ID => Duration::from_millis(450),
        tstt_models::TWO_B_ID => Duration::from_millis(1_100),
        _ => Duration::from_millis(450),
    }
}

fn feed_frame(
    frame: &LiveAudioFrame,
    system_audio: bool,
    mic_seg: &mut tstt_engine::LiveSegmenter,
    remote_seg: &mut tstt_engine::LiveSegmenter,
    queue: &mut VecDeque<(i32, tstt_engine::FinalizedUtterance)>,
) -> Result<(), tstt_engine::TsttError> {
    if !frame.mic.is_empty() {
        for utt in mic_seg.feed(&frame.mic)? {
            queue.push_back((0, utt));
        }
    }
    if system_audio && frame.system_captured && !frame.speaker.is_empty() {
        for utt in remote_seg.feed(&frame.speaker)? {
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

fn emit_finalized(
    app: &tauri::AppHandle,
    session_id: &str,
    model: &mut tstt_engine::LiveModel,
    channel: i32,
    utt: tstt_engine::FinalizedUtterance,
) {
    let Ok(raw) = model.transcribe_16k(&utt.samples) else {
        return;
    };
    let text = tstt_engine::clean_live_transcript(&raw);
    if text.is_empty() {
        return;
    }
    let start_ms = samples_to_ms(utt.start_sample);
    let end_ms = samples_to_ms(utt.end_sample).max(start_ms);
    let id = format!("tstt:{channel}:{}:{}", utt.start_sample, utt.end_sample);
    super::live_transcript::push_tstt_segment(app, session_id, id, channel, start_ms, end_ms, text);
}

fn run_worker(
    app: tauri::AppHandle,
    session_id: String,
    spec: &'static ModelSpec,
    model_dir: PathBuf,
    system_audio: bool,
    rx: std::sync::mpsc::Receiver<LiveAudioFrame>,
    tap: LiveAudioTap,
    tap_gen: u64,
    stop: Arc<StopSignal>,
) {
    let _guard = WorkerExitGuard {
        tap,
        tap_gen,
        stop: Arc::clone(&stop),
    };

    if let Err(error) = tstt_models::verify_model_integrity(&model_dir, spec) {
        tracing::warn!(
            target: "exo_dev::whisper",
            operation = "tstt_live",
            model = spec.id,
            error = %error,
            "live tstt model verification failed"
        );
        if !stop.is_stopped() {
            super::live_transcript::mark_tstt_degraded(
                &app,
                &session_id,
                DEGRADED_START_REASON.into(),
            );
        }
        return;
    }

    let model_file_path = match std::fs::canonicalize(&model_dir).ok().and_then(|dir| {
        spec.files.first().map(|file| dir.join(file.name))
    }) {
        Some(path) => path,
        None => {
            if !stop.is_stopped() {
                super::live_transcript::mark_tstt_degraded(
                    &app,
                    &session_id,
                    DEGRADED_START_REASON.into(),
                );
            }
            return;
        }
    };

    let mut model = match tstt_engine::LiveModel::load(
        &model_file_path,
        Some("en"),
        tstt_engine::default_threads(),
    ) {
        Ok(model) => model,
        Err(error) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "tstt_live",
                model = spec.id,
                error = %error,
                "live tstt model failed to load"
            );
            if !stop.is_stopped() {
                super::live_transcript::mark_tstt_degraded(
                    &app,
                    &session_id,
                    DEGRADED_START_REASON.into(),
                );
            }
            return;
        }
    };

    if stop.is_stopped() && !stop.should_flush() {
        return;
    }

    let params = tstt_engine::LiveSegmenterParams::for_model_id(spec.id);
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
            if !stop.is_stopped() {
                super::live_transcript::mark_tstt_degraded(
                    &app,
                    &session_id,
                    DEGRADED_START_REASON.into(),
                );
            }
            return;
        }
    };

    super::live_transcript::mark_tstt_live(&app, &session_id);

    let base_interval = base_partial_interval(spec.id);
    let mut queue: VecDeque<(i32, tstt_engine::FinalizedUtterance)> = VecDeque::new();
    let mut last_partial_version: [Option<i64>; 2] = [None, None];
    let mut prev_partial_text: [String; 2] = [String::new(), String::new()];
    let mut active_partials: [Option<(i64, i64, String)>; 2] = [None, None];
    let mut next_partial_at = Instant::now();

    loop {
        if stop.is_stopped() {
            break;
        }

        match rx.recv_timeout(RECV_TIMEOUT) {
            Ok(frame) => {
                if let Err(err) =
                    feed_frame(&frame, system_audio, &mut mic_seg, &mut remote_seg, &mut queue)
                {
                    tracing::warn!(
                        target: "exo_dev::whisper",
                        operation = "tstt_live",
                        error = %err,
                        "live tstt segmenter error"
                    );
                    super::live_transcript::mark_tstt_degraded(
                        &app,
                        &session_id,
                        DEGRADED_RUNTIME_REASON.into(),
                    );
                    return;
                }
                while let Ok(more) = rx.try_recv() {
                    if let Err(err) =
                        feed_frame(&more, system_audio, &mut mic_seg, &mut remote_seg, &mut queue)
                    {
                        tracing::warn!(
                            target: "exo_dev::whisper",
                            operation = "tstt_live",
                            error = %err,
                            "live tstt segmenter error"
                        );
                        super::live_transcript::mark_tstt_degraded(
                            &app,
                            &session_id,
                            DEGRADED_RUNTIME_REASON.into(),
                        );
                        return;
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }

        if stop.is_stopped() {
            break;
        }

        // Priority 1: drain finalized utterances before decoding any partial hypotheses.
        if let Some((channel, utt)) = queue.pop_front() {
            emit_finalized(&app, &session_id, &mut model, channel, utt);
            let idx = channel as usize;
            prev_partial_text[idx].clear();
            last_partial_version[idx] = None;
            if active_partials[idx].take().is_some() {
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
                    if active_partials[idx].take().is_some() {
                        prev_partial_text[idx].clear();
                        last_partial_version[idx] = None;
                        changed = true;
                    }
                    continue;
                };
                if last_partial_version[idx] == Some(version) {
                    continue;
                }
                let decode_started = Instant::now();
                let raw = match model.transcribe_16k(&samples) {
                    Ok(text) => text,
                    Err(_) => continue,
                };
                let decode_elapsed = decode_started.elapsed();
                if decode_elapsed > max_decode {
                    max_decode = decode_elapsed;
                }
                last_partial_version[idx] = Some(version);
                let cleaned = tstt_engine::clean_live_transcript(&raw);
                if cleaned.is_empty() {
                    continue;
                }
                let stabilized = tstt_engine::stabilize_partial(&prev_partial_text[idx], &cleaned);
                if stabilized.is_empty() {
                    continue;
                }
                let start_ms = samples_to_ms(start_sample);
                let end_ms = samples_to_ms(end_sample).max(start_ms);
                if prev_partial_text[idx] != stabilized {
                    prev_partial_text[idx] = stabilized.clone();
                    changed = true;
                }
                active_partials[idx] = Some((start_ms, end_ms, stabilized));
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

    if stop.should_flush() {
        while let Ok(frame) = rx.try_recv() {
            let _ = feed_frame(&frame, system_audio, &mut mic_seg, &mut remote_seg, &mut queue);
        }
        if let Some(utt) = mic_seg.flush() {
            queue.push_back((0, utt));
        }
        if system_audio {
            if let Some(utt) = remote_seg.flush() {
                queue.push_back((1, utt));
            }
        }
        while let Some((channel, utt)) = queue.pop_front() {
            emit_finalized(&app, &session_id, &mut model, channel, utt);
        }
    }

    if active_partials.iter().any(Option::is_some) {
        super::live_transcript::push_tstt_partials(&app, &session_id, Vec::new());
    }
}

/// Starts a live `tstt` worker for the current recording segment.
/// Always stops any previous worker first and attaches the audio tap before returning.
pub fn start_segment(
    app: &tauri::AppHandle,
    session_id: &str,
    spec: &'static ModelSpec,
    model_dir: PathBuf,
    system_audio: bool,
) {
    stop_segment_blocking(app, false);

    let (tx, rx) = std::sync::mpsc::sync_channel::<LiveAudioFrame>(LIVE_TAP_CAPACITY);
    let tap = app.state::<LiveAudioTap>().inner().clone();
    let tap_gen = tap.attach(tx);
    let stop = Arc::new(StopSignal::new());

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
                spec,
                model_dir,
                system_audio,
                rx,
                worker_tap,
                tap_gen,
                worker_stop,
            );
        }) {
        Ok(join) => {
            let controller = app.state::<TsttLiveController>();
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

fn stop_segment_blocking(app: &tauri::AppHandle, flush: bool) {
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
    worker.stop.request_stop(flush);
    let timeout = if flush {
        FLUSH_JOIN_TIMEOUT
    } else {
        CANCEL_JOIN_TIMEOUT
    };
    if worker.stop.wait_done(timeout) {
        if let Some(join) = worker.join.take() {
            let _ = join.join();
        }
    }
}

/// Stops the live `tstt` worker off the async runtime thread with a bounded wait.
pub async fn stop_segment(app: &tauri::AppHandle, flush: bool) {
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || stop_segment_blocking(&handle, flush))
        .await;
}

/// Best-effort bounded cleanup on application exit.
pub fn stop_on_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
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
    worker.stop.request_stop(false);
    if worker.stop.wait_done(CANCEL_JOIN_TIMEOUT) {
        if let Some(join) = worker.join.take() {
            let _ = join.join();
        }
    }
}
