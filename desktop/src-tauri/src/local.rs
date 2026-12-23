//! Exo-owned local transcription commands: the webview supplies model identifiers, never paths or hosts.
//!
//! Desktop local transcription runs only two engines:
//! - In-process `tstt-engine` (Cohere Transcribe 2.0, Cohere Transcribe 2.0 Nano, Parakeet TDT 110M)
//! - OS-native Apple Speech (`SpeechAnalyzer` on macOS 26+)

use anlg_language::Language;
use anlg_transcribe_speechanalyzer::{
    AppleSpeechModel, ModelDownloadState as AppleSpeechDownloadState,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use exo_local_transcription::request::RequestSpec;
use serde::Serialize;
use serde_json::{json, Value};

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_transcription::{
    Listener2PluginExt, ListenerPluginExt, TranscriptionParams, TranscriptionProvider,
};

use crate::session_audio;
use crate::tstt_models::{self, ModelSpec};

pub(crate) const APPLE_SPEECH_MODEL_ID: &str = anlg_transcribe_speechanalyzer::MODEL_ID;

/// Local STT models supported on desktop: Apple Speech (OS-native macOS 26+) and the three
/// pinned `tstt` models run in-process through `tstt-engine`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum LocalSttModel {
    #[serde(rename = "apple-speech")]
    AppleSpeech,
    #[serde(rename = "cohere-transcribe-2.0")]
    Cohere2B,
    #[serde(rename = "cohere-transcribe-2.0-nano")]
    CohereNano,
    #[serde(rename = "parakeet-tdt-110m-en")]
    Parakeet110m,
}

impl LocalSttModel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AppleSpeech => APPLE_SPEECH_MODEL_ID,
            Self::Cohere2B => tstt_models::TWO_B_ID,
            Self::CohereNano => tstt_models::NANO_ID,
            Self::Parakeet110m => tstt_models::PARAKEET_110M_ID,
        }
    }

    /// Pinned `.tstt` artifact spec for in-process `tstt-engine` models; `None` for Apple Speech.
    pub fn tstt_spec(self) -> Option<&'static ModelSpec> {
        match self {
            Self::Cohere2B => Some(&tstt_models::TWO_B),
            Self::CohereNano => Some(&tstt_models::NANO),
            Self::Parakeet110m => Some(&tstt_models::PARAKEET_110M),
            Self::AppleSpeech => None,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct LocalError {
    pub code: &'static str,
    pub message: String,
}

impl LocalError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn parse_languages(languages: Vec<String>) -> Result<Vec<Language>, LocalError> {
    languages
        .into_iter()
        .map(|language| {
            language
                .parse::<Language>()
                .map_err(|e| LocalError::new("start_failed", format!("English language: {e}")))
        })
        .collect()
}

pub(crate) async fn resolve_apple_speech_locale() -> Result<Option<String>, String> {
    let languages = parse_languages(RequestSpec::production(APPLE_SPEECH_MODEL_ID).languages)
        .map_err(|e| e.message)?;
    tokio::task::spawn_blocking(move || {
        if !AppleSpeechModel::Default.is_available_on_current_platform() {
            return None;
        }
        anlg_transcribe_speechanalyzer::resolve_session_locale(&languages)
    })
    .await
    .map_err(|e| e.to_string())
}

pub(crate) async fn apple_speech_download_state(
    locale: String,
) -> Result<AppleSpeechDownloadState, String> {
    tokio::task::spawn_blocking(move || {
        anlg_transcribe_speechanalyzer::model_download_state(&locale).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn start_apple_speech_download(locale: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        anlg_transcribe_speechanalyzer::start_model_download(&locale).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn apple_speech_transcription_params(
    session_id: String,
    file_path: String,
) -> Result<TranscriptionParams, LocalError> {
    let RequestSpec {
        languages,
        model,
        keywords,
    } = RequestSpec::production(APPLE_SPEECH_MODEL_ID);
    let languages = parse_languages(languages)?;
    Ok(TranscriptionParams {
        session_id,
        provider: TranscriptionProvider::AppleSpeech,
        file_path,
        model: Some(model),
        base_url: anlg_transcribe_speechanalyzer::LOCAL_BASE_URL.to_string(),
        api_key: String::new(),
        languages,
        keywords,
        num_speakers: None,
        min_speakers: None,
        max_speakers: None,
    })
}

/// Runs local STT (`Apple Speech` or a pinned `tstt` model) on a guarded staged recording.
#[tauri::command]
pub async fn recorder_local_stt_start(
    app: AppHandle,
    id: String,
    stage_id: String,
    model: LocalSttModel,
) -> Result<(), LocalError> {
    if crate::recorder::files::valid_recording_id(&id) {
        tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %id, operation = "local_stt", phase = "start");
    }
    let sessions = crate::recorder::files::sessions_root(&app)
        .map_err(|e| LocalError::new("recording_unavailable", e))?;
    let staged = crate::recorder::files::staged_session(&sessions, &id, &stage_id)
        .map_err(|e| LocalError::new("recording_unavailable", e))?;
    let (_recording, file_path) =
        session_audio::admit_transcription(&sessions, &staged, || async {
            let snapshot = app
                .listener()
                .get_capture_snapshot()
                .await
                .map_err(|_| ())?;
            Ok(
                snapshot.active_session_id.as_deref() == Some(staged.as_str())
                    || snapshot
                        .finalizing_session_ids
                        .iter()
                        .any(|active| active == &staged),
            )
        })
        .await
        .map_err(|e| LocalError::new(e.code, e.message))?;
    let result = start_local_stt_transcription(&app, id.clone(), file_path, model).await;
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %id, operation = "local_stt",
        phase = if result.is_ok() { "submitted" } else { "failed" });
    result
}

async fn ensure_apple_speech_ready() -> Result<(), LocalError> {
    let locale = resolve_apple_speech_locale()
        .await
        .map_err(|error| {
            tracing::warn!(target: "exo_dev::whisper", operation = "local_stt",
                model = APPLE_SPEECH_MODEL_ID, error = %error);
            LocalError::new("model_unavailable", "Apple Speech is unavailable on this Mac")
        })?
        .ok_or_else(|| {
            LocalError::new("model_unavailable", "Apple Speech is unavailable on this Mac")
        })?;
    let state = apple_speech_download_state(locale)
        .await
        .map_err(|error| {
            tracing::warn!(target: "exo_dev::whisper", operation = "local_stt",
                model = APPLE_SPEECH_MODEL_ID, error = %error);
            LocalError::new("model_unavailable", "Apple Speech is unavailable on this Mac")
        })?;
    if state.status != "ready" {
        return Err(LocalError::new(
            "model_unavailable",
            "Apple Speech assets are not installed for this language",
        ));
    }
    Ok(())
}

async fn start_local_stt_transcription(
    app: &AppHandle,
    session_id: String,
    file_path: String,
    model: LocalSttModel,
) -> Result<(), LocalError> {
    if let Some(spec) = model.tstt_spec() {
        return start_tstt_transcription(app, session_id, file_path, spec);
    }
    ensure_apple_speech_ready().await?;
    let params = apple_speech_transcription_params(session_id, file_path)?;
    app.listener2()
        .start_transcription(params)
        .await
        .map_err(|e| LocalError::new("start_failed", e.to_string()))
}

// --- In-process `tstt-engine` jobs -----------------------------------------------------------

/// Transcription event emitted for both Apple Speech (via plugin) and in-process `tstt` runs.
const TRANSCRIPTION_EVENT: &str = "plugin:transcription:transcription-event";

/// Running in-process `tstt` jobs by note id. Managed in `lib.rs`; every job is cancelled on exit.
#[derive(Default)]
pub struct LocalSttJobs {
    jobs: Mutex<HashMap<String, Arc<ActiveJob>>>,
}

#[derive(Debug, Default)]
pub struct ActiveJob {
    /// Set by the first terminal event (completed, failed or stopped): a job reports one.
    terminal: AtomicBool,
    /// Set on cancellation for in-process `tstt-engine` jobs.
    cancel: AtomicBool,
}

impl ActiveJob {
    /// True for the first caller only: that caller emits the job's terminal event.
    fn finish(&self) -> bool {
        !self.terminal.swap(true, Ordering::SeqCst)
    }

    fn finished(&self) -> bool {
        self.terminal.load(Ordering::SeqCst)
    }

    fn terminate(&self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

impl LocalSttJobs {
    fn register(&self, id: &str) -> Result<Arc<ActiveJob>, LocalError> {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.contains_key(id) {
            return Err(LocalError::new(
                "start_failed",
                "This note is already being transcribed",
            ));
        }
        let job = Arc::new(ActiveJob::default());
        jobs.insert(id.to_string(), job.clone());
        Ok(job)
    }

    fn remove(&self, id: &str, job: &Arc<ActiveJob>) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if jobs
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, job))
        {
            jobs.remove(id);
        }
    }

    fn take(&self, id: &str) -> Option<Arc<ActiveJob>> {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
    }

    /// App exit: cancels every in-process job; no event is emitted.
    pub fn kill_all(&self) {
        let jobs: Vec<_> = self
            .jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, job)| job)
            .collect();
        for job in jobs {
            job.terminal.store(true, Ordering::SeqCst);
            job.terminate();
        }
    }
}

/// Cancels every running `tstt` job; called on `RunEvent::Exit`.
pub fn kill_local_stt_jobs<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(jobs) = app.try_state::<LocalSttJobs>() {
        jobs.kill_all();
    }
}

/// Stops a note's local transcription: any in-process `tstt` job (emitting `stopped`) and any
/// Apple Speech transcription-plugin run for the same id.
#[tauri::command]
pub async fn recorder_local_stt_stop(app: AppHandle, id: String) -> Result<(), LocalError> {
    if !crate::recorder::files::valid_recording_id(&id) {
        return Err(LocalError::new(
            "recording_unavailable",
            "Invalid recording session",
        ));
    }
    if let Some(job) = app.state::<LocalSttJobs>().take(&id) {
        if job.finish() {
            tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %id,
                operation = "tstt", phase = "stopped");
            let _ = app.emit(TRANSCRIPTION_EVENT, stopped_event(&id));
        }
        job.terminate();
    }
    app.listener2().stop_transcription(id).await;
    Ok(())
}

/// Hardware eligibility check for a desktop `tstt` model.
pub(crate) fn tstt_eligible(spec: &ModelSpec) -> bool {
    tstt_models::eligible(spec, tstt_models::current_host())
}

/// `<global_base>/models/tstt`.
pub(crate) fn tstt_models_root<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    use tauri_plugin_settings::SettingsPluginExt;
    let base = app.settings().global_base().map_err(|e| e.to_string())?;
    Ok(base.into_std_path_buf().join("models").join("tstt"))
}

fn tstt_ready_dir(app: &AppHandle, spec: &ModelSpec) -> Result<PathBuf, LocalError> {
    if !tstt_eligible(spec) {
        return Err(LocalError::new(
            "model_unavailable",
            format!("{} is unavailable on this device", spec.label),
        ));
    }
    let root = tstt_models_root(app).map_err(|e| LocalError::new("model_unavailable", e))?;
    let model_dir = tstt_models::model_dir(&root, spec);
    if !tstt_models::is_present(&model_dir, spec) {
        return Err(LocalError::new(
            "model_unavailable",
            format!("The {} model is not downloaded", spec.label),
        ));
    }
    Ok(model_dir)
}

fn start_tstt_transcription(
    app: &AppHandle,
    session_id: String,
    file_path: String,
    spec: &'static ModelSpec,
) -> Result<(), LocalError> {
    let model_dir = tstt_ready_dir(app, spec)?;
    let job = app.state::<LocalSttJobs>().register(&session_id)?;
    tauri::async_runtime::spawn(run_tstt_job(
        app.clone(),
        job,
        session_id,
        PathBuf::from(file_path),
        spec,
        model_dir,
    ));
    Ok(())
}

#[derive(Debug, PartialEq)]
enum TsttOutcome {
    Completed(Value),
    Failed {
        code: &'static str,
        error: String,
    },
    /// `recorder_local_stt_stop` (or app exit) ended it and already reported it.
    Stopped,
}

async fn run_tstt_job(
    app: AppHandle,
    job: Arc<ActiveJob>,
    session_id: String,
    audio: PathBuf,
    spec: &'static ModelSpec,
    model_dir: PathBuf,
) {
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
        operation = "tstt", model = spec.id, phase = "start");
    let outcome = run_tstt_in_process(&app, &job, &session_id, &audio, spec, &model_dir).await;
    let phase = match &outcome {
        TsttOutcome::Completed(_) => "completed",
        TsttOutcome::Failed { .. } => "failed",
        TsttOutcome::Stopped => "stopped",
    };
    match outcome {
        TsttOutcome::Completed(response) => {
            if job.finish() {
                let _ = app.emit(TRANSCRIPTION_EVENT, completed_event(&session_id, response));
            }
        }
        TsttOutcome::Failed { code, error } => {
            if job.finish() {
                tracing::warn!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
                    operation = "tstt", model = spec.id, error = %error);
                let _ = app.emit(TRANSCRIPTION_EVENT, failed_event(&session_id, code, &error));
            }
        }
        TsttOutcome::Stopped => {}
    }
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
        operation = "tstt", model = spec.id, phase);
    app.state::<LocalSttJobs>().remove(&session_id, &job);
}

fn tstt_failure(error: impl Into<String>) -> TsttOutcome {
    TsttOutcome::Failed {
        code: "unknown",
        error: error.into(),
    }
}

/// The request of a local `tstt` model after Stop. Like the live transcript, it follows the
/// language that is spoken.
fn tstt_request(spec: &ModelSpec) -> RequestSpec {
    RequestSpec {
        languages: vec![tstt_engine::AUTO_LANGUAGE.into()],
        ..RequestSpec::production(spec.id)
    }
}

async fn run_tstt_in_process(
    app: &AppHandle,
    job: &Arc<ActiveJob>,
    session_id: &str,
    audio: &Path,
    spec: &'static ModelSpec,
    model_dir: &Path,
) -> TsttOutcome {
    let model_dir = model_dir.to_path_buf();
    let audio_path = audio.to_path_buf();
    let RequestSpec {
        languages, model, ..
    } = tstt_request(spec);
    let app_for_blocking = app.clone();
    let job_for_blocking = job.clone();
    let session_for_blocking = session_id.to_string();

    if job.finished() {
        return TsttOutcome::Stopped;
    }
    let _ = app.emit(TRANSCRIPTION_EVENT, started_event(session_id));

    let res = tokio::task::spawn_blocking(move || {
        tstt_models::verify_model_integrity(&model_dir, spec)
            .map_err(|e| format!("model_unavailable: {e}"))?;
        let canonical_dir =
            std::fs::canonicalize(&model_dir).map_err(|e| format!("model_unavailable: {e}"))?;
        let model_file_name = spec
            .files
            .first()
            .map(|f| f.name)
            .ok_or_else(|| "model_unavailable: missing model file".to_string())?;
        let model_file = canonical_dir.join(model_file_name);
        let canonical_audio = std::fs::canonicalize(&audio_path)
            .ok()
            .filter(|p| std::fs::metadata(p).is_ok_and(|meta| meta.is_file()))
            .ok_or_else(|| "recording_unavailable: the staged recording is missing".to_string())?;
        if job_for_blocking.finished() {
            return Err("cancelled".to_string());
        }

        let mut last_fraction = -1.0f64;
        tstt_engine::transcribe_file(
            &model_file,
            &canonical_audio,
            &model,
            languages.first().map(String::as_str),
            &job_for_blocking.cancel,
            |fraction| {
                if (fraction - last_fraction).abs() >= 0.01 || fraction >= 1.0 {
                    last_fraction = fraction;
                    if !job_for_blocking.finished() {
                        let _ = app_for_blocking.emit(
                            TRANSCRIPTION_EVENT,
                            progress_event(&session_for_blocking, fraction),
                        );
                    }
                }
            },
        )
        .map_err(|e| match e {
            tstt_engine::TsttError::Cancelled => "cancelled".to_string(),
            tstt_engine::TsttError::ModelLoad(msg) => format!("model_unavailable: {msg}"),
            other => other.to_string(),
        })
    })
    .await;

    if job.finished() || job.cancel.load(Ordering::Relaxed) {
        return TsttOutcome::Stopped;
    }
    match res {
        Ok(Ok(response)) => match normalize_response(response) {
            Ok(normalized) => TsttOutcome::Completed(normalized),
            Err(error) => tstt_failure(format!("{} gave an unexpected result: {error}", spec.label)),
        },
        Ok(Err(err)) if err == "cancelled" => TsttOutcome::Stopped,
        Ok(Err(err)) => tstt_failure(err),
        Err(err) => tstt_failure(format!("{} task failed: {err}", spec.label)),
    }
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// Validates and normalizes `BatchResponse`: finite duration, 1 or 2 channels each with one
/// alternative, and timed words tagged with their channel index and `speaker: null`.
fn normalize_response(response: Value) -> Result<Value, String> {
    let metadata = response.get("metadata").ok_or("no metadata")?;
    let duration = metadata
        .get("duration")
        .and_then(finite)
        .filter(|duration| *duration >= 0.0)
        .ok_or("no duration")?;
    let channel_count = metadata
        .get("channels")
        .and_then(Value::as_u64)
        .filter(|count| (1..=2).contains(count))
        .ok_or("no channel count")?;
    let name = metadata
        .get("model_info")
        .and_then(|info| info.get("name"))
        .and_then(Value::as_str)
        .ok_or("no model name")?;
    let channels = response
        .get("results")
        .and_then(|results| results.get("channels"))
        .and_then(Value::as_array)
        .ok_or("no channels")?;
    if channels.len() as u64 != channel_count {
        return Err("a channel is missing".into());
    }
    let mut normalized = Vec::with_capacity(channels.len());
    for (index, channel) in channels.iter().enumerate() {
        let alternative = channel
            .get("alternatives")
            .and_then(Value::as_array)
            .and_then(|alternatives| alternatives.first())
            .ok_or("a channel has no transcript")?;
        let transcript = alternative
            .get("transcript")
            .and_then(Value::as_str)
            .ok_or("a channel has no transcript")?;
        let confidence = alternative
            .get("confidence")
            .and_then(finite)
            .unwrap_or(1.0);
        let mut words = Vec::new();
        for word in alternative
            .get("words")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default()
        {
            let text = word
                .get("word")
                .and_then(Value::as_str)
                .ok_or("a word has no text")?;
            let start = word
                .get("start")
                .and_then(finite)
                .ok_or("a word has no start")?;
            let end = word
                .get("end")
                .and_then(finite)
                .ok_or("a word has no end")?;
            if start < 0.0 || end < start {
                return Err("a word has no valid time".into());
            }
            let punctuated = word
                .get("punctuated_word")
                .and_then(Value::as_str)
                .unwrap_or(text);
            words.push(json!({
                "word": text,
                "start": start,
                "end": end,
                "confidence": word.get("confidence").and_then(finite).unwrap_or(1.0),
                "channel": index,
                "speaker": Value::Null,
                "punctuated_word": punctuated,
            }));
        }
        normalized.push(json!({ "alternatives": [{
            "transcript": transcript,
            "confidence": confidence,
            "words": words,
        }] }));
    }
    Ok(json!({
        "metadata": {
            "duration": duration,
            "channels": channel_count,
            "model_info": { "name": name },
        },
        "results": { "channels": normalized },
    }))
}

fn started_event(session_id: &str) -> Value {
    json!({ "type": "started", "session_id": session_id })
}

fn progress_event(session_id: &str, fraction: f64) -> Value {
    json!({
        "type": "progress",
        "session_id": session_id,
        "event": { "type": "progress", "percentage": fraction.clamp(0.0, 1.0), "partial_text": Value::Null },
    })
}

fn completed_event(session_id: &str, response: Value) -> Value {
    json!({ "type": "completed", "session_id": session_id, "response": response, "mode": "direct" })
}

fn stopped_event(session_id: &str) -> Value {
    json!({ "type": "stopped", "session_id": session_id })
}

fn failed_event(session_id: &str, code: &str, error: &str) -> Value {
    json!({ "type": "failed", "session_id": session_id, "code": code, "error": error })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_speech_transcription_params_map_in_process() {
        let params = apple_speech_transcription_params(
            "note".into(),
            "/staged/audio.mp3".into(),
        )
        .unwrap();
        assert!(matches!(
            params.provider,
            TranscriptionProvider::AppleSpeech
        ));
        assert_eq!(params.model, Some("apple-speech".into()));
        assert_eq!(params.languages, vec!["en".parse::<Language>().unwrap()]);
        assert_eq!(params.keywords, Vec::<String>::new());
        assert_eq!(params.base_url, "apple-speech://local");
        assert_eq!(params.session_id, "note");
        assert_eq!(params.file_path, "/staged/audio.mp3");
        assert!(params.api_key.is_empty());
        assert!(params.num_speakers.is_none());
        assert!(params.min_speakers.is_none());
        assert!(params.max_speakers.is_none());
    }

    #[test]
    fn tstt_models_follow_the_spoken_language_after_stop() {
        for spec in [&tstt_models::NANO, &tstt_models::TWO_B, &tstt_models::PARAKEET_110M] {
            let request = tstt_request(spec);
            assert_eq!(request.languages, [tstt_engine::AUTO_LANGUAGE], "{}", spec.id);
            assert_eq!(request.model, spec.id);
            assert!(request.keywords.is_empty());
        }
        // Apple Speech needs a language to choose its model.
        assert_eq!(RequestSpec::production(APPLE_SPEECH_MODEL_ID).languages, ["en"]);

        // The transcription itself takes its language from that request and from nowhere else.
        let run = include_str!("local.rs")
            .split("async fn run_tstt_in_process(")
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .expect("run_tstt_in_process body");
        assert!(run.contains("= tstt_request(spec);"));
        assert!(run.contains("languages.first().map(String::as_str),"));
        assert!(!run.contains("RequestSpec::production"));
    }

    #[test]
    fn local_stt_command_accepts_only_apple_speech_and_tstt_models() {
        let apple: LocalSttModel =
            serde_json::from_value(serde_json::json!("apple-speech")).unwrap();
        assert_eq!(apple, LocalSttModel::AppleSpeech);
        assert_eq!(apple.tstt_spec(), None);

        let two_b: LocalSttModel =
            serde_json::from_value(serde_json::json!("cohere-transcribe-2.0")).unwrap();
        assert_eq!(two_b, LocalSttModel::Cohere2B);
        assert_eq!(two_b.tstt_spec(), Some(&tstt_models::TWO_B));
        assert_eq!(two_b.as_str(), "cohere-transcribe-2.0");

        let nano: LocalSttModel =
            serde_json::from_value(serde_json::json!("cohere-transcribe-2.0-nano")).unwrap();
        assert_eq!(nano, LocalSttModel::CohereNano);
        assert_eq!(nano.tstt_spec(), Some(&tstt_models::NANO));

        let parakeet: LocalSttModel =
            serde_json::from_value(serde_json::json!("parakeet-tdt-110m-en")).unwrap();
        assert_eq!(parakeet, LocalSttModel::Parakeet110m);
        assert_eq!(parakeet.tstt_spec(), Some(&tstt_models::PARAKEET_110M));

        for retired_or_invalid in [
            "QuantizedTinyEn",
            "QuantizedLargeTurbo",
            "soniqo-parakeet-batch",
            "soniqo-parakeet-streaming",
            "cohere-transcribe-2.0-8bit",
            "mlx-community/cohere-transcribe-2.0-nano-8bit",
            "",
        ] {
            assert!(
                serde_json::from_value::<LocalSttModel>(serde_json::json!(retired_or_invalid))
                    .is_err(),
                "{retired_or_invalid}"
            );
        }
    }

    fn batch_response(channels: Value) -> Value {
        serde_json::json!({
            "metadata": { "duration": 61.5, "channels": 2, "model_info": { "name": "cohere-transcribe-2.0" } },
            "results": { "channels": channels },
        })
    }

    #[test]
    fn a_stereo_result_keeps_both_channels_and_tags_each_word() {
        let response = batch_response(serde_json::json!([
            { "alternatives": [{ "transcript": "Hi there.", "confidence": 1.0, "words": [
                { "word": "Hi", "start": 0.1, "end": 0.3, "confidence": 1.0, "punctuated_word": "Hi" },
                { "word": "there", "start": 0.3, "end": 0.6, "confidence": 1.0, "punctuated_word": "there." },
            ] }] },
            { "alternatives": [{ "transcript": "", "confidence": 1.0, "words": [] }] },
        ]));
        let normalized = normalize_response(response).unwrap();
        assert_eq!(normalized["metadata"]["duration"], 61.5);
        assert_eq!(normalized["metadata"]["channels"], 2);
        assert_eq!(
            normalized["metadata"]["model_info"]["name"],
            "cohere-transcribe-2.0"
        );
        let channels = normalized["results"]["channels"].as_array().unwrap();
        assert_eq!(channels.len(), 2);
        let words = channels[0]["alternatives"][0]["words"].as_array().unwrap();
        assert_eq!(words[1]["punctuated_word"], "there.");
        assert_eq!(words[1]["channel"], 0);
        assert!(words[1]["speaker"].is_null());
        assert_eq!(channels[1]["alternatives"][0]["transcript"], "");
    }

    #[test]
    fn a_malformed_result_is_refused() {
        let word = |start: f64, end: f64| {
            serde_json::json!({ "alternatives": [{ "transcript": "a",
            "words": [{ "word": "a", "start": start, "end": end }] }] })
        };
        for bad in [
            batch_response(serde_json::json!([word(0.0, 1.0)])),
            batch_response(serde_json::json!([word(0.0, 1.0), word(2.0, 1.0)])),
            batch_response(serde_json::json!([word(0.0, 1.0), word(-1.0, 1.0)])),
            batch_response(serde_json::json!([word(0.0, 1.0), { "alternatives": [] }])),
            serde_json::json!({ "metadata": { "duration": -1, "channels": 1, "model_info": { "name": "x" } },
                "results": { "channels": [word(0.0, 1.0)] } }),
            serde_json::json!({ "metadata": { "duration": 1, "channels": 3, "model_info": { "name": "x" } },
                "results": { "channels": [word(0.0, 1.0), word(0.0, 1.0), word(0.0, 1.0)] } }),
            serde_json::json!({ "results": { "channels": [] } }),
        ] {
            assert!(normalize_response(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn events_have_the_transcription_plugins_shape() {
        assert_eq!(
            started_event("n"),
            serde_json::json!({ "type": "started", "session_id": "n" })
        );
        assert_eq!(
            progress_event("n", 1.5),
            serde_json::json!({ "type": "progress", "session_id": "n",
                "event": { "type": "progress", "percentage": 1.0, "partial_text": null } })
        );
        assert_eq!(
            completed_event("n", serde_json::json!({ "r": 1 })),
            serde_json::json!({ "type": "completed", "session_id": "n", "response": { "r": 1 }, "mode": "direct" })
        );
        assert_eq!(
            stopped_event("n"),
            serde_json::json!({ "type": "stopped", "session_id": "n" })
        );
        assert_eq!(
            failed_event("n", "timed_out", "late"),
            serde_json::json!({ "type": "failed", "session_id": "n", "code": "timed_out", "error": "late" })
        );
    }

    #[test]
    fn a_job_has_one_terminal_event_and_one_entry_per_note() {
        let jobs = LocalSttJobs::default();
        let job = jobs.register("note").unwrap();
        assert_eq!(jobs.register("note").unwrap_err().code, "start_failed");
        assert!(!job.finished());
        assert!(job.finish(), "the first terminal event is emitted");
        assert!(!job.finish(), "a second one is not");

        let other = jobs.register("other").unwrap();
        let stale = Arc::new(ActiveJob::default());
        jobs.remove("other", &stale);
        assert!(jobs
            .take("other")
            .is_some_and(|taken| Arc::ptr_eq(&taken, &other)));
        assert!(jobs.take("other").is_none());

        jobs.remove("note", &job);
        let again = jobs.register("note").unwrap();
        jobs.kill_all();
        assert!(again.finished(), "app exit ends the job without an event");
        assert!(jobs.take("note").is_none());
    }
}
