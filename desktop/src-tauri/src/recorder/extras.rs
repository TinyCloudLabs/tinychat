//! Native persistence and local model commands for DesktopCaptureExtras (D4).
//!
//! Desktop offers only OS-native Apple Speech (macOS 26+) and the pinned `tstt` models
//! (`Cohere Transcribe 2.0`, `Cohere Transcribe 2.0 Nano`, `Parakeet TDT 110M (English)`),
//! clamped upfront to the host's hardware capabilities.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use tauri_plugin_settings::SettingsPluginExt;

const PROGRESS_EVENT: &str = "exo://recorder-model-progress";
const MODEL_SELECTION_EVENT: &str = "exo://recorder-model-selection";
const APPLE_SPEECH_MODEL_ID: &str = crate::local::APPLE_SPEECH_MODEL_ID;
const APPLE_SPEECH_LABEL: &str = "Apple Speech";
const COHERE_2B_MODEL_ID: &str = crate::tstt_models::TWO_B_ID;
const COHERE_NANO_MODEL_ID: &str = crate::tstt_models::NANO_ID;
#[cfg(test)]
const PARAKEET_110M_MODEL_ID: &str = crate::tstt_models::PARAKEET_110M_ID;

#[derive(Default)]
pub struct ExtrasState {
    pub settings_lock: tokio::sync::Mutex<()>,
    pub progress: Mutex<HashMap<String, Progress>>,
    pub failures: Mutex<HashMap<String, String>>,
    /// `tstt` models being downloaded: one download per model at a time.
    pub tstt_downloads: Arc<Mutex<HashSet<String>>>,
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

/// Whether the desktop recorder supports this model id.
fn is_recorder_model(id: &str) -> bool {
    id == APPLE_SPEECH_MODEL_ID || crate::tstt_models::is_tstt_model(id)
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

/// No external download plugin listeners are needed: all desktop downloads run directly through
/// `tstt_models` or Apple Speech asset APIs.
pub fn install(_app: &tauri::AppHandle) {}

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

/// Resolves the active model from the eligible `rows` list:
/// - Stored selection present in `rows`: preserved.
/// - No stored selection, or retired / hardware-ineligible stored selection: zero-download
///   Apple Speech if ready, else first downloaded model, else recommended tier default
///   (`Cohere 2.0` on `>= 12 GiB`, `Cohere 2.0 Nano` otherwise).
fn effective_selected(stored: Option<&str>, rows: &[ModelRow]) -> Option<String> {
    if let Some(id) = stored {
        if rows.iter().any(|row| row.id == id) {
            return Some(id.to_string());
        }
    }
    rows.iter()
        .find(|row| row.id == APPLE_SPEECH_MODEL_ID && row.downloaded)
        .or_else(|| rows.iter().find(|row| row.downloaded))
        .or_else(|| rows.iter().find(|row| row.id == COHERE_2B_MODEL_ID))
        .or_else(|| rows.iter().find(|row| row.id == COHERE_NANO_MODEL_ID))
        .or_else(|| rows.first())
        .map(|row| row.id.clone())
}

/// Decides whether `exo_recorder.selectedModel` should be rewritten on load:
/// - Retired or hardware-ineligible `tstt` IDs are migrated to the effective downloaded model
///   (or cleared to `None` if no eligible model is downloaded yet).
/// - `None` is pinned to the effective downloaded model once one exists so downloading another
///   model later cannot silently switch the active selection.
fn migrated_stored_selection(stored: Option<&str>, rows: &[ModelRow]) -> Option<Option<String>> {
    match stored {
        Some(id) if rows.iter().any(|row| row.id == id) => None,
        // Leave `apple-speech` untouched if it is temporarily absent from `rows` due to a probe glitch.
        Some(id) if id == APPLE_SPEECH_MODEL_ID => None,
        Some(id) if !is_recorder_model(id) || crate::tstt_models::spec(id).is_some() => {
            let downloaded_pick = effective_selected(None, rows)
                .filter(|picked| rows.iter().any(|row| row.id == *picked && row.downloaded));
            Some(downloaded_pick)
        }
        Some(_) => None,
        None => effective_selected(None, rows)
            .filter(|picked| rows.iter().any(|row| row.id == *picked && row.downloaded))
            .map(Some),
    }
}

/// Returns the model ID to persist in preferences when `downloaded_id` just finished downloading
/// and became the effective selection (because no eligible model was previously pinned).
fn selection_to_persist_after_download(
    stored: Option<&str>,
    downloaded_id: &str,
    rows: &[ModelRow],
) -> Option<String> {
    if effective_selected(stored, rows).as_deref() == Some(downloaded_id)
        && stored != Some(downloaded_id)
    {
        Some(downloaded_id.to_string())
    } else {
        None
    }
}

async fn reconcile_stored_selection(
    app: &tauri::AppHandle,
    stored: Option<String>,
    rows: &[ModelRow],
) -> Option<String> {
    let Some(next) = migrated_stored_selection(stored.as_deref(), rows) else {
        return stored;
    };
    match save_preferences(app, |prefs| {
        if let Some(updated) = migrated_stored_selection(prefs.selected_model.as_deref(), rows) {
            prefs.selected_model = updated;
        }
    })
    .await
    {
        Ok(prefs) => prefs.selected_model,
        Err(error) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "migrate_selected_model",
                error = %error
            );
            next
        }
    }
}

async fn eligible_rows(app: &tauri::AppHandle) -> Vec<ModelRow> {
    let mut rows = Vec::new();
    if let Some(row) = apple_speech_row(app).await {
        rows.push(row);
    }
    for spec in crate::tstt_models::ALL_SPECS {
        if let Some(row) = tstt_row(app, spec) {
            rows.push(row);
        }
    }
    rows
}

#[tauri::command]
pub async fn recorder_models_list(app: tauri::AppHandle) -> Result<Vec<ModelRow>, String> {
    super::ensure(&app);
    let stored = preferences(&app).await?.selected_model;
    let mut rows = eligible_rows(&app).await;
    let stored = reconcile_stored_selection(&app, stored, &rows).await;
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

/// Returns `Some(true)` if Apple Speech is supported and downloaded, `Some(false)` if supported
/// on this Mac but not yet downloaded, or `None` if unsupported on this host.
pub(crate) async fn apple_speech_status(app: &tauri::AppHandle) -> Option<bool> {
    apple_speech_row(app).await.map(|row| row.downloaded)
}

/// Returns the on-disk directory for an eligible `tstt` model if the global models root resolves.
pub(crate) fn tstt_model_dir(
    app: &tauri::AppHandle,
    spec: &crate::tstt_models::ModelSpec,
) -> Option<std::path::PathBuf> {
    crate::local::tstt_models_root(app)
        .ok()
        .map(|root| crate::tstt_models::model_dir(&root, spec))
}

/// Collects installed live transcription candidates without changing the user's post-stop model.
pub(crate) async fn live_model_availability(
    app: &tauri::AppHandle,
) -> crate::live_transcript_state::LiveModelAvailability {
    let selected_model = preferences(app)
        .await
        .ok()
        .and_then(|prefs| prefs.selected_model);
    let mut tstt_supported = false;
    let mut downloaded_tstt_models = Vec::new();
    for spec in crate::tstt_models::ALL_SPECS {
        if crate::local::tstt_eligible(spec) {
            tstt_supported = true;
            if tstt_downloaded(app, spec) {
                downloaded_tstt_models.push(spec.id.to_string());
            }
        }
    }
    let (apple_speech_supported, apple_speech_ready) = match apple_speech_status(app).await {
        Some(true) => (true, true),
        Some(false) => (true, false),
        None => (false, false),
    };
    crate::live_transcript_state::LiveModelAvailability {
        selected_model,
        tstt_supported,
        downloaded_tstt_models,
        apple_speech_ready,
        apple_speech_supported,
    }
}

fn build_tstt_row(
    spec: &'static crate::tstt_models::ModelSpec,
    downloads: &Mutex<HashSet<String>>,
    is_on_disk: impl FnOnce() -> bool,
    progress: impl FnOnce() -> Option<f32>,
) -> ModelRow {
    let downloading = downloads.lock().unwrap().contains(spec.id);
    let downloaded = !downloading && is_on_disk();
    ModelRow {
        id: spec.id.into(),
        label: spec.label.into(),
        size_bytes: spec.total_bytes,
        downloaded,
        selected: false,
        downloading,
        progress: if downloading { progress() } else { None },
    }
}

/// A `tstt` model row, listed only on hosts that satisfy its OS and memory gates.
fn tstt_row(
    app: &tauri::AppHandle,
    spec: &'static crate::tstt_models::ModelSpec,
) -> Option<ModelRow> {
    if !crate::local::tstt_eligible(spec) {
        return None;
    }
    let state = app.state::<ExtrasState>();
    Some(build_tstt_row(
        spec,
        &state.tstt_downloads,
        || tstt_downloaded(app, spec),
        || active_progress(app, spec.id),
    ))
}

fn tstt_downloaded(app: &tauri::AppHandle, spec: &crate::tstt_models::ModelSpec) -> bool {
    crate::local::tstt_models_root(app)
        .map(|root| {
            crate::tstt_models::is_present(&crate::tstt_models::model_dir(&root, spec), spec)
        })
        .unwrap_or(false)
}

#[tauri::command]
pub async fn recorder_models_get(app: tauri::AppHandle) -> Result<Option<String>, String> {
    super::ensure(&app);
    let stored = preferences(&app).await?.selected_model;
    let rows = eligible_rows(&app).await;
    let stored = reconcile_stored_selection(&app, stored, &rows).await;
    Ok(effective_selected(stored.as_deref(), &rows))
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
    } else if let Some(spec) = crate::tstt_models::spec(&id) {
        if !crate::local::tstt_eligible(spec) {
            return Err("unsupported_model".into());
        }
        if !tstt_downloaded(&app, spec) {
            return Err("model_not_downloaded".into());
        }
    } else {
        return Err("unsupported_model".into());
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
    } else if let Some(spec) = crate::tstt_models::spec(&id) {
        download_tstt_until_done(app.clone(), spec).await
    } else {
        Err("unsupported_model".into())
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

async fn notify_selection_if_effective(app: &tauri::AppHandle, id: &str) {
    let stored = preferences(app)
        .await
        .ok()
        .and_then(|prefs| prefs.selected_model);
    let rows = eligible_rows(app).await;
    if selection_to_persist_after_download(stored.as_deref(), id, &rows).is_some() {
        if let Err(error) = save_preferences(app, |prefs| {
            if let Some(pin) =
                selection_to_persist_after_download(prefs.selected_model.as_deref(), id, &rows)
            {
                prefs.selected_model = Some(pin);
            }
        })
        .await
        {
            tracing::warn!(
                target: "exo_dev::whisper",
                operation = "persist_selected_model",
                model = id,
                error = %error
            );
        }
    }
    let stored = preferences(app)
        .await
        .ok()
        .and_then(|prefs| prefs.selected_model)
        .or(stored);
    if effective_selected(stored.as_deref(), &rows).as_deref() == Some(id) {
        let _ = app.emit(MODEL_SELECTION_EVENT, id);
    }
}

async fn download_apple_speech_until_done(app: tauri::AppHandle) -> Result<(), String> {
    let locale = crate::local::resolve_apple_speech_locale()
        .await?
        .ok_or_else(|| "model_unavailable".to_string())?;
    let state = crate::local::apple_speech_download_state(locale.clone()).await?;
    if state.status == "ready" {
        clear_stale_progress(&app, APPLE_SPEECH_MODEL_ID);
        notify_selection_if_effective(&app, APPLE_SPEECH_MODEL_ID).await;
        report_progress(
            &app,
            Progress {
                id: APPLE_SPEECH_MODEL_ID.into(),
                fraction: 1.0,
                status: "done",
                error: None,
            },
        );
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
                notify_selection_if_effective(&app, APPLE_SPEECH_MODEL_ID).await;
                report_progress(
                    &app,
                    Progress {
                        id: APPLE_SPEECH_MODEL_ID.into(),
                        fraction: 1.0,
                        status: "done",
                        error: None,
                    },
                );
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
struct TsttDownloadGuard {
    downloads: Arc<Mutex<HashSet<String>>>,
    id: &'static str,
}

impl Drop for TsttDownloadGuard {
    fn drop(&mut self) {
        self.downloads.lock().unwrap().remove(self.id);
    }
}

/// Drops `guard` (clearing `tstt_downloads`) before running `notify`, then emits `"done"` via
/// `report_done` so both `notify_selection_if_effective` and any UI reload triggered by `"done"`
/// observe `downloaded: true, downloading: false` and the persisted selection.
async fn finish_tstt_download<N, NFut, R>(guard: TsttDownloadGuard, notify: N, report_done: R)
where
    N: FnOnce() -> NFut,
    NFut: std::future::Future<Output = ()>,
    R: FnOnce(),
{
    drop(guard);
    notify().await;
    report_done();
}

/// Downloads a pinned `tstt` model (`src/tstt_models.rs`) with progress on `PROGRESS_EVENT`.
/// A second request while one runs waits for it.
async fn download_tstt_until_done(
    app: tauri::AppHandle,
    spec: &'static crate::tstt_models::ModelSpec,
) -> Result<(), String> {
    if !crate::local::tstt_eligible(spec) {
        return Err("unsupported_model".into());
    }
    let started = app
        .state::<ExtrasState>()
        .tstt_downloads
        .lock()
        .unwrap()
        .insert(spec.id.to_string());
    if !started {
        while app
            .state::<ExtrasState>()
            .tstt_downloads
            .lock()
            .unwrap()
            .contains(spec.id)
        {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        return if tstt_downloaded(&app, spec) {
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
    let guard = TsttDownloadGuard {
        downloads: Arc::clone(&app.state::<ExtrasState>().tstt_downloads),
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
    let root = crate::local::tstt_models_root(&app)?;
    let dir = crate::tstt_models::model_dir(&root, spec);
    let verified = tokio::task::spawn_blocking(move || {
        crate::tstt_models::is_present_and_verified(&dir, spec)
    })
    .await
    .unwrap_or(false);
    if verified {
        finish_tstt_download(
            guard,
            || notify_selection_if_effective(&app, spec.id),
            || {
                report_progress(
                    &app,
                    Progress {
                        id: spec.id.into(),
                        fraction: 1.0,
                        status: "done",
                        error: None,
                    },
                );
            },
        )
        .await;
        return Ok(());
    }
    let reporter = app.clone();
    let last = Mutex::new(-1.0f32);
    let result = crate::tstt_models::download(spec, &root, move |fraction| {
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
            finish_tstt_download(
                guard,
                || notify_selection_if_effective(&app, spec.id),
                || {
                    report_progress(
                        &app,
                        Progress {
                            id: spec.id.into(),
                            fraction: 1.0,
                            status: "done",
                            error: None,
                        },
                    );
                },
            )
            .await;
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
                "selectedModel": "cohere-transcribe-2.0-nano",
                "autoSaveToSpace": true
            }
        }))
        .unwrap();
        assert!(beta.system_audio);
        assert!(!beta.system_audio_consent);
        assert!(!effective_system_audio(&beta));
        assert_eq!(
            beta.selected_model.as_deref(),
            Some("cohere-transcribe-2.0-nano")
        );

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
    fn a_download_has_one_terminal_event() {
        let done = Progress {
            id: COHERE_NANO_MODEL_ID.into(),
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
    fn desktop_catalog_offers_only_apple_speech_and_tstt_models() {
        for id in [
            APPLE_SPEECH_MODEL_ID,
            COHERE_2B_MODEL_ID,
            COHERE_NANO_MODEL_ID,
            PARAKEET_110M_MODEL_ID,
        ] {
            assert!(is_recorder_model(id), "{id}");
        }
        for retired in [
            "QuantizedTinyEn",
            "QuantizedSmall",
            "QuantizedLargeTurbo",
            "soniqo-parakeet-batch",
            "soniqo-parakeet-streaming",
            "cohere-transcribe-2.0-8bit",
            "",
        ] {
            assert!(!is_recorder_model(retired), "{retired}");
        }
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
    fn effective_selected_prefers_ready_apple_speech_then_downloaded_then_tier_default() {
        let apple_ready = vec![
            test_row(APPLE_SPEECH_MODEL_ID, true),
            test_row(COHERE_2B_MODEL_ID, false),
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(None, &apple_ready).as_deref(),
            Some(APPLE_SPEECH_MODEL_ID)
        );

        let desktop_12g_none_downloaded = vec![
            test_row(COHERE_2B_MODEL_ID, false),
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(None, &desktop_12g_none_downloaded).as_deref(),
            Some(COHERE_2B_MODEL_ID)
        );

        let desktop_8g_none_downloaded = vec![
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(None, &desktop_8g_none_downloaded).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );

        let parakeet_downloaded = vec![
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, true),
        ];
        assert_eq!(
            effective_selected(None, &parakeet_downloaded).as_deref(),
            Some(PARAKEET_110M_MODEL_ID)
        );
    }

    #[test]
    fn effective_selected_falls_back_cleanly_from_retired_or_ineligible_stored_ids() {
        let rows = vec![
            test_row(APPLE_SPEECH_MODEL_ID, false),
            test_row(COHERE_NANO_MODEL_ID, true),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(Some("QuantizedTinyEn"), &rows).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
        assert_eq!(
            effective_selected(Some("soniqo-parakeet-batch"), &rows).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
        assert_eq!(
            effective_selected(Some(COHERE_2B_MODEL_ID), &rows).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
        assert_eq!(
            effective_selected(Some(PARAKEET_110M_MODEL_ID), &rows).as_deref(),
            Some(PARAKEET_110M_MODEL_ID)
        );
        let none_downloaded_8g = vec![
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(Some("QuantizedLargeTurbo"), &none_downloaded_8g).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
        assert_eq!(
            effective_selected(Some(COHERE_2B_MODEL_ID), &none_downloaded_8g).as_deref(),
            Some(COHERE_NANO_MODEL_ID)
        );
        let none_downloaded_12g = vec![
            test_row(COHERE_2B_MODEL_ID, false),
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            effective_selected(Some("QuantizedLargeTurbo"), &none_downloaded_12g).as_deref(),
            Some(COHERE_2B_MODEL_ID)
        );
    }

    #[test]
    fn retired_id_migration_and_first_download_pin_prevent_silent_selection_jump() {
        // 1. Upgraded Whisper user with nothing downloaded yet: clear retired ID on load.
        let none_downloaded = vec![
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, false),
        ];
        assert_eq!(
            migrated_stored_selection(Some("QuantizedLargeTurbo"), &none_downloaded),
            Some(None)
        );
        assert_eq!(
            migrated_stored_selection(Some(COHERE_2B_MODEL_ID), &none_downloaded),
            Some(None)
        );
        assert_eq!(migrated_stored_selection(None, &none_downloaded), None);

        // 2. User downloads Parakeet first: first-download pin locks selection to Parakeet.
        let parakeet_only = vec![
            test_row(COHERE_NANO_MODEL_ID, false),
            test_row(PARAKEET_110M_MODEL_ID, true),
        ];
        let pinned_from_retired = selection_to_persist_after_download(
            Some("QuantizedLargeTurbo"),
            PARAKEET_110M_MODEL_ID,
            &parakeet_only,
        );
        assert_eq!(pinned_from_retired.as_deref(), Some(PARAKEET_110M_MODEL_ID));

        let pinned_from_fresh =
            selection_to_persist_after_download(None, PARAKEET_110M_MODEL_ID, &parakeet_only);
        assert_eq!(pinned_from_fresh.as_deref(), Some(PARAKEET_110M_MODEL_ID));

        // 3. User later downloads Cohere Nano without selecting it: selection stays on Parakeet.
        let both_downloaded = vec![
            test_row(COHERE_NANO_MODEL_ID, true),
            test_row(PARAKEET_110M_MODEL_ID, true),
        ];
        assert_eq!(
            effective_selected(pinned_from_retired.as_deref(), &both_downloaded).as_deref(),
            Some(PARAKEET_110M_MODEL_ID)
        );
        assert_eq!(
            selection_to_persist_after_download(
                pinned_from_retired.as_deref(),
                COHERE_NANO_MODEL_ID,
                &both_downloaded,
            ),
            None
        );
        assert_eq!(
            migrated_stored_selection(pinned_from_retired.as_deref(), &both_downloaded),
            None
        );

        // 4. On load with a retired ID (or None) when Parakeet is already on disk, migrate to Parakeet.
        assert_eq!(
            migrated_stored_selection(Some("QuantizedLargeTurbo"), &parakeet_only),
            Some(Some(PARAKEET_110M_MODEL_ID.to_string()))
        );
        assert_eq!(
            migrated_stored_selection(None, &parakeet_only),
            Some(Some(PARAKEET_110M_MODEL_ID.to_string()))
        );
    }

    #[tokio::test]
    async fn tstt_download_guard_drops_before_pin_notify_and_done_event() {
        for first_spec in [&crate::tstt_models::PARAKEET_110M, &crate::tstt_models::NANO] {
            let downloads = Arc::new(Mutex::new(HashSet::new()));
            downloads.lock().unwrap().insert(first_spec.id.to_string());
            let guard = TsttDownloadGuard {
                downloads: Arc::clone(&downloads),
                id: first_spec.id,
            };

            let build_12g_rows = |on_disk_id: &str| -> Vec<ModelRow> {
                crate::tstt_models::ALL_SPECS
                    .into_iter()
                    .map(|spec| {
                        build_tstt_row(spec, &downloads, || spec.id == on_disk_id, || Some(1.0))
                    })
                    .collect()
            };

            // While the download guard is still alive, `build_tstt_row` treats the model as
            // downloading (not downloaded), so `effective_selected` falls through to `TWO_B`.
            let rows_while_guarded = build_12g_rows(first_spec.id);
            let guarded_row = rows_while_guarded
                .iter()
                .find(|row| row.id == first_spec.id)
                .unwrap();
            assert!(guarded_row.downloading);
            assert!(!guarded_row.downloaded);
            assert_eq!(
                selection_to_persist_after_download(None, first_spec.id, &rows_while_guarded),
                None
            );

            // `finish_tstt_download` drops `guard` before running `notify` and runs `report_done`
            // only after `notify` completes.
            let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
            let persisted = Arc::new(Mutex::new(None::<String>));
            let emitted_selection = Arc::new(Mutex::new(None::<String>));

            let notify_downloads = Arc::clone(&downloads);
            let notify_events = Arc::clone(&events);
            let notify_persisted = Arc::clone(&persisted);
            let notify_emitted = Arc::clone(&emitted_selection);

            let done_downloads = Arc::clone(&downloads);
            let done_events = Arc::clone(&events);
            let done_persisted = Arc::clone(&persisted);

            finish_tstt_download(
                guard,
                move || async move {
                    assert!(
                        !notify_downloads.lock().unwrap().contains(first_spec.id),
                        "tstt_downloads must be cleared before notify runs"
                    );
                    let rows: Vec<ModelRow> = crate::tstt_models::ALL_SPECS
                        .into_iter()
                        .map(|spec| {
                            build_tstt_row(
                                spec,
                                &notify_downloads,
                                || spec.id == first_spec.id,
                                || Some(1.0),
                            )
                        })
                        .collect();
                    let completed = rows.iter().find(|row| row.id == first_spec.id).unwrap();
                    assert!(completed.downloaded);
                    assert!(!completed.downloading);
                    assert_eq!(completed.progress, None);

                    let pin = selection_to_persist_after_download(None, first_spec.id, &rows);
                    assert_eq!(pin.as_deref(), Some(first_spec.id));
                    *notify_persisted.lock().unwrap() = pin.clone();
                    if effective_selected(pin.as_deref(), &rows).as_deref() == Some(first_spec.id)
                    {
                        *notify_emitted.lock().unwrap() = Some(first_spec.id.to_string());
                    }
                    notify_events.lock().unwrap().push("notify");
                },
                move || {
                    assert!(!done_downloads.lock().unwrap().contains(first_spec.id));
                    assert_eq!(
                        done_persisted.lock().unwrap().as_deref(),
                        Some(first_spec.id)
                    );
                    done_events.lock().unwrap().push("done");
                },
            )
            .await;

            assert_eq!(*events.lock().unwrap(), vec!["notify", "done"]);
            assert_eq!(persisted.lock().unwrap().as_deref(), Some(first_spec.id));
            assert_eq!(
                emitted_selection.lock().unwrap().as_deref(),
                Some(first_spec.id)
            );
        }
    }

    #[test]
    fn model_selection_survives_preferences_roundtrip() {
        for id in [
            APPLE_SPEECH_MODEL_ID,
            COHERE_2B_MODEL_ID,
            COHERE_NANO_MODEL_ID,
            PARAKEET_110M_MODEL_ID,
        ] {
            let prefs = Preferences {
                selected_model: Some(id.into()),
                ..Preferences::default()
            };
            let stored = serde_json::to_value(&prefs).unwrap();
            assert_eq!(stored["selectedModel"], id);
            let relaunched =
                parse_preferences(&serde_json::json!({ "exo_recorder": stored })).unwrap();
            assert_eq!(relaunched.selected_model.as_deref(), Some(id));
        }
    }
}
