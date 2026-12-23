//! Bridges anarlog's live transcription stream into `LiveTranscriptStore` and pushes
//! debounced-by-change delta and snapshot events to the `"main"` webview.

use anlg_transcription_core::listener::TranscriptionMode;
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_transcription::{CaptureDataEvent, CaptureLifecycleEvent, DegradedError};

use crate::live_transcript_state::{
    choose_live_backend, LiveBackendChoice, LiveDriver, LIVE_TRANSCRIPT_EVENT,
    LIVE_UNAVAILABLE_REASON, LiveStatus, LiveTranscriptEvent, LiveTranscriptSnapshot,
    LiveTranscriptState, RawPartialWord, RawSegmentUpsert, RawSegmentWord,
};
use super::tstt_live::LiveTarget;

const LIFECYCLE_EVENT: &str = "plugin:transcription:capture-lifecycle-event";
const DATA_EVENT: &str = "plugin:transcription:capture-data-event";
const DEGRADED_REASON: &str = "Live transcript is off for now. Full transcript runs when you stop.";

#[derive(Default)]
pub struct LiveTranscriptStore {
    pub state: parking_lot::Mutex<LiveTranscriptState>,
}

#[derive(Debug, Clone)]
pub struct LiveCaptureConfig {
    pub mode: TranscriptionMode,
    pub model: String,
    pub base_url: String,
    pub driver: LiveDriver,
    pub tstt_target: Option<LiveTarget>,
    pub provider_label: Option<String>,
    pub initial_status: LiveStatus,
    pub unavailable_reason: Option<String>,
}

impl LiveCaptureConfig {
    pub fn batch_only(reason: Option<String>) -> Self {
        Self {
            mode: TranscriptionMode::Batch,
            model: String::new(),
            base_url: String::new(),
            driver: LiveDriver::None,
            tstt_target: None,
            provider_label: None,
            initial_status: LiveStatus::Unavailable,
            unavailable_reason: reason,
        }
    }
}

fn tstt_capture_config(target: LiveTarget) -> LiveCaptureConfig {
    LiveCaptureConfig {
        mode: TranscriptionMode::Batch,
        model: String::new(),
        base_url: String::new(),
        driver: LiveDriver::Tstt,
        provider_label: Some(target.spec.label.to_string()),
        tstt_target: Some(target),
        initial_status: LiveStatus::Starting,
        unavailable_reason: None,
    }
}

fn apple_speech_config() -> LiveCaptureConfig {
    LiveCaptureConfig {
        mode: TranscriptionMode::Live,
        model: crate::local::APPLE_SPEECH_MODEL_ID.to_string(),
        base_url: anlg_transcribe_speechanalyzer::LOCAL_BASE_URL.to_string(),
        driver: LiveDriver::Anarlog,
        tstt_target: None,
        provider_label: Some("Apple Speech".to_string()),
        initial_status: LiveStatus::Starting,
        unavailable_reason: None,
    }
}

/// Chooses the live transcription backend for the active recording segment without changing
/// the user's selected post-stop transcription model.
pub async fn resolve_live_capture(app: &tauri::AppHandle) -> LiveCaptureConfig {
    let availability = super::extras::live_model_availability(app).await;
    match choose_live_backend(&availability) {
        LiveBackendChoice::Tstt {
            model_id,
            gentle_partials,
        } => {
            if let Some(spec) = crate::tstt_models::spec(&model_id) {
                if let Some(model_dir) = super::extras::tstt_model_dir(app, spec) {
                    return tstt_capture_config(LiveTarget {
                        spec,
                        model_dir,
                        gentle_partials,
                    });
                }
            }
            if availability.apple_speech_ready {
                apple_speech_config()
            } else {
                LiveCaptureConfig::batch_only(Some(LIVE_UNAVAILABLE_REASON.into()))
            }
        }
        LiveBackendChoice::AppleSpeech => apple_speech_config(),
        LiveBackendChoice::Unavailable { reason } => LiveCaptureConfig::batch_only(Some(reason)),
    }
}

fn describe_degraded(_err: &DegradedError) -> String {
    DEGRADED_REASON.to_string()
}

fn emit_event(app: &tauri::AppHandle, event: LiveTranscriptEvent) {
    let _ = app.emit_to("main", LIVE_TRANSCRIPT_EVENT, event);
}

pub fn begin_recording(
    app: &tauri::AppHandle,
    recording_id: &str,
    segment_id: &str,
    cfg: &LiveCaptureConfig,
) {
    let store = app.state::<LiveTranscriptStore>();
    let event = store.state.lock().begin_recording(
        recording_id.to_owned(),
        segment_id.to_owned(),
        cfg.driver,
        cfg.provider_label.clone(),
        cfg.initial_status,
        cfg.unavailable_reason.clone(),
    );
    emit_event(app, event);
}

pub fn resume_segment(
    app: &tauri::AppHandle,
    segment_id: &str,
    offset_ms: u64,
    cfg: &LiveCaptureConfig,
) {
    let store = app.state::<LiveTranscriptStore>();
    let event = store.state.lock().resume_segment(
        segment_id.to_owned(),
        offset_ms,
        cfg.driver,
        cfg.provider_label.clone(),
        cfg.initial_status,
        cfg.unavailable_reason.clone(),
    );
    emit_event(app, event);
}

pub fn mark_tstt_live(app: &tauri::AppHandle, session_id: &str) {
    let maybe_event = app
        .state::<LiveTranscriptStore>()
        .state
        .lock()
        .mark_tstt_live(session_id);
    if let Some(event) = maybe_event {
        emit_event(app, event);
    }
}

pub fn mark_tstt_degraded(app: &tauri::AppHandle, session_id: &str, reason: String) {
    let maybe_event = app
        .state::<LiveTranscriptStore>()
        .state
        .lock()
        .mark_tstt_degraded(session_id, reason);
    if let Some(event) = maybe_event {
        emit_event(app, event);
    }
}

pub fn push_tstt_segment(app: &tauri::AppHandle, session_id: &str, piece: RawSegmentUpsert) {
    let maybe_event = app
        .state::<LiveTranscriptStore>()
        .state
        .lock()
        .apply_segment_delta(session_id, vec![piece], Vec::new());
    if let Some(event) = maybe_event {
        emit_event(app, event);
    }
}

/// Pushes a finished piece of a sentence that goes on, with the live words after it.
pub fn push_tstt_split(
    app: &tauri::AppHandle,
    session_id: &str,
    piece: RawSegmentUpsert,
    live_words: Vec<RawPartialWord>,
) {
    let maybe_event = app
        .state::<LiveTranscriptStore>()
        .state
        .lock()
        .apply_split(session_id, piece, live_words);
    if let Some(event) = maybe_event {
        emit_event(app, event);
    }
}

pub fn push_tstt_partials(
    app: &tauri::AppHandle,
    session_id: &str,
    words: Vec<RawPartialWord>,
) {
    let maybe_event = app
        .state::<LiveTranscriptStore>()
        .state
        .lock()
        .apply_partials(session_id, words);
    if let Some(event) = maybe_event {
        emit_event(app, event);
    }
}

pub async fn pause_segment(app: &tauri::AppHandle) {
    let store = app.state::<LiveTranscriptStore>();
    let event = store.state.lock().pause_segment();
    emit_event(app, event);
}

pub async fn finish_recording(app: &tauri::AppHandle) {
    let store = app.state::<LiveTranscriptStore>();
    let event = store.state.lock().finish_recording();
    emit_event(app, event);
}

pub async fn clear(app: &tauri::AppHandle) {
    let store = app.state::<LiveTranscriptStore>();
    let event = store.state.lock().clear();
    emit_event(app, event);
}

pub fn install(app: &tauri::AppHandle) {
    let lifecycle_handle = app.clone();
    app.listen_any(LIFECYCLE_EVENT, move |event| {
        let Ok(CaptureLifecycleEvent::Started {
            session_id,
            requested_live_transcription,
            live_transcription_active,
            degraded,
        }) = serde_json::from_str::<CaptureLifecycleEvent>(event.payload())
        else {
            return;
        };

        let degraded_message = degraded.as_ref().map(describe_degraded);
        let maybe_event = {
            let store = lifecycle_handle.state::<LiveTranscriptStore>();
            let mut state = store.state.lock();
            state.apply_lifecycle_started(
                &session_id,
                requested_live_transcription,
                live_transcription_active,
                degraded_message,
            )
        };
        if let Some(event) = maybe_event {
            emit_event(&lifecycle_handle, event);
        }
    });

    let data_handle = app.clone();
    app.listen_any(DATA_EVENT, move |event| {
        let Ok(parsed) = serde_json::from_str::<CaptureDataEvent>(event.payload()) else {
            return;
        };

        let maybe_event = match parsed {
            CaptureDataEvent::TranscriptSegmentDelta { session_id, delta } => {
                let upserts = delta
                    .upserts
                    .into_iter()
                    .map(|seg| RawSegmentUpsert {
                        id: seg.id,
                        channel: seg.key.channel as i32,
                        start_ms: seg.start_ms,
                        end_ms: seg.end_ms,
                        text: seg.text,
                        words: seg
                            .words
                            .into_iter()
                            .map(|word| RawSegmentWord {
                                id: word.id,
                                text: word.text,
                                start_ms: word.start_ms,
                                end_ms: word.end_ms,
                                is_final: word.is_final,
                            })
                            .collect(),
                    })
                    .collect();
                let store = data_handle.state::<LiveTranscriptStore>();
                let mut state = store.state.lock();
                if state.driver() == LiveDriver::Tstt {
                    return;
                }
                state.apply_segment_delta(&session_id, upserts, delta.removed_ids)
            }
            CaptureDataEvent::TranscriptDelta { session_id, delta } => {
                let words = delta
                    .partials
                    .into_iter()
                    .map(|word| RawPartialWord {
                        channel: word.channel,
                        start_ms: word.start_ms,
                        end_ms: word.end_ms,
                        text: word.text,
                    })
                    .collect();
                let store = data_handle.state::<LiveTranscriptStore>();
                let mut state = store.state.lock();
                if state.driver() == LiveDriver::Tstt {
                    return;
                }
                state.apply_partials(&session_id, words)
            }
            CaptureDataEvent::AudioAmplitude { .. } | CaptureDataEvent::MicMuted { .. } => None,
        };

        if let Some(event) = maybe_event {
            emit_event(&data_handle, event);
        }
    });
}

#[tauri::command]
pub async fn recorder_live_transcript(
    app: tauri::AppHandle,
) -> Result<LiveTranscriptSnapshot, String> {
    super::ensure(&app);
    Ok(app.state::<LiveTranscriptStore>().state.lock().snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describe_degraded_returns_plain_local_copy_for_every_error() {
        let cases = [
            DegradedError::AuthenticationFailed {
                provider: "apple-speech".into(),
            },
            DegradedError::ConnectionTimeout,
            DegradedError::UpstreamUnavailable {
                message: "down".into(),
            },
            DegradedError::ProviderConfiguration {
                provider: "whisper".into(),
                message: "bad".into(),
            },
            DegradedError::StreamError {
                message: "eof".into(),
            },
        ];
        for err in cases {
            let msg = describe_degraded(&err);
            assert_eq!(msg, DEGRADED_REASON);
            assert!(!msg.to_lowercase().contains("authenticate"));
        }
    }

    #[test]
    fn the_chosen_backend_reaches_the_worker_unchanged() {
        for gentle_partials in [false, true] {
            let config = tstt_capture_config(LiveTarget {
                spec: &crate::tstt_models::NANO,
                model_dir: "models/tstt/nano".into(),
                gentle_partials,
            });
            assert_eq!(config.driver, LiveDriver::Tstt);
            assert_eq!(config.provider_label.as_deref(), Some(crate::tstt_models::NANO.label));
            let target = config.tstt_target.expect("a local model");
            assert_eq!(target.gentle_partials, gentle_partials);
        }
        assert!(apple_speech_config().tstt_target.is_none());
    }
}
