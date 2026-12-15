//! Native persistence and model commands for DesktopCaptureExtras (D4).
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_local_stt::{
    AppleSpeechModel, LocalModel, LocalSttPluginExt, SoniqoModel, WhisperModel,
};
use tauri_plugin_settings::SettingsPluginExt;

const PROGRESS_EVENT: &str = "exo://recorder-model-progress";
const UPSTREAM_PROGRESS_EVENT: &str = "plugin:local-stt:download-progress-payload";
const MODEL_SELECTION_EVENT: &str = "exo://recorder-model-selection";
pub(crate) const WHISPER_MODEL_IDS: [&str; 7] = MODEL_IDS;
const MODEL_IDS: [&str; 7] = [
    "QuantizedTinyEn",
    "QuantizedTiny",
    "QuantizedBaseEn",
    "QuantizedBase",
    "QuantizedSmallEn",
    "QuantizedSmall",
    "QuantizedLargeTurbo",
];
const APPLE_SPEECH_MODEL_ID: &str = crate::local::APPLE_SPEECH_MODEL_ID;
const APPLE_SPEECH_LABEL: &str = "Apple Speech";
/// Parakeet TDT v3, run in this process by the plugin's Soniqo runtime (speech-swift, Core ML).
/// An option next to the Whisper models; `recorder_local_stt_start` transcribes with it.
const PARAKEET_MODEL_ID: &str = "soniqo-parakeet-batch";
const PARAKEET_LABEL: &str = "Parakeet TDT 0.6B v3";
/// What the Soniqo bridge fetches from Hugging Face before it reports the model ready: the
/// model files (640,656,886 bytes) and the speaker-diarization bundle its loader also requires
/// (33,699,183 bytes), as the two repositories list them on 2026-11-20. The plugin's figure
/// (632 MiB) leaves the diarization bundle out.
const PARAKEET_DOWNLOAD_BYTES: u64 = 674_356_069;
/// Cohere Transcribe 2.0, run by the `exo-cohere-asr` helper (src/local.rs). Nano is listed before
/// Parakeet, 2.0 after it; each only on a Mac that runs it (src/cohere_models.rs).
const COHERE_NANO_MODEL_ID: &str = crate::cohere_models::NANO_ID;
const COHERE_2B_MODEL_ID: &str = crate::cohere_models::TWO_B_ID;

#[derive(Default)]
pub struct ExtrasState {
    pub settings_lock: tokio::sync::Mutex<()>,
    pub progress: Mutex<HashMap<String, Progress>>,
    pub failures: Mutex<HashMap<String, String>>,
    pub watching: Mutex<HashSet<String>>,
    /// Cohere models being downloaded: one download per model at a time.
    pub cohere_downloads: Mutex<HashSet<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    #[serde(default)]
    selected_model: Option<String>,
    #[serde(default)]
    microphone: Option<String>,
    // The original beta key (`systemAudio`) defaulted off. Start the new
    // recorder at on for existing users, then honor choices saved under V2.
    #[serde(rename = "systemAudioV2", default = "default_system_audio")]
    system_audio: bool,
    #[serde(default)]
    system_audio_consent: bool,
    // "Offer to record when a call starts" (src/call_prompt.rs). On unless turned off.
    #[serde(default = "default_call_prompt")]
    call_prompt: bool,
}

fn default_system_audio() -> bool {
    true
}

fn default_call_prompt() -> bool {
    true
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            selected_model: None,
            microphone: None,
            system_audio: true,
            system_audio_consent: false,
            call_prompt: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    id: String,
    label: String,
    size_bytes: u64,
    downloaded: bool,
    selected: bool,
    downloading: bool,
    progress: Option<f32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    id: String,
    fraction: f32,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn report_progress(app: &tauri::AppHandle, progress: Progress) {
    let state = app.state::<ExtrasState>();
    let mut current = state.progress.lock().unwrap();
    if !accept_progress(current.get(&progress.id), &progress) {
        return;
    }
    current.insert(progress.id.clone(), progress.clone());
    drop(current);
    let _ = app.emit(PROGRESS_EVENT, progress);
}

fn accept_progress(previous: Option<&Progress>, _next: &Progress) -> bool {
    !previous.is_some_and(|previous| previous.status != "downloading")
}

fn polled_terminal(
    downloaded: bool,
    downloading: bool,
    inactive_polls: u8,
) -> Option<&'static str> {
    if downloaded {
        Some("done")
    } else if !downloading && inactive_polls >= 1 {
        Some("error")
    } else {
        None
    }
}

fn watch_download(app: tauri::AppHandle, id: String) {
    if !app
        .state::<ExtrasState>()
        .watching
        .lock()
        .unwrap()
        .insert(id.clone())
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let model = parse_recorder_model(&id);
        let mut inactive = 0;
        // Downloads started by local transcription can outlive the recorder
        // window. Keep watching until the shared task really terminates.
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if app
                .state::<ExtrasState>()
                .progress
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|p| p.status != "downloading")
            {
                break;
            }
            let result = match &model {
                Ok(model) => {
                    let downloaded = app.local_stt().is_model_downloaded(model).await;
                    let downloading = app.local_stt().is_model_downloading(model).await;
                    match (downloaded, downloading) {
                        (Ok(true), _) => Some(("done", None)),
                        (Ok(false), Ok(downloading)) => {
                            let terminal = polled_terminal(false, downloading, inactive);
                            inactive = if downloading { 0 } else { inactive + 1 };
                            terminal.map(|status| {
                                (status, Some("model_download_cancelled".to_string()))
                            })
                        }
                        (Err(error), _) | (_, Err(error)) => {
                            Some(("error", Some(error.to_string())))
                        }
                    }
                }
                Err(error) => Some(("error", Some(error.clone()))),
            };
            if let Some((status, error)) = result {
                let fraction = app
                    .state::<ExtrasState>()
                    .progress
                    .lock()
                    .unwrap()
                    .get(&id)
                    .map(|p| p.fraction)
                    .unwrap_or(0.0);
                report_progress(
                    &app,
                    Progress {
                        id: id.clone(),
                        fraction: if status == "done" { 1.0 } else { fraction },
                        status,
                        error,
                    },
                );
                break;
            }
        }
        app.state::<ExtrasState>()
            .watching
            .lock()
            .unwrap()
            .remove(&id);
    });
}

pub(crate) fn parse_whisper_model(id: &str) -> Result<WhisperModel, String> {
    if !MODEL_IDS.contains(&id) {
        return Err("unsupported_model".into());
    }
    serde_json::from_value(serde_json::Value::String(id.into()))
        .map_err(|_| "unsupported_model".to_string())
}

fn parse_model(id: &str) -> Result<LocalModel, String> {
    parse_whisper_model(id).map(LocalModel::Whisper)
}

/// Models whose download lifecycle emits `UPSTREAM_PROGRESS_EVENT`.
fn is_upstream_download_model(id: &str) -> bool {
    MODEL_IDS.contains(&id) || id == PARAKEET_MODEL_ID
}

/// Whether the recorder offers this model: Apple Speech, Cohere, Parakeet, or a Whisper model.
#[cfg(test)]
fn is_recorder_model(id: &str) -> bool {
    is_upstream_download_model(id)
        || id == APPLE_SPEECH_MODEL_ID
        || crate::cohere_models::is_cohere_model(id)
}

/// Models listed only on a Mac that runs them: a stored choice of one that is not listed falls
/// back to a downloaded model.
fn is_gated_model(id: &str) -> bool {
    id == APPLE_SPEECH_MODEL_ID || crate::cohere_models::is_cohere_model(id)
}

/// `parse_model` for Apple Speech, Whisper models, and Parakeet.
fn parse_recorder_model(id: &str) -> Result<LocalModel, String> {
    if id == APPLE_SPEECH_MODEL_ID {
        return Ok(LocalModel::AppleSpeech(AppleSpeechModel::Default));
    }
    if id == PARAKEET_MODEL_ID {
        return Ok(LocalModel::Soniqo(SoniqoModel::ParakeetBatch));
    }
    parse_model(id)
}

async fn preferences<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Preferences, String> {
    let value = app.settings().load().await.map_err(|e| e.to_string())?;
    parse_preferences(&value)
}

fn parse_preferences(value: &serde_json::Value) -> Result<Preferences, String> {
    serde_json::from_value(
        value
            .get("exo_recorder")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})),
    )
    .map_err(|e| e.to_string())
}

async fn save_preferences(
    app: &tauri::AppHandle,
    change: impl FnOnce(&mut Preferences),
) -> Result<Preferences, String> {
    let state = app.state::<ExtrasState>();
    let _guard = state.settings_lock.lock().await;
    let mut prefs = preferences(app).await?;
    change(&mut prefs);
    app.settings()
        .save(serde_json::json!({ "exo_recorder": prefs }))
        .await
        .map_err(|e| e.to_string())?;
    Ok(prefs)
}

pub async fn microphone(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(preferences(app).await?.microphone)
}

pub async fn set_microphone(app: &tauri::AppHandle, id: Option<String>) -> Result<(), String> {
    save_preferences(app, |prefs| prefs.microphone = id).await?;
    Ok(())
}

pub async fn load_system_audio<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let enabled = effective_system_audio(&preferences(app).await?);
    app.state::<Arc<AtomicBool>>()
        .store(enabled, Ordering::SeqCst);
    Ok(())
}

fn effective_system_audio(prefs: &Preferences) -> bool {
    prefs.system_audio && prefs.system_audio_consent
}

/// Whether to offer to record when a call starts (src/call_prompt.rs).
pub async fn call_prompt<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<bool, String> {
    Ok(preferences(app).await?.call_prompt)
}

pub async fn set_call_prompt(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    super::ensure(app);
    save_preferences(app, |prefs| prefs.call_prompt = enabled).await?;
    Ok(())
}

/// This Mac's audio is on but its consent was never given: a recording started now asks for it
/// in the main window first.
pub async fn system_audio_needs_consent(app: &tauri::AppHandle) -> Result<bool, String> {
    let prefs = preferences(app).await?;
    Ok(needs_system_audio_consent(&prefs))
}

fn needs_system_audio_consent(prefs: &Preferences) -> bool {
    prefs.system_audio && !prefs.system_audio_consent
}

pub fn install(app: &tauri::AppHandle) {
    let handle = app.clone();
    app.listen_any(UPSTREAM_PROGRESS_EVENT, move |event| {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
            return;
        };
        let Some(id) = value["model"].as_str() else {
            return;
        };
        if !is_upstream_download_model(id) {
            return;
        }
        if value["status"] == "completed" {
            watch_download(handle.clone(), id.to_string());
            return;
        }
        let fraction = value["status"]
            .get("downloading")
            .and_then(serde_json::Value::as_f64)
            .map(|percent| (percent / 100.0).clamp(0.0, 1.0) as f32);
        if let Some(fraction) = fraction {
            // A shared local-transcription download may start without calling
            // recorder_models_download. Its first event can already be > 0%.
            if !handle
                .state::<ExtrasState>()
                .watching
                .lock()
                .unwrap()
                .contains(id)
            {
                let state = handle.state::<ExtrasState>();
                let mut current = state.progress.lock().unwrap();
                if current.get(id).is_some_and(|p| p.status != "downloading") {
                    current.remove(id);
                }
            }
            report_progress(
                &handle,
                Progress {
                    id: id.into(),
                    fraction,
                    status: "downloading",
                    error: None,
                },
            );
            watch_download(handle.clone(), id.to_string());
        } else if let Some(error) = value["status"]
            .get("failed")
            .and_then(serde_json::Value::as_str)
        {
            handle
                .state::<ExtrasState>()
                .failures
                .lock()
                .unwrap()
                .insert(id.into(), error.into());
            let fraction = handle
                .state::<ExtrasState>()
                .progress
                .lock()
                .unwrap()
                .get(id)
                .map(|p| p.fraction)
                .unwrap_or(0.0);
            report_progress(
                &handle,
                Progress {
                    id: id.into(),
                    fraction,
                    status: "error",
                    error: Some(error.into()),
                },
            );
        }
    });
}

fn active_progress(app: &tauri::AppHandle, id: &str) -> Option<f32> {
    app.state::<ExtrasState>()
        .progress
        .lock()
        .unwrap()
        .get(id)
        .filter(|p| p.status == "downloading")
        .map(|p| p.fraction)
}

fn clear_stale_progress(app: &tauri::AppHandle, id: &str) {
    let state = app.state::<ExtrasState>();
    let mut progress = state.progress.lock().unwrap();
    if progress.get(id).is_some_and(|p| p.status != "downloading") {
        progress.remove(id);
    }
}

fn effective_selected(stored: Option<&str>, rows: &[ModelRow]) -> Option<String> {
    match stored {
        None => rows
            .iter()
            .find(|row| row.id == COHERE_NANO_MODEL_ID)
            .or_else(|| {
                rows.iter()
                    .find(|row| row.id == APPLE_SPEECH_MODEL_ID && row.downloaded)
            })
            .map(|row| row.id.clone()),
        Some(gated) if is_gated_model(gated) => {
            if rows.iter().any(|row| row.id == gated) {
                Some(gated.to_string())
            } else {
                rows.iter()
                    .find(|row| row.downloaded)
                    .map(|row| row.id.clone())
            }
        }
        Some(other) => Some(other.to_string()),
    }
}

#[tauri::command]
pub async fn recorder_models_list(app: tauri::AppHandle) -> Result<Vec<ModelRow>, String> {
    super::ensure(&app);
    let stored = preferences(&app).await?.selected_model;
    let mut rows = Vec::new();
    if let Some(row) = cohere_row(&app, &crate::cohere_models::NANO) {
        rows.push(row);
    }
    if let Some(row) = apple_speech_row(&app).await {
        rows.push(row);
    }
    if let Some(row) = parakeet_row(&app).await {
        rows.push(row);
    }
    if let Some(row) = cohere_row(&app, &crate::cohere_models::TWO_B) {
        rows.push(row);
    }
    for id in MODEL_IDS {
        let model = parse_model(id)?;
        let info = tauri_plugin_local_stt::stt_model_info(&model);
        let downloaded = app
            .local_stt()
            .is_model_downloaded(&model)
            .await
            .map_err(|e| e.to_string())?;
        let downloading = !downloaded
            && app
                .local_stt()
                .is_model_downloading(&model)
                .await
                .map_err(|e| e.to_string())?;
        let progress = if downloading {
            active_progress(&app, id)
        } else {
            None
        };
        rows.push(ModelRow {
            id: id.into(),
            label: info.display_name,
            size_bytes: info.size_bytes.unwrap_or(0),
            downloaded,
            selected: false,
            downloading,
            progress,
        });
    }
    let selected = effective_selected(stored.as_deref(), &rows);
    for row in &mut rows {
        row.selected = selected.as_deref() == Some(row.id.as_str());
    }
    Ok(rows)
}

/// Built-in macOS 26+ Apple Speech row, ordered first when available for an English locale in
/// System Settings. Hidden when unsupported so invalid states remain unrepresentable.
async fn apple_speech_row(app: &tauri::AppHandle) -> Option<ModelRow> {
    let locale = match crate::local::resolve_apple_speech_locale().await {
        Ok(Some(locale)) => locale,
        Ok(None) => return None,
        Err(error) => {
            tracing::warn!(target: "exo_dev::whisper", operation = "models_list",
                model = APPLE_SPEECH_MODEL_ID, error = %error);
            return None;
        }
    };
    let state = match crate::local::apple_speech_download_state(locale).await {
        Ok(state) => state,
        Err(error) => {
            tracing::warn!(target: "exo_dev::whisper", operation = "models_list",
                model = APPLE_SPEECH_MODEL_ID, error = %error);
            return None;
        }
    };
    if state.status == "error" {
        tracing::warn!(target: "exo_dev::whisper", operation = "models_list",
            model = APPLE_SPEECH_MODEL_ID, error = %state.error.as_deref().unwrap_or("unavailable"));
        return None;
    }
    let downloaded = state.status == "ready";
    let downloading = !downloaded && state.status == "downloading";
    let progress = if downloading {
        active_progress(app, APPLE_SPEECH_MODEL_ID).or_else(|| {
            state
                .progress_percent
                .map(|pct| (f32::from(pct) / 100.0).clamp(0.0, 1.0))
        })
    } else {
        None
    };
    Some(ModelRow {
        id: APPLE_SPEECH_MODEL_ID.into(),
        label: APPLE_SPEECH_LABEL.into(),
        size_bytes: 0,
        downloaded,
        selected: false,
        downloading,
        progress,
    })
}

pub(crate) async fn apple_speech_ready(app: &tauri::AppHandle) -> bool {
    apple_speech_row(app).await.is_some_and(|row| row.downloaded)
}

/// The Parakeet row, before the Whisper rows. When the Soniqo bridge cannot say whether the model
/// is on disk, the row is left out and the remaining rows are still listed.
async fn parakeet_row(app: &tauri::AppHandle) -> Option<ModelRow> {
    let model = LocalModel::Soniqo(SoniqoModel::ParakeetBatch);
    let (downloaded, downloading) = match download_state(app, &model).await {
        Ok(state) => state,
        Err(error) => {
            tracing::warn!(target: "exo_dev::whisper", operation = "models_list",
                model = PARAKEET_MODEL_ID, error = %error);
            return None;
        }
    };
    let progress = if downloading {
        active_progress(app, PARAKEET_MODEL_ID)
    } else {
        None
    };
    Some(ModelRow {
        id: PARAKEET_MODEL_ID.into(),
        label: PARAKEET_LABEL.into(),
        size_bytes: PARAKEET_DOWNLOAD_BYTES,
        downloaded,
        selected: false,
        downloading,
        progress,
    })
}

/// A Cohere row, only on a Mac that runs the model with the helper installed. Downloaded when all
/// five files are there at their pinned sizes; each transcription checks their digests.
fn cohere_row(
    app: &tauri::AppHandle,
    spec: &'static crate::cohere_models::ModelSpec,
) -> Option<ModelRow> {
    if !crate::local::cohere_eligible(app, spec) {
        return None;
    }
    let downloading = app
        .state::<ExtrasState>()
        .cohere_downloads
        .lock()
        .unwrap()
        .contains(spec.id);
    let downloaded = !downloading && cohere_downloaded(app, spec);
    Some(ModelRow {
        id: spec.id.into(),
        label: spec.label.into(),
        size_bytes: spec.total_bytes,
        downloaded,
        selected: false,
        downloading,
        progress: if downloading {
            active_progress(app, spec.id)
        } else {
            None
        },
    })
}

fn cohere_downloaded(app: &tauri::AppHandle, spec: &crate::cohere_models::ModelSpec) -> bool {
    crate::local::cohere_models_root(app)
        .map(|root| {
            crate::cohere_models::is_present(&crate::cohere_models::model_dir(&root, spec), spec)
        })
        .unwrap_or(false)
}

/// The eligible, downloaded Cohere model with this id.
fn cohere_ready(app: &tauri::AppHandle, id: &str) -> bool {
    crate::cohere_models::spec(id).is_some_and(|spec| {
        crate::local::cohere_eligible(app, spec) && cohere_downloaded(app, spec)
    })
}

async fn download_state(
    app: &tauri::AppHandle,
    model: &LocalModel,
) -> Result<(bool, bool), String> {
    let downloaded = app
        .local_stt()
        .is_model_downloaded(model)
        .await
        .map_err(|e| e.to_string())?;
    let downloading = !downloaded
        && app
            .local_stt()
            .is_model_downloading(model)
            .await
            .map_err(|e| e.to_string())?;
    Ok((downloaded, downloading))
}

async fn first_downloaded_fallback(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    if cohere_ready(app, COHERE_NANO_MODEL_ID) {
        return Ok(Some(COHERE_NANO_MODEL_ID.to_string()));
    }
    if parakeet_row(app).await.is_some_and(|row| row.downloaded) {
        return Ok(Some(PARAKEET_MODEL_ID.to_string()));
    }
    if cohere_ready(app, COHERE_2B_MODEL_ID) {
        return Ok(Some(COHERE_2B_MODEL_ID.to_string()));
    }
    for id in MODEL_IDS {
        let model = parse_model(id)?;
        if app
            .local_stt()
            .is_model_downloaded(&model)
            .await
            .map_err(|e| e.to_string())?
        {
            return Ok(Some(id.to_string()));
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn recorder_models_get(app: tauri::AppHandle) -> Result<Option<String>, String> {
    super::ensure(&app);
    selected_model_id(&app).await
}

pub(crate) async fn selected_model_id(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let stored = preferences(app).await?.selected_model;
    match stored.as_deref() {
        None => {
            if crate::local::cohere_eligible(app, &crate::cohere_models::NANO) {
                Ok(Some(COHERE_NANO_MODEL_ID.to_string()))
            } else {
                Ok(apple_speech_row(app)
                    .await
                    .filter(|row| row.downloaded)
                    .map(|row| row.id))
            }
        }
        Some(APPLE_SPEECH_MODEL_ID) => {
            if apple_speech_row(app).await.is_some() {
                Ok(Some(APPLE_SPEECH_MODEL_ID.to_string()))
            } else {
                first_downloaded_fallback(app).await
            }
        }
        Some(id) if crate::cohere_models::is_cohere_model(id) => {
            let spec = crate::cohere_models::spec(id).expect("a Cohere model");
            if crate::local::cohere_eligible(app, spec) {
                Ok(Some(id.to_string()))
            } else {
                first_downloaded_fallback(app).await
            }
        }
        Some(_) => Ok(stored),
    }
}

#[tauri::command]
pub async fn recorder_models_select(app: tauri::AppHandle, id: String) -> Result<(), String> {
    super::ensure(&app);
    if id == APPLE_SPEECH_MODEL_ID {
        let Some(locale) = crate::local::resolve_apple_speech_locale().await? else {
            return Err("unsupported_model".into());
        };
        if crate::local::apple_speech_download_state(locale)
            .await?
            .status
            != "ready"
        {
            return Err("model_not_downloaded".into());
        }
    } else if let Some(spec) = crate::cohere_models::spec(&id) {
        if !crate::local::cohere_eligible(&app, spec) {
            return Err("unsupported_model".into());
        }
        if !cohere_downloaded(&app, spec) {
            return Err("model_not_downloaded".into());
        }
    } else {
        let model = parse_recorder_model(&id)?;
        if !app
            .local_stt()
            .is_model_downloaded(&model)
            .await
            .map_err(|e| e.to_string())?
        {
            return Err("model_not_downloaded".into());
        }
    }
    save_preferences(&app, |prefs| prefs.selected_model = Some(id.clone())).await?;
    let _ = app.emit(MODEL_SELECTION_EVENT, id);
    Ok(())
}

#[tauri::command]
pub async fn recorder_models_progress(app: tauri::AppHandle) -> Vec<Progress> {
    super::ensure(&app);
    app.state::<ExtrasState>()
        .progress
        .lock()
        .unwrap()
        .values()
        .cloned()
        .collect()
}

#[tauri::command]
pub async fn recorder_models_download(app: tauri::AppHandle, id: String) -> Result<(), String> {
    super::ensure(&app);
    let result = if id == APPLE_SPEECH_MODEL_ID {
        download_apple_speech_until_done(app.clone()).await
    } else if let Some(spec) = crate::cohere_models::spec(&id) {
        download_cohere_until_done(app.clone(), spec).await
    } else {
        let model = parse_recorder_model(&id)?;
        download_model_until_done(app.clone(), id.clone(), model).await
    };
    if let Err(error) = &result {
        let fraction = app
            .state::<ExtrasState>()
            .progress
            .lock()
            .unwrap()
            .get(&id)
            .map(|p| p.fraction)
            .unwrap_or(0.0);
        report_progress(
            &app,
            Progress {
                id,
                fraction,
                status: "error",
                error: Some(error.clone()),
            },
        );
    }
    result
}

async fn notify_apple_speech_selection_if_active(app: &tauri::AppHandle) {
    let selected = preferences(app)
        .await
        .ok()
        .and_then(|prefs| prefs.selected_model);
    if selected.is_none() || selected.as_deref() == Some(APPLE_SPEECH_MODEL_ID) {
        let _ = app.emit(MODEL_SELECTION_EVENT, APPLE_SPEECH_MODEL_ID);
    }
}

async fn download_apple_speech_until_done(app: tauri::AppHandle) -> Result<(), String> {
    let locale = crate::local::resolve_apple_speech_locale()
        .await?
        .ok_or_else(|| "model_unavailable".to_string())?;
    let state = crate::local::apple_speech_download_state(locale.clone()).await?;
    if state.status == "ready" {
        clear_stale_progress(&app, APPLE_SPEECH_MODEL_ID);
        report_progress(
            &app,
            Progress {
                id: APPLE_SPEECH_MODEL_ID.into(),
                fraction: 1.0,
                status: "done",
                error: None,
            },
        );
        notify_apple_speech_selection_if_active(&app).await;
        return Ok(());
    }
    if state.status == "error" {
        return Err(state
            .error
            .unwrap_or_else(|| "Apple Speech is unavailable on this Mac".to_string()));
    }
    app.state::<ExtrasState>()
        .failures
        .lock()
        .unwrap()
        .remove(APPLE_SPEECH_MODEL_ID);
    clear_stale_progress(&app, APPLE_SPEECH_MODEL_ID);
    if state.status != "downloading" {
        report_progress(
            &app,
            Progress {
                id: APPLE_SPEECH_MODEL_ID.into(),
                fraction: 0.0,
                status: "downloading",
                error: None,
            },
        );
        if let Err(error) = crate::local::start_apple_speech_download(locale.clone()).await {
            report_progress(
                &app,
                Progress {
                    id: APPLE_SPEECH_MODEL_ID.into(),
                    fraction: 0.0,
                    status: "error",
                    error: Some(error.clone()),
                },
            );
            return Err(error);
        }
    } else if active_progress(&app, APPLE_SPEECH_MODEL_ID).is_none() {
        let fraction = state
            .progress_percent
            .map(|pct| (f32::from(pct) / 100.0).clamp(0.0, 1.0))
            .unwrap_or(0.0);
        report_progress(
            &app,
            Progress {
                id: APPLE_SPEECH_MODEL_ID.into(),
                fraction,
                status: "downloading",
                error: None,
            },
        );
    }

    let mut inactive_polls = 0;
    for _ in 0..3600 {
        let state = crate::local::apple_speech_download_state(locale.clone()).await?;
        match state.status.as_str() {
            "ready" => {
                report_progress(
                    &app,
                    Progress {
                        id: APPLE_SPEECH_MODEL_ID.into(),
                        fraction: 1.0,
                        status: "done",
                        error: None,
                    },
                );
                notify_apple_speech_selection_if_active(&app).await;
                return Ok(());
            }
            "error" => {
                return Err(state
                    .error
                    .unwrap_or_else(|| "Apple Speech asset install failed".to_string()));
            }
            "downloading" => {
                inactive_polls = 0;
                if let Some(pct) = state.progress_percent {
                    report_progress(
                        &app,
                        Progress {
                            id: APPLE_SPEECH_MODEL_ID.into(),
                            fraction: (f32::from(pct) / 100.0).clamp(0.0, 1.0),
                            status: "downloading",
                            error: None,
                        },
                    );
                }
            }
            _ => {
                if let Some(error) = state.error {
                    return Err(error);
                }
                inactive_polls += 1;
                if inactive_polls >= 4 {
                    return Err("model_download_cancelled".into());
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Err("Apple Speech asset install timed out".into())
}

/// Clears the model's download mark when the download ends, however it ends.
struct CohereDownloadGuard {
    app: tauri::AppHandle,
    id: &'static str,
}

impl Drop for CohereDownloadGuard {
    fn drop(&mut self) {
        self.app
            .state::<ExtrasState>()
            .cohere_downloads
            .lock()
            .unwrap()
            .remove(self.id);
    }
}

/// Downloads a Cohere model (src/cohere_models.rs) with progress on `PROGRESS_EVENT`. A second
/// request while one runs waits for it.
async fn download_cohere_until_done(
    app: tauri::AppHandle,
    spec: &'static crate::cohere_models::ModelSpec,
) -> Result<(), String> {
    if !crate::local::cohere_eligible(&app, spec) {
        return Err("unsupported_model".into());
    }
    let started = app
        .state::<ExtrasState>()
        .cohere_downloads
        .lock()
        .unwrap()
        .insert(spec.id.to_string());
    if !started {
        while app
            .state::<ExtrasState>()
            .cohere_downloads
            .lock()
            .unwrap()
            .contains(spec.id)
        {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        return if cohere_downloaded(&app, spec) {
            Ok(())
        } else {
            Err(app
                .state::<ExtrasState>()
                .failures
                .lock()
                .unwrap()
                .get(spec.id)
                .cloned()
                .unwrap_or_else(|| "model_download_cancelled".into()))
        };
    }
    let _guard = CohereDownloadGuard {
        app: app.clone(),
        id: spec.id,
    };
    app.state::<ExtrasState>()
        .failures
        .lock()
        .unwrap()
        .remove(spec.id);
    app.state::<ExtrasState>()
        .progress
        .lock()
        .unwrap()
        .remove(spec.id);
    if cohere_downloaded(&app, spec) {
        report_progress(
            &app,
            Progress {
                id: spec.id.into(),
                fraction: 1.0,
                status: "done",
                error: None,
            },
        );
        return Ok(());
    }
    let root = crate::local::cohere_models_root(&app)?;
    let reporter = app.clone();
    let last = Mutex::new(-1.0f32);
    let result = crate::cohere_models::download(spec, &root, move |fraction| {
        let mut last = last.lock().unwrap();
        if fraction - *last < 0.005 && fraction < 1.0 {
            return;
        }
        *last = fraction;
        drop(last);
        report_progress(
            &reporter,
            Progress {
                id: spec.id.into(),
                fraction,
                status: "downloading",
                error: None,
            },
        );
    })
    .await;
    match result {
        Ok(_) => {
            report_progress(
                &app,
                Progress {
                    id: spec.id.into(),
                    fraction: 1.0,
                    status: "done",
                    error: None,
                },
            );
            if spec.id == COHERE_NANO_MODEL_ID {
                let selected = preferences(&app)
                    .await
                    .ok()
                    .and_then(|prefs| prefs.selected_model);
                if selected.is_none() || selected.as_deref() == Some(COHERE_NANO_MODEL_ID) {
                    let _ = app.emit(MODEL_SELECTION_EVENT, COHERE_NANO_MODEL_ID);
                }
            }
            Ok(())
        }
        Err(error) => {
            app.state::<ExtrasState>()
                .failures
                .lock()
                .unwrap()
                .insert(spec.id.into(), error.clone());
            Err(error)
        }
    }
}

async fn download_model_until_done(
    app: tauri::AppHandle,
    id: String,
    model: LocalModel,
) -> Result<(), String> {
    if app
        .local_stt()
        .is_model_downloaded(&model)
        .await
        .map_err(|e| e.to_string())?
    {
        app.state::<ExtrasState>()
            .progress
            .lock()
            .unwrap()
            .remove(&id);
        report_progress(
            &app,
            Progress {
                id,
                fraction: 1.0,
                status: "done",
                error: None,
            },
        );
        return Ok(());
    }
    app.state::<ExtrasState>()
        .failures
        .lock()
        .unwrap()
        .remove(&id);
    let downloading = app
        .local_stt()
        .is_model_downloading(&model)
        .await
        .map_err(|e| e.to_string())?;
    if downloading {
        let state = app.state::<ExtrasState>();
        let mut progress = state.progress.lock().unwrap();
        if progress.get(&id).is_some_and(|p| p.status != "downloading") {
            progress.remove(&id);
        }
        if !progress.contains_key(&id) {
            drop(progress);
            report_progress(
                &app,
                Progress {
                    id: id.clone(),
                    fraction: 0.0,
                    status: "downloading",
                    error: None,
                },
            );
        }
    }
    if !downloading {
        app.state::<ExtrasState>()
            .progress
            .lock()
            .unwrap()
            .remove(&id);
        report_progress(
            &app,
            Progress {
                id: id.clone(),
                fraction: 0.0,
                status: "downloading",
                error: None,
            },
        );
        if let Err(error) = app.local_stt().download_model(model.clone()).await {
            let error = error.to_string();
            report_progress(
                &app,
                Progress {
                    id,
                    fraction: 0.0,
                    status: "error",
                    error: Some(error.clone()),
                },
            );
            return Err(error);
        }
    }
    let mut inactive_polls = 0;
    loop {
        if app
            .local_stt()
            .is_model_downloaded(&model)
            .await
            .map_err(|e| e.to_string())?
        {
            report_progress(
                &app,
                Progress {
                    id,
                    fraction: 1.0,
                    status: "done",
                    error: None,
                },
            );
            return Ok(());
        }
        if let Some(error) = app
            .state::<ExtrasState>()
            .failures
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
        {
            return Err(error);
        }
        if app
            .local_stt()
            .is_model_downloading(&model)
            .await
            .map_err(|e| e.to_string())?
        {
            inactive_polls = 0;
        } else {
            // Cancellation normally emits `failed`, but also catch a task that
            // exits without an upstream terminal event. Give the event loop a
            // second poll to deliver a more specific failure first.
            inactive_polls += 1;
            if inactive_polls >= 2 {
                return Err("model_download_cancelled".into());
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[tauri::command]
pub async fn recorder_system_audio_get(app: tauri::AppHandle) -> Result<bool, String> {
    super::ensure(&app);
    Ok(preferences(&app).await?.system_audio)
}

#[tauri::command]
pub async fn recorder_system_audio_set(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    super::ensure(&app);
    // The live stream cannot change source mid-capture; this applies on next start/resume.
    save_preferences(&app, |prefs| prefs.system_audio = enabled).await?;
    Ok(())
}

#[tauri::command]
pub async fn recorder_system_audio_consent_get(app: tauri::AppHandle) -> Result<bool, String> {
    super::ensure(&app);
    Ok(preferences(&app).await?.system_audio_consent)
}

#[tauri::command]
pub async fn recorder_system_audio_consent_set(
    app: tauri::AppHandle,
    consented: bool,
) -> Result<(), String> {
    super::ensure(&app);
    save_preferences(&app, |prefs| prefs.system_audio_consent = consented).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn corrupt_recorder_settings_are_an_error_only_when_read() {
        let value = serde_json::json!({ "exo_recorder": { "systemAudioV2": "invalid" } });
        assert!(parse_preferences(&value).is_err());
    }
    #[test]
    fn system_audio_defaults_on_for_new_recordings() {
        assert!(
            parse_preferences(&serde_json::json!({}))
                .unwrap()
                .system_audio
        );
        assert!(
            parse_preferences(&serde_json::json!({ "exo_recorder": {} }))
                .unwrap()
                .system_audio
        );
        let beta = parse_preferences(&serde_json::json!({
            "exo_recorder": {
                "systemAudio": false,
                "selectedModel": "QuantizedTinyEn",
                "autoSaveToSpace": true
            }
        }))
        .unwrap();
        assert!(beta.system_audio);
        assert!(!beta.system_audio_consent);
        assert!(!effective_system_audio(&beta));
        assert_eq!(beta.selected_model.as_deref(), Some("QuantizedTinyEn"));

        let mut chosen = beta;
        chosen.system_audio = false;
        let stored = serde_json::to_value(&chosen).unwrap();
        assert_eq!(stored["systemAudioV2"], false);
        assert!(stored.get("systemAudio").is_none());
        assert!(
            !parse_preferences(&serde_json::json!({ "exo_recorder": stored }))
                .unwrap()
                .system_audio
        );
    }
    #[test]
    fn system_audio_requires_persisted_consent_and_respects_mic_only() {
        let mut prefs = Preferences::default();
        assert!(!effective_system_audio(&prefs));
        prefs.system_audio_consent = true;
        assert!(effective_system_audio(&prefs));
        let stored = serde_json::to_value(&prefs).unwrap();
        assert_eq!(stored["systemAudioConsent"], true);
        let mut restored =
            parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert!(effective_system_audio(&restored));
        restored.system_audio = false;
        assert!(!effective_system_audio(&restored));
    }
    #[test]
    fn microphone_survives_preferences_roundtrip() {
        let mut preferences =
            parse_preferences(&serde_json::json!({ "exo_recorder": {} })).unwrap();
        assert_eq!(preferences.microphone, None);
        preferences.microphone = Some("BlackHole 2ch".into());
        let stored = serde_json::to_value(&preferences).unwrap();
        let relaunched = parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert_eq!(relaunched.microphone.as_deref(), Some("BlackHole 2ch"));
    }
    #[test]
    fn only_whisper_models_are_accepted() {
        assert!(MODEL_IDS.iter().all(|id| parse_model(id).is_ok()));
        assert!(parse_model("soniqo-parakeet-batch").is_err());
    }

    #[test]
    fn a_download_has_one_terminal_event() {
        let done = Progress {
            id: "QuantizedTinyEn".into(),
            fraction: 1.0,
            status: "done",
            error: None,
        };
        let error = Progress {
            id: done.id.clone(),
            fraction: 0.5,
            status: "error",
            error: Some("offline".into()),
        };
        assert!(accept_progress(None, &done));
        assert!(!accept_progress(Some(&done), &done));
        assert!(!accept_progress(Some(&done), &error));
    }

    #[test]
    fn shared_download_watcher_finishes_external_downloads_and_cancellations() {
        assert_eq!(polled_terminal(false, true, 0), None);
        assert_eq!(polled_terminal(false, false, 0), None);
        assert_eq!(polled_terminal(false, false, 1), Some("error"));
        assert_eq!(polled_terminal(true, false, 0), Some("done"));
        let downloading = Progress {
            id: "QuantizedTinyEn".into(),
            fraction: 0.4,
            status: "downloading",
            error: None,
        };
        let done = Progress {
            fraction: 1.0,
            status: "done",
            ..downloading.clone()
        };
        assert!(accept_progress(Some(&downloading), &done));
        assert!(!accept_progress(Some(&done), &done));
    }

    #[test]
    fn call_prompt_defaults_on_and_survives_preferences_roundtrip() {
        assert!(Preferences::default().call_prompt);
        assert!(
            parse_preferences(&serde_json::json!({}))
                .unwrap()
                .call_prompt
        );
        let mut prefs = parse_preferences(&serde_json::json!({ "exo_recorder": {
            "systemAudioV2": true,
            "systemAudioConsent": true
        } }))
        .unwrap();
        assert!(prefs.call_prompt);
        prefs.call_prompt = false;
        let stored = serde_json::to_value(&prefs).unwrap();
        assert_eq!(stored["callPrompt"], false);
        let relaunched = parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert!(!relaunched.call_prompt);
        assert!(relaunched.system_audio_consent);
    }

    #[test]
    fn a_call_prompt_start_asks_first_only_when_this_macs_audio_lacks_consent() {
        let mut prefs = Preferences::default();
        assert!(needs_system_audio_consent(&prefs));
        prefs.system_audio_consent = true;
        assert!(!needs_system_audio_consent(&prefs));
        prefs.system_audio = false;
        prefs.system_audio_consent = false;
        assert!(
            !needs_system_audio_consent(&prefs),
            "Mic only needs no consent"
        );
    }

    #[test]
    fn parakeet_is_offered_next_to_the_whisper_models() {
        assert_eq!(
            parse_recorder_model("soniqo-parakeet-batch"),
            Ok(LocalModel::Soniqo(SoniqoModel::ParakeetBatch))
        );
        assert!(is_recorder_model("soniqo-parakeet-batch"));
        for id in MODEL_IDS {
            assert!(is_recorder_model(id));
            assert_eq!(parse_recorder_model(id), parse_model(id));
        }
        for other in [
            "soniqo-parakeet-streaming",
            "soniqo-omnilingual",
            "soniqo-qwen3-small",
            "aufklarer/Parakeet-TDT-v3-CoreML-INT8",
            "parakeet-tdt-0.6b-v3",
            "",
        ] {
            assert!(!is_recorder_model(other), "{other}");
            assert!(parse_recorder_model(other).is_err(), "{other}");
        }
    }

    #[test]
    fn a_parakeet_selection_survives_preferences_roundtrip() {
        let prefs = Preferences {
            selected_model: Some(PARAKEET_MODEL_ID.into()),
            ..Preferences::default()
        };
        let stored = serde_json::to_value(&prefs).unwrap();
        assert_eq!(stored["selectedModel"], "soniqo-parakeet-batch");
        let relaunched = parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert_eq!(
            relaunched.selected_model.as_deref(),
            Some(PARAKEET_MODEL_ID)
        );
        assert!(parse_recorder_model(PARAKEET_MODEL_ID).is_ok());
    }

    #[test]
    fn apple_speech_is_offered_alongside_parakeet_and_whisper() {
        assert_eq!(
            parse_recorder_model("apple-speech"),
            Ok(LocalModel::AppleSpeech(AppleSpeechModel::Default))
        );
        assert!(is_recorder_model("apple-speech"));
        assert!(!is_upstream_download_model("apple-speech"));
    }

    #[test]
    fn apple_speech_selection_survives_preferences_roundtrip() {
        let prefs = Preferences {
            selected_model: Some(APPLE_SPEECH_MODEL_ID.into()),
            ..Preferences::default()
        };
        let stored = serde_json::to_value(&prefs).unwrap();
        assert_eq!(stored["selectedModel"], "apple-speech");
        let relaunched = parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert_eq!(
            relaunched.selected_model.as_deref(),
            Some(APPLE_SPEECH_MODEL_ID)
        );
        assert!(parse_recorder_model(APPLE_SPEECH_MODEL_ID).is_ok());
    }

    fn test_row(id: &str, downloaded: bool) -> ModelRow {
        ModelRow {
            id: id.to_string(),
            label: id.to_string(),
            size_bytes: if id == APPLE_SPEECH_MODEL_ID { 0 } else { 1 },
            downloaded,
            selected: false,
            downloading: false,
            progress: None,
        }
    }

    #[test]
    fn effective_selected_prefers_cohere_nano_then_apple_speech_when_none_stored() {
        let with_cohere = vec![
            test_row("cohere-transcribe-2.0-nano", false),
            test_row("apple-speech", true),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(None, &with_cohere).as_deref(),
            Some("cohere-transcribe-2.0-nano")
        );

        let installed = vec![
            test_row("apple-speech", true),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(None, &installed).as_deref(),
            Some("apple-speech")
        );

        let needs_install = vec![
            test_row("apple-speech", false),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(effective_selected(None, &needs_install), None);
    }

    #[test]
    fn effective_selected_falls_back_when_stored_apple_speech_is_unavailable() {
        let unavailable_with_whisper = vec![
            test_row("soniqo-parakeet-batch", false),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(Some("apple-speech"), &unavailable_with_whisper).as_deref(),
            Some("QuantizedTinyEn")
        );

        let unavailable_none_downloaded = vec![
            test_row("soniqo-parakeet-batch", false),
            test_row("QuantizedTinyEn", false),
        ];
        assert_eq!(
            effective_selected(Some("apple-speech"), &unavailable_none_downloaded),
            None
        );
    }

    #[test]
    fn effective_selected_keeps_explicit_whisper_or_parakeet_selection() {
        let rows = vec![
            test_row("apple-speech", true),
            test_row("soniqo-parakeet-batch", true),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(Some("QuantizedTinyEn"), &rows).as_deref(),
            Some("QuantizedTinyEn")
        );
        assert_eq!(
            effective_selected(Some("soniqo-parakeet-batch"), &rows).as_deref(),
            Some("soniqo-parakeet-batch")
        );
    }
    #[test]
    fn cohere_models_are_offered_but_never_downloaded_by_the_plugin() {
        for id in ["cohere-transcribe-2.0-nano", "cohere-transcribe-2.0"] {
            assert!(is_recorder_model(id), "{id}");
            assert!(is_gated_model(id), "{id}");
            assert!(!is_upstream_download_model(id), "{id}");
            assert!(
                parse_recorder_model(id).is_err(),
                "{id} is not a plugin model"
            );
        }
        assert_eq!(COHERE_NANO_MODEL_ID, "cohere-transcribe-2.0-nano");
        assert_eq!(COHERE_2B_MODEL_ID, "cohere-transcribe-2.0");
        for other in [
            "cohere-transcribe-2.0-8bit",
            "cohere-transcribe-2.0-nano-8bit",
            "mlx-community/cohere-transcribe-2.0-6bit",
        ] {
            assert!(!is_recorder_model(other), "{other}");
        }
    }

    #[test]
    fn effective_selected_keeps_a_listed_cohere_choice_and_falls_back_otherwise() {
        let eligible = vec![
            test_row("cohere-transcribe-2.0-nano", true),
            test_row("soniqo-parakeet-batch", false),
            test_row("cohere-transcribe-2.0", false),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(Some("cohere-transcribe-2.0-nano"), &eligible).as_deref(),
            Some("cohere-transcribe-2.0-nano")
        );
        assert_eq!(
            effective_selected(Some("cohere-transcribe-2.0"), &eligible).as_deref(),
            Some("cohere-transcribe-2.0"),
            "listed, so kept while it downloads"
        );
        // An 8 GB Mac: no 2.0 row, so a stored 2.0 choice falls back to a downloaded model.
        let without_2b = vec![
            test_row("cohere-transcribe-2.0-nano", false),
            test_row("soniqo-parakeet-batch", true),
            test_row("QuantizedTinyEn", true),
        ];
        assert_eq!(
            effective_selected(Some("cohere-transcribe-2.0"), &without_2b).as_deref(),
            Some("soniqo-parakeet-batch")
        );
        // macOS 14: no Cohere rows at all.
        let none = vec![test_row("QuantizedTinyEn", false)];
        assert_eq!(
            effective_selected(Some("cohere-transcribe-2.0-nano"), &none),
            None
        );
    }

    #[test]
    fn a_cohere_selection_survives_preferences_roundtrip() {
        let prefs = Preferences {
            selected_model: Some(COHERE_NANO_MODEL_ID.into()),
            ..Preferences::default()
        };
        let stored = serde_json::to_value(&prefs).unwrap();
        assert_eq!(stored["selectedModel"], "cohere-transcribe-2.0-nano");
        let relaunched = parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
        assert_eq!(
            relaunched.selected_model.as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
    }
}
