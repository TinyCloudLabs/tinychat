//! Bridges anarlog's live transcription stream into `LiveTranscriptStore` and pushes
//! debounced-by-change delta and snapshot events to the `"main"` webview.

use anlg_transcription_core::listener::TranscriptionMode;
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_transcription::{CaptureDataEvent, CaptureLifecycleEvent, DegradedError};

use crate::live_transcript_state::{
    LIVE_TRANSCRIPT_EVENT, LiveStatus, LiveTranscriptEvent, LiveTranscriptSnapshot,
    LiveTranscriptState, RawPartialWord, RawSegmentUpsert, RawSegmentWord,
};

const LIFECYCLE_EVENT: &str = "plugin:transcription:capture-lifecycle-event";
const DATA_EVENT: &str = "plugin:transcription:capture-data-event";
const APPLE_SPEECH_NOT_READY_REASON: &str = "Enable Apple Speech in Capture settings for live transcripts. Your recording still transcribes when you stop.";
const LIVE_UNAVAILABLE_REASON: &str = "Live transcripts are unavailable on this device. Your recording still transcribes when you stop.";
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
            provider_label: None,
            initial_status: LiveStatus::Unavailable,
            unavailable_reason: reason,
        }
    }
}

fn apple_speech_config() -> LiveCaptureConfig {
    LiveCaptureConfig {
        mode: TranscriptionMode::Live,
        model: crate::local::APPLE_SPEECH_MODEL_ID.to_string(),
        base_url: anlg_transcribe_speechanalyzer::LOCAL_BASE_URL.to_string(),
        provider_label: Some("Apple Speech".to_string()),
        initial_status: LiveStatus::Starting,
        unavailable_reason: None,
    }
}

/// Chooses the live transcription backend for the active recording segment without changing
/// the user's selected post-stop transcription model.
pub async fn resolve_live_capture(app: &tauri::AppHandle) -> LiveCaptureConfig {
    match super::extras::apple_speech_status(app).await {
        Some(true) => apple_speech_config(),
        Some(false) => LiveCaptureConfig::batch_only(Some(APPLE_SPEECH_NOT_READY_REASON.into())),
        None => LiveCaptureConfig::batch_only(Some(LIVE_UNAVAILABLE_REASON.into())),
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
        cfg.provider_label.clone(),
        cfg.initial_status,
        cfg.unavailable_reason.clone(),
    );
    emit_event(app, event);
}

pub async fn pause_segment(app: &tauri::AppHandle) {
    let event = {
        let store = app.state::<LiveTranscriptStore>();
        store.state.lock().pause_segment()
    };
    emit_event(app, event);
}

pub async fn finish_recording(app: &tauri::AppHandle) {
    let event = {
        let store = app.state::<LiveTranscriptStore>();
        store.state.lock().finish_recording()
    };
    emit_event(app, event);
}

pub async fn clear(app: &tauri::AppHandle) {
    let event = {
        let store = app.state::<LiveTranscriptStore>();
        store.state.lock().clear()
    };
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
    fn apple_speech_not_ready_reason_names_capture_settings() {
        assert_eq!(
            APPLE_SPEECH_NOT_READY_REASON,
            "Enable Apple Speech in Capture settings for live transcripts. Your recording still transcribes when you stop."
        );
        assert_eq!(
            LIVE_UNAVAILABLE_REASON,
            "Live transcripts are unavailable on this device. Your recording still transcribes when you stop."
        );
    }
}
