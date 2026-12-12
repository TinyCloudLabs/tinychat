//! Bridges anarlog's live transcription stream into `LiveTranscriptStore` and pushes
//! debounced-by-change delta and snapshot events to the `"main"` webview.

use std::time::Duration;

use anlg_transcription_core::listener::TranscriptionMode;
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_local_stt::{LocalModel, LocalSttPluginExt, ServerType, WhisperModel};
use tauri_plugin_transcription::{CaptureDataEvent, CaptureLifecycleEvent, DegradedError};

use crate::live_transcript_state::{
    LIVE_TRANSCRIPT_EVENT, LiveStatus, LiveTranscriptEvent, LiveTranscriptSnapshot,
    LiveTranscriptState, RawPartialWord, RawSegmentUpsert, RawSegmentWord,
    should_stop_live_whisper_on_finish,
};

const SERVER_START_TIMEOUT: Duration = Duration::from_secs(6);
const SERVER_STOP_TIMEOUT: Duration = Duration::from_secs(3);
const LIFECYCLE_EVENT: &str = "plugin:transcription:capture-lifecycle-event";
const DATA_EVENT: &str = "plugin:transcription:capture-data-event";
const MISSING_LOCAL_MODEL_REASON: &str = "Download a local speech model in Capture settings for live transcripts. Your recording still transcribes when you stop.";
const DEGRADED_REASON: &str = "Live transcript is off for now. Full transcript runs when you stop.";

#[derive(Default)]
pub struct LiveTranscriptStore {
    pub state: parking_lot::Mutex<LiveTranscriptState>,
    active_whisper_model: parking_lot::Mutex<Option<String>>,
}

#[derive(Debug, Clone)]
pub struct LiveCaptureConfig {
    pub mode: TranscriptionMode,
    pub model: String,
    pub base_url: String,
    pub provider_label: Option<String>,
    pub initial_status: LiveStatus,
    pub unavailable_reason: Option<String>,
    pub whisper_model_started: Option<String>,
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
            whisper_model_started: None,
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
        whisper_model_started: None,
    }
}

async fn stop_internal_whisper(app: &tauri::AppHandle) {
    match tokio::time::timeout(
        SERVER_STOP_TIMEOUT,
        app.local_stt().stop_server(Some(ServerType::Internal)),
    )
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                %error,
                "Could not stop the live Whisper server"
            );
        }
        Err(_) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                "Timed out stopping the live Whisper server"
            );
        }
    }
}

pub async fn release_unattached_whisper(app: &tauri::AppHandle, cfg: &LiveCaptureConfig) {
    if cfg.whisper_model_started.is_some() {
        stop_internal_whisper(app).await;
    }
}

async fn try_start_whisper_live(
    app: &tauri::AppHandle,
    id: &str,
    whisper_model: WhisperModel,
) -> Result<LiveCaptureConfig, String> {
    let model = LocalModel::Whisper(whisper_model);
    let label = tauri_plugin_local_stt::stt_model_info(&model).display_name;
    let raw_url =
        tokio::time::timeout(SERVER_START_TIMEOUT, app.local_stt().start_server(model))
            .await
            .map_err(|_| "Timed out starting the local speech model.".to_string())?
            .map_err(|e| e.to_string())?;
    let Some(base_url) = crate::local_url::trusted_whisper_url(&raw_url) else {
        stop_internal_whisper(app).await;
        return Err("The local speech server did not bind to loopback.".to_string());
    };
    Ok(LiveCaptureConfig {
        mode: TranscriptionMode::Live,
        model: id.to_string(),
        base_url,
        provider_label: Some(label),
        initial_status: LiveStatus::Starting,
        unavailable_reason: None,
        whisper_model_started: Some(id.to_string()),
    })
}

async fn find_whisper_live_fallback(app: &tauri::AppHandle) -> LiveCaptureConfig {
    for id in super::extras::WHISPER_MODEL_IDS {
        let Ok(whisper_model) = super::extras::parse_whisper_model(id) else {
            continue;
        };
        if !app
            .local_stt()
            .is_model_downloaded(&LocalModel::Whisper(whisper_model.clone()))
            .await
            .unwrap_or(false)
        {
            continue;
        }
        return match try_start_whisper_live(app, id, whisper_model).await {
            Ok(config) => config,
            Err(_) => LiveCaptureConfig::batch_only(Some(
                "Could not start the local speech model. Full transcript runs when you stop."
                    .into(),
            )),
        };
    }
    LiveCaptureConfig::batch_only(Some(MISSING_LOCAL_MODEL_REASON.into()))
}

/// Chooses the best live transcription backend for the active recording segment without changing
/// the user's selected post-stop transcription model.
pub async fn resolve_live_capture(app: &tauri::AppHandle) -> LiveCaptureConfig {
    let selected = super::extras::selected_model_id(app).await.ok().flatten();

    if selected.as_deref() == Some(crate::local::APPLE_SPEECH_MODEL_ID)
        && super::extras::apple_speech_ready(app).await
    {
        return apple_speech_config();
    }

    if let Some(id) = selected.as_deref() {
        if let Ok(whisper_model) = super::extras::parse_whisper_model(id) {
            if app
                .local_stt()
                .is_model_downloaded(&LocalModel::Whisper(whisper_model.clone()))
                .await
                .unwrap_or(false)
            {
                return match try_start_whisper_live(app, id, whisper_model).await {
                    Ok(config) => config,
                    Err(_) => LiveCaptureConfig::batch_only(Some(
                        "Could not start the local speech model. Full transcript runs when you stop."
                            .into(),
                    )),
                };
            }
        }
    }

    if super::extras::apple_speech_ready(app).await {
        return apple_speech_config();
    }

    find_whisper_live_fallback(app).await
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
    *store.active_whisper_model.lock() = cfg.whisper_model_started.clone();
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
    *store.active_whisper_model.lock() = cfg.whisper_model_started.clone();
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
    let (event, started_whisper) = {
        let store = app.state::<LiveTranscriptStore>();
        let started = store.active_whisper_model.lock().take();
        let event = store.state.lock().pause_segment();
        (event, started)
    };
    emit_event(app, event);
    if started_whisper.is_some() {
        stop_internal_whisper(app).await;
    }
}

pub async fn finish_recording(app: &tauri::AppHandle) {
    let (event, started_whisper) = {
        let store = app.state::<LiveTranscriptStore>();
        let started = store.active_whisper_model.lock().take();
        let event = store.state.lock().finish_recording();
        (event, started)
    };
    emit_event(app, event);
    if let Some(live_model) = started_whisper {
        let selected = super::extras::selected_model_id(app).await.ok().flatten();
        if should_stop_live_whisper_on_finish(selected.as_deref(), &live_model) {
            stop_internal_whisper(app).await;
        }
    }
}

pub async fn clear(app: &tauri::AppHandle) {
    let (event, started_whisper) = {
        let store = app.state::<LiveTranscriptStore>();
        let started = store.active_whisper_model.lock().take();
        let event = store.state.lock().clear();
        (event, started)
    };
    emit_event(app, event);
    if started_whisper.is_some() {
        stop_internal_whisper(app).await;
    }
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
    fn missing_local_model_reason_names_capture_settings() {
        assert_eq!(
            MISSING_LOCAL_MODEL_REASON,
            "Download a local speech model in Capture settings for live transcripts. Your recording still transcribes when you stop."
        );
    }
}
