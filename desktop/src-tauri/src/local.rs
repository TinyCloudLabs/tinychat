//! Exo-owned commands: the webview supplies identifiers, never paths or hosts.

use anlg_language::Language;
use anlg_transcribe_speechanalyzer::{
    AppleSpeechModel, ModelDownloadState as AppleSpeechDownloadState,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use exo_local_transcription::request::RequestSpec;
use serde::Serialize;
use serde_json::{json, Value};

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_local_stt::{LocalModel, LocalSttPluginExt, SoniqoModel, WhisperModel};
use tauri_plugin_transcription::{
    Listener2PluginExt, ListenerPluginExt, TranscriptionParams, TranscriptionProvider,
};

use crate::cohere_models::{self, HelperPaths, ModelSpec};
use crate::session_audio;

pub(crate) const APPLE_SPEECH_MODEL_ID: &str = anlg_transcribe_speechanalyzer::MODEL_ID;

/// Non-Whisper local models the desktop recorder runs without a Whisper server: Parakeet and
/// Apple Speech in this process, Cohere Transcribe 2.0 in the `exo-cohere-asr` helper.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum LocalSttModel {
    #[serde(rename = "soniqo-parakeet-batch")]
    ParakeetBatch,
    #[serde(rename = "apple-speech")]
    AppleSpeech,
    #[serde(rename = "cohere-transcribe-2.0-nano")]
    CohereNano,
    #[serde(rename = "cohere-transcribe-2.0")]
    Cohere2B,
}

impl LocalSttModel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ParakeetBatch => SoniqoModel::ParakeetBatch.as_str(),
            Self::AppleSpeech => APPLE_SPEECH_MODEL_ID,
            Self::CohereNano => cohere_models::NANO_ID,
            Self::Cohere2B => cohere_models::TWO_B_ID,
        }
    }

    /// The pinned files of a Cohere model; `None` for the in-process engines.
    pub fn cohere_spec(self) -> Option<&'static ModelSpec> {
        match self {
            Self::CohereNano => Some(&cohere_models::NANO),
            Self::Cohere2B => Some(&cohere_models::TWO_B),
            Self::ParakeetBatch | Self::AppleSpeech => None,
        }
    }
}

/// Soniqo runs in this process. The transcription request takes this in place of a server URL
/// (`anlg_transcribe_soniqo::LOCAL_BASE_URL`); the Soniqo batch runner does not read it.
const SONIQO_LOCAL_URL: &str = "soniqo://local";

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

/// A voice note is stored outside the vault, but only its guarded staged copy
/// in vault/sessions may be passed to the plugin. The note ID remains the
/// transcription event/cancellation ID.
#[tauri::command]
pub async fn recorder_whisper_start(
    app: AppHandle,
    id: String,
    stage_id: String,
    model: WhisperModel,
) -> Result<(), LocalError> {
    if crate::recorder::files::valid_recording_id(&id) {
        tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %id, operation = "whisper", phase = "start");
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
    let result = start_whisper_transcription(&app, id.clone(), file_path, model).await;
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %id, operation = "whisper",
        phase = if result.is_ok() { "submitted" } else { "failed" });
    result
}

async fn start_whisper_transcription(
    app: &AppHandle,
    session_id: String,
    file_path: String,
    model: WhisperModel,
) -> Result<(), LocalError> {
    // The extension returns its own in-process server's bound URL; native
    // validation forbids redirection to any non-loopback endpoint.
    let raw_url = app
        .local_stt()
        .start_server(LocalModel::Whisper(model.clone()))
        .await
        .map_err(|e| LocalError::new("server_unavailable", e.to_string()))?;
    let base_url = crate::local_url::trusted_whisper_url(&raw_url).ok_or_else(|| {
        LocalError::new(
            "server_unavailable",
            "The Whisper server did not bind to loopback",
        )
    })?;
    let params = whisper_transcription_params(model, session_id, file_path, base_url)?;
    app.listener2()
        .start_transcription(params)
        .await
        .map_err(|e| LocalError::new("start_failed", e.to_string()))
}

/// Build the app request from the same pure production spec used by the runner.
fn whisper_transcription_params(
    model: WhisperModel,
    session_id: String,
    file_path: String,
    base_url: String,
) -> Result<TranscriptionParams, LocalError> {
    params_from_request(
        RequestSpec::production(model.to_string()),
        session_id,
        file_path,
        base_url,
    )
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

fn params_from_request(
    request: RequestSpec,
    session_id: String,
    file_path: String,
    base_url: String,
) -> Result<TranscriptionParams, LocalError> {
    let RequestSpec {
        languages,
        model,
        keywords,
    } = request;
    let languages = parse_languages(languages)?;
    Ok(TranscriptionParams {
        session_id,
        provider: TranscriptionProvider::WhisperLocal,
        file_path,
        model: Some(model),
        base_url,
        api_key: String::new(),
        languages,
        keywords,
        num_speakers: None,
        min_speakers: None,
        max_speakers: None,
    })
}

/// Local STT without a Whisper server (`Parakeet`, `Apple Speech` or `Cohere Transcribe 2.0`) on
/// the staged recording, after the recording stopped. The same admission as
/// `recorder_whisper_start`; no server is started or stopped, so a Whisper server that another job
/// holds keeps running.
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

async fn ensure_local_stt_ready(app: &AppHandle, model: LocalSttModel) -> Result<(), LocalError> {
    match model {
        LocalSttModel::CohereNano | LocalSttModel::Cohere2B => {
            let spec = model.cohere_spec().expect("a Cohere model");
            cohere_ready(app, spec).map(|_| ())
        }
        LocalSttModel::ParakeetBatch => {
            // Without the model on disk the bridge would start downloading it inside the transcription.
            let downloaded = app
                .local_stt()
                .is_model_downloaded(&LocalModel::Soniqo(SoniqoModel::ParakeetBatch))
                .await
                .map_err(|e| LocalError::new("model_unavailable", e.to_string()))?;
            if !downloaded {
                return Err(LocalError::new(
                    "model_unavailable",
                    "The Parakeet model is not downloaded",
                ));
            }
            Ok(())
        }
        LocalSttModel::AppleSpeech => {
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
    }
}

async fn start_local_stt_transcription(
    app: &AppHandle,
    session_id: String,
    file_path: String,
    model: LocalSttModel,
) -> Result<(), LocalError> {
    if let Some(spec) = model.cohere_spec() {
        return start_cohere_transcription(app, session_id, file_path, spec);
    }
    ensure_local_stt_ready(app, model).await?;
    let params = local_stt_transcription_params(model, session_id, file_path)?;
    app.listener2()
        .start_transcription(params)
        .await
        .map_err(|e| LocalError::new("start_failed", e.to_string()))
}

/// The same production request as Whisper (English, no keywords), for Soniqo or Apple Speech.
fn local_stt_transcription_params(
    model: LocalSttModel,
    session_id: String,
    file_path: String,
) -> Result<TranscriptionParams, LocalError> {
    let (provider, base_url) = match model {
        LocalSttModel::ParakeetBatch => {
            (TranscriptionProvider::Soniqo, SONIQO_LOCAL_URL.to_string())
        }
        LocalSttModel::AppleSpeech => (
            TranscriptionProvider::AppleSpeech,
            anlg_transcribe_speechanalyzer::LOCAL_BASE_URL.to_string(),
        ),
        LocalSttModel::CohereNano | LocalSttModel::Cohere2B => {
            return Err(LocalError::new(
                "start_failed",
                "Cohere Transcribe runs in its own helper, not the transcription plugin",
            ))
        }
    };
    let mut params = params_from_request(
        RequestSpec::production(model.as_str()),
        session_id,
        file_path,
        base_url,
    )?;
    params.provider = provider;
    Ok(params)
}

// --- Cohere Transcribe 2.0 (`exo-cohere-asr`) ------------------------------------------------

/// The transcription plugin's event: Cohere jobs report on it like the plugin's own runs.
const TRANSCRIPTION_EVENT: &str = "plugin:transcription:transcription-event";
/// The helper's whole stdout; a completed line carries the transcript, so 8 hours of stereo fit.
const COHERE_STDOUT_LIMIT: u64 = 256 * 1024 * 1024;
/// A helper that writes nothing for this long (no progress line) is stopped.
const COHERE_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// After SIGTERM, how long before SIGKILL.
const COHERE_STOP_GRACE: Duration = Duration::from_secs(2);
const COHERE_EXIT_WAIT: Duration = Duration::from_secs(10);

/// Running Cohere helpers by note id. Managed in `lib.rs`; every job is ended on app exit.
#[derive(Default)]
pub struct LocalSttJobs {
    jobs: Mutex<HashMap<String, Arc<ActiveJob>>>,
}

#[derive(Debug, Default)]
pub struct ActiveJob {
    /// Wakes the job's stopper.
    kill: tokio::sync::Notify,
    /// Set by the first terminal event (completed, failed or stopped): a job reports one.
    terminal: AtomicBool,
    /// Set on cancellation for in-process `tstt-engine` jobs.
    cancel: AtomicBool,
    /// The helper's pid while it runs; 0 before it starts and after it exits.
    pid: AtomicU32,
}

impl ActiveJob {
    /// True for the first caller only: that caller emits the job's terminal event.
    fn finish(&self) -> bool {
        !self.terminal.swap(true, Ordering::SeqCst)
    }

    fn finished(&self) -> bool {
        self.terminal.load(Ordering::SeqCst)
    }

    /// Cancels in-process `tstt-engine` decoding or sends SIGTERM to a running helper.
    fn terminate(&self) {
        self.cancel.store(true, Ordering::Relaxed);
        signal_pid(self.pid.load(Ordering::SeqCst), SIGTERM);
        self.kill.notify_one();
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

    /// App exit: every helper gets SIGTERM now; no event is emitted.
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

const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

#[cfg(unix)]
fn signal_pid(pid: u32, signal: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(pid) = i32::try_from(pid) {
        if pid > 0 {
            // SAFETY: kill(2) on the pid of this job's own child, cleared once it is reaped.
            unsafe {
                kill(pid, signal);
            }
        }
    }
}

#[cfg(not(unix))]
fn signal_pid(_pid: u32, _signal: i32) {}

/// Ends every Cohere helper; called on `RunEvent::Exit`.
pub fn kill_local_stt_jobs<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(jobs) = app.try_state::<LocalSttJobs>() {
        jobs.kill_all();
    }
}

/// Stops a note's local transcription: its Cohere helper if one runs (emitting `stopped`), and
/// any transcription-plugin run for the same id.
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
                operation = "cohere", phase = "stopped");
            let _ = app.emit(TRANSCRIPTION_EVENT, stopped_event(&id));
        }
        job.terminate();
    }
    app.listener2().stop_transcription(id).await;
    Ok(())
}

/// The installed helper, if this build has it: next to the app binary, its shaders in the
/// app's resources.
pub(crate) fn cohere_helper<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<HelperPaths> {
    let exe = std::env::current_exe().ok()?;
    let resources = app.path().resource_dir().ok()?;
    cohere_models::helper_paths(exe.parent()?, &resources)
}

/// Apple silicon, macOS 15+, the model's memory, and the helper: the model is offered.
pub(crate) fn cohere_eligible<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    spec: &ModelSpec,
) -> bool {
    cohere_models::eligible(
        spec,
        cohere_models::current_host(),
        cohere_helper(app).is_some(),
    )
}

/// `<global_base>/models/cohere`.
pub(crate) fn cohere_models_root<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    use tauri_plugin_settings::SettingsPluginExt;
    let base = app.settings().global_base().map_err(|e| e.to_string())?;
    Ok(base.into_std_path_buf().join("models").join("cohere"))
}

struct CohereReady {
    helper: Option<HelperPaths>,
    root: PathBuf,
    model_dir: PathBuf,
}

fn cohere_ready(app: &AppHandle, spec: &ModelSpec) -> Result<CohereReady, LocalError> {
    let unavailable = || {
        LocalError::new(
            "model_unavailable",
            format!("{} is unavailable on this device", spec.label),
        )
    };
    let helper = if spec.is_tstt {
        None
    } else {
        Some(cohere_helper(app).ok_or_else(unavailable)?)
    };
    if !cohere_models::eligible(spec, cohere_models::current_host(), helper.is_some()) {
        return Err(unavailable());
    }
    let root = cohere_models_root(app).map_err(|e| LocalError::new("model_unavailable", e))?;
    let model_dir = cohere_models::model_dir(&root, spec);
    if !cohere_models::is_present(&model_dir, spec) {
        return Err(LocalError::new(
            "model_unavailable",
            format!("The {} model is not downloaded", spec.label),
        ));
    }
    Ok(CohereReady {
        helper,
        root,
        model_dir,
    })
}

fn start_cohere_transcription(
    app: &AppHandle,
    session_id: String,
    file_path: String,
    spec: &'static ModelSpec,
) -> Result<(), LocalError> {
    let ready = cohere_ready(app, spec)?;
    let job = app.state::<LocalSttJobs>().register(&session_id)?;
    tauri::async_runtime::spawn(run_cohere_job(
        app.clone(),
        job,
        session_id,
        PathBuf::from(file_path),
        spec,
        ready,
    ));
    Ok(())
}

/// How a helper run ended, before its event.
#[derive(Debug, PartialEq)]
enum CohereOutcome {
    Completed(Value),
    Failed {
        code: &'static str,
        error: String,
    },
    /// `recorder_local_stt_stop` (or app exit) ended it and already reported it.
    Stopped,
}

async fn run_cohere_job(
    app: AppHandle,
    job: Arc<ActiveJob>,
    session_id: String,
    audio: PathBuf,
    spec: &'static ModelSpec,
    ready: CohereReady,
) {
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
        operation = "cohere", model = spec.id, phase = "start");
    let outcome = if spec.is_tstt {
        run_tstt_in_process(&app, &job, &session_id, &audio, spec, &ready).await
    } else {
        run_cohere_helper(&app, &job, &session_id, &audio, spec, &ready).await
    };
    let phase = match &outcome {
        CohereOutcome::Completed(_) => "completed",
        CohereOutcome::Failed { .. } => "failed",
        CohereOutcome::Stopped => "stopped",
    };
    match outcome {
        CohereOutcome::Completed(response) => {
            if job.finish() {
                let _ = app.emit(TRANSCRIPTION_EVENT, completed_event(&session_id, response));
            }
        }
        CohereOutcome::Failed { code, error } => {
            if job.finish() {
                tracing::warn!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
                    operation = "cohere", model = spec.id, error = %error);
                let _ = app.emit(TRANSCRIPTION_EVENT, failed_event(&session_id, code, &error));
            }
        }
        CohereOutcome::Stopped => {}
    }
    tracing::info!(target: "exo_dev::whisper", kind = "pipeline", source_id = %session_id,
        operation = "cohere", model = spec.id, phase);
    app.state::<LocalSttJobs>().remove(&session_id, &job);
}

fn cohere_failure(error: impl Into<String>) -> CohereOutcome {
    CohereOutcome::Failed {
        code: "unknown",
        error: error.into(),
    }
}

/// The helper's arguments: canonical local paths only, English as every local engine.
fn cohere_args(model_dir: &Path, audio: &Path, spec: &ModelSpec) -> Vec<std::ffi::OsString> {
    let language = RequestSpec::production(spec.id)
        .languages
        .into_iter()
        .next()
        .unwrap_or_else(|| "auto".into());
    vec![
        "--model-dir".into(),
        model_dir.as_os_str().to_owned(),
        "--audio".into(),
        audio.as_os_str().to_owned(),
        "--model-id".into(),
        spec.id.into(),
        "--language".into(),
        language.into(),
        "--word-timestamps".into(),
    ]
}

async fn run_tstt_in_process(
    app: &AppHandle,
    job: &Arc<ActiveJob>,
    session_id: &str,
    audio: &Path,
    spec: &'static ModelSpec,
    ready: &CohereReady,
) -> CohereOutcome {
    let model_dir = ready.model_dir.clone();
    let audio_path = audio.to_path_buf();
    let language = RequestSpec::production(spec.id)
        .languages
        .into_iter()
        .next();
    let app_for_blocking = app.clone();
    let job_for_blocking = job.clone();
    let session_for_blocking = session_id.to_string();

    if job.finished() {
        return CohereOutcome::Stopped;
    }
    let _ = app.emit(TRANSCRIPTION_EVENT, started_event(session_id));

    let res = tokio::task::spawn_blocking(move || {
        cohere_models::verify_model_integrity(&model_dir, spec)
            .map_err(|e| format!("model_unavailable: {e}. Download the model again."))?;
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
            spec.id,
            language.as_deref(),
            &job_for_blocking.cancel,
            |fraction| {
                if (fraction - last_fraction).abs() >= 0.01 || fraction >= 1.0 {
                    last_fraction = fraction;
                    if !job_for_blocking.finished() {
                        let _ = app_for_blocking
                            .emit(TRANSCRIPTION_EVENT, progress_event(&session_for_blocking, fraction));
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
        return CohereOutcome::Stopped;
    }
    match res {
        Ok(Ok(response)) => match normalize_response(response) {
            Ok(normalized) => CohereOutcome::Completed(normalized),
            Err(error) => cohere_failure(format!("Cohere Transcribe gave an unexpected result: {error}")),
        },
        Ok(Err(err)) if err == "cancelled" => CohereOutcome::Stopped,
        Ok(Err(err)) => cohere_failure(err),
        Err(err) => cohere_failure(format!("Cohere Transcribe task failed: {err}")),
    }
}

async fn run_cohere_helper(
    app: &AppHandle,
    job: &Arc<ActiveJob>,
    session_id: &str,
    audio: &Path,
    spec: &'static ModelSpec,
    ready: &CohereReady,
) -> CohereOutcome {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};

    let Some(helper) = &ready.helper else {
        return cohere_failure("model_unavailable: Cohere helper binary missing");
    };
    // Every spawn re-reads all five files: their exact sizes and SHA-256 digests.
    let model_dir = ready.model_dir.clone();
    let verified = tokio::task::spawn_blocking(move || {
        cohere_models::verify_model_integrity(&model_dir, spec)?;
        std::fs::canonicalize(&model_dir).map_err(|e| e.to_string())
    })
    .await;
    let model_dir = match verified {
        Ok(Ok(dir)) => dir,
        Ok(Err(error)) => {
            return cohere_failure(format!(
                "model_unavailable: {error}. Download the model again."
            ))
        }
        Err(error) => return cohere_failure(format!("model_unavailable: {error}")),
    };
    let audio = match std::fs::canonicalize(audio) {
        Ok(path) if std::fs::metadata(&path).is_ok_and(|meta| meta.is_file()) => path,
        _ => return cohere_failure("recording_unavailable: the staged recording is missing"),
    };
    if job.finished() {
        return CohereOutcome::Stopped;
    }
    // MLX's last fallback for its shaders is default.metallib in the working directory.
    let working_dir = helper
        .metallib
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| ready.root.clone());
    let mut command = tokio::process::Command::new(&helper.binary);
    command
        .args(cohere_args(&model_dir, &audio, spec))
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &ready.root)
        .env("HF_HUB_OFFLINE", "1")
        .current_dir(working_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return cohere_failure(format!("start_failed: {error}")),
    };
    job.pid.store(child.id().unwrap_or(0), Ordering::SeqCst);
    if job.finished() {
        // Stopped while starting: the stop saw no pid yet.
        job.terminate();
    }
    let stopper = {
        let job = job.clone();
        tauri::async_runtime::spawn(async move {
            job.kill.notified().await;
            let pid = job.pid.load(Ordering::SeqCst);
            if pid == 0 {
                return;
            }
            signal_pid(pid, SIGTERM);
            tokio::time::sleep(COHERE_STOP_GRACE).await;
            signal_pid(job.pid.load(Ordering::SeqCst), SIGKILL);
        })
    };
    // Its stderr has no transcript; it is read so the helper never blocks on it, and dropped.
    if let Some(mut stderr) = child.stderr.take() {
        tauri::async_runtime::spawn(async move {
            let mut sink = [0u8; 4096];
            while matches!(stderr.read(&mut sink).await, Ok(n) if n > 0) {}
        });
    }
    let _ = app.emit(TRANSCRIPTION_EVENT, started_event(session_id));

    let mut result: Option<CohereOutcome> = None;
    if let Some(stdout) = child.stdout.take() {
        let mut reader = tokio::io::BufReader::new(stdout.take(COHERE_STDOUT_LIMIT));
        let mut line = Vec::new();
        loop {
            line.clear();
            match tokio::time::timeout(COHERE_IDLE_TIMEOUT, reader.read_until(b'\n', &mut line))
                .await
            {
                Err(_) => {
                    result = Some(CohereOutcome::Failed {
                        code: "timed_out",
                        error: "Cohere Transcribe stopped responding".into(),
                    });
                    job.terminate();
                    break;
                }
                Ok(Err(error)) => {
                    result = Some(cohere_failure(format!(
                        "Reading Cohere Transcribe: {error}"
                    )));
                    break;
                }
                Ok(Ok(0)) => break,
                Ok(Ok(_)) => {}
            }
            if line.last() != Some(&b'\n') {
                result = Some(cohere_failure(
                    "Cohere Transcribe wrote an incomplete result",
                ));
                job.terminate();
                break;
            }
            match parse_helper_line(&line) {
                Ok(HelperLine::Progress(fraction)) => {
                    if !job.finished() {
                        let _ = app.emit(TRANSCRIPTION_EVENT, progress_event(session_id, fraction));
                    }
                }
                Ok(HelperLine::Completed(response)) => {
                    result = Some(match normalize_response(response) {
                        Ok(response) => CohereOutcome::Completed(response),
                        Err(error) => cohere_failure(format!("Cohere Transcribe: {error}")),
                    });
                }
                Ok(HelperLine::Error { code, message }) => {
                    result = Some(cohere_failure(format!("{code}: {message}")));
                }
                Err(error) => {
                    result = Some(cohere_failure(format!("Cohere Transcribe: {error}")));
                    job.terminate();
                    break;
                }
            }
        }
    }
    let status = match tokio::time::timeout(COHERE_EXIT_WAIT, child.wait()).await {
        Ok(status) => status.ok(),
        Err(_) => {
            let _ = child.start_kill();
            child.wait().await.ok()
        }
    };
    job.pid.store(0, Ordering::SeqCst);
    job.kill.notify_one();
    let _ = stopper.await;
    if job.finished() {
        return CohereOutcome::Stopped;
    }
    match (result, status) {
        (Some(CohereOutcome::Completed(response)), Some(status)) if status.success() => {
            CohereOutcome::Completed(response)
        }
        (Some(CohereOutcome::Completed(_)), status) => cohere_failure(format!(
            "Cohere Transcribe exited with {}",
            exit_label(status)
        )),
        (Some(failure), _) => failure,
        (None, status) => cohere_failure(format!(
            "Cohere Transcribe exited with {} before a result",
            exit_label(status)
        )),
    }
}

fn exit_label(status: Option<std::process::ExitStatus>) -> String {
    match status {
        Some(status) => match status.code() {
            Some(code) => format!("code {code}"),
            None => "a signal".into(),
        },
        None => "an unknown status".into(),
    }
}

/// One line of the helper's stdout.
#[derive(Debug, PartialEq)]
enum HelperLine {
    Progress(f64),
    Completed(Value),
    Error { code: String, message: String },
}

fn parse_helper_line(line: &[u8]) -> Result<HelperLine, String> {
    let value: Value =
        serde_json::from_slice(line).map_err(|_| "an unreadable output line".to_string())?;
    match value.get("type").and_then(Value::as_str) {
        Some("progress") => value
            .get("percentage")
            .and_then(Value::as_f64)
            .filter(|fraction| fraction.is_finite())
            .map(|fraction| HelperLine::Progress(fraction.clamp(0.0, 1.0)))
            .ok_or_else(|| "a progress line without a fraction".into()),
        Some("completed") => value
            .get("response")
            .cloned()
            .map(HelperLine::Completed)
            .ok_or_else(|| "a result without a response".into()),
        Some("error") => {
            let text = |key: &str| {
                value
                    .get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .chars()
                    .take(300)
                    .collect::<String>()
            };
            Ok(HelperLine::Error {
                code: Some(text("code"))
                    .filter(|code| {
                        !code.is_empty()
                            && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                    })
                    .unwrap_or_else(|| "helper_error".into()),
                message: text("message"),
            })
        }
        _ => Err("an unknown output line".into()),
    }
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// The helper's `BatchResponse`, rebuilt with only the fields the app reads, each checked:
/// a finite duration, 1 or 2 channels each with one alternative, and timed words. Every word
/// gets its channel index and `speaker: null`, as the plugin's own responses have.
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
    fn whisper_transcription_params_maps_production_request_exactly() {
        let model = WhisperModel::QuantizedSmall;
        let params = whisper_transcription_params(
            model,
            "note".into(),
            "/staged/audio.mp3".into(),
            "http://127.0.0.1:1234/v1".into(),
        )
        .unwrap();
        assert!(matches!(
            params.provider,
            TranscriptionProvider::WhisperLocal
        ));
        assert_eq!(params.languages, vec!["en".parse::<Language>().unwrap()]);
        assert_eq!(params.keywords, Vec::<String>::new());
        assert_eq!(params.model, Some("QuantizedSmall".into()));
        assert_eq!(params.session_id, "note");
        assert_eq!(params.file_path, "/staged/audio.mp3");
        assert_eq!(params.base_url, "http://127.0.0.1:1234/v1");
        assert!(params.api_key.is_empty());
        assert!(params.num_speakers.is_none());
        assert!(params.min_speakers.is_none());
        assert!(params.max_speakers.is_none());
    }

    #[test]
    fn whisper_transcription_params_maps_languages_and_keywords_from_shared_spec() {
        let params = params_from_request(
            RequestSpec {
                languages: vec!["fr".into(), "en".into()],
                model: "QuantizedLargeTurbo".into(),
                keywords: vec!["TinyCloud".into()],
            },
            "note".into(),
            "/staged/audio.mp3".into(),
            "http://127.0.0.1:1234/v1".into(),
        )
        .unwrap();
        assert_eq!(
            params.languages,
            vec![
                "fr".parse::<Language>().unwrap(),
                "en".parse::<Language>().unwrap()
            ]
        );
        assert_eq!(params.keywords, vec!["TinyCloud"]);
        assert_eq!(params.model, Some("QuantizedLargeTurbo".into()));
        assert!(matches!(
            params.provider,
            TranscriptionProvider::WhisperLocal
        ));
    }

    #[test]
    fn local_stt_transcription_params_map_parakeet_to_soniqo_in_process() {
        let params = local_stt_transcription_params(
            LocalSttModel::ParakeetBatch,
            "note".into(),
            "/staged/audio.mp3".into(),
        )
        .unwrap();
        assert!(matches!(params.provider, TranscriptionProvider::Soniqo));
        assert_eq!(params.model, Some("soniqo-parakeet-batch".into()));
        assert_eq!(params.languages, vec!["en".parse::<Language>().unwrap()]);
        assert_eq!(params.keywords, Vec::<String>::new());
        assert_eq!(params.base_url, "soniqo://local");
        assert_eq!(params.session_id, "note");
        assert_eq!(params.file_path, "/staged/audio.mp3");
        assert!(params.api_key.is_empty());
        assert!(params.num_speakers.is_none());
        assert!(params.min_speakers.is_none());
        assert!(params.max_speakers.is_none());
    }

    #[test]
    fn local_stt_transcription_params_map_apple_speech_in_process() {
        let params = local_stt_transcription_params(
            LocalSttModel::AppleSpeech,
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
    fn the_local_stt_command_accepts_parakeet_apple_speech_and_cohere_only() {
        let parakeet: LocalSttModel =
            serde_json::from_value(serde_json::json!("soniqo-parakeet-batch")).unwrap();
        assert_eq!(parakeet, LocalSttModel::ParakeetBatch);
        let apple: LocalSttModel =
            serde_json::from_value(serde_json::json!("apple-speech")).unwrap();
        assert_eq!(apple, LocalSttModel::AppleSpeech);
        let nano: LocalSttModel =
            serde_json::from_value(serde_json::json!("cohere-transcribe-2.0-nano")).unwrap();
        assert_eq!(nano, LocalSttModel::CohereNano);
        assert_eq!(nano.cohere_spec(), Some(&cohere_models::NANO));
        let two_b: LocalSttModel =
            serde_json::from_value(serde_json::json!("cohere-transcribe-2.0")).unwrap();
        assert_eq!(two_b, LocalSttModel::Cohere2B);
        assert_eq!(two_b.cohere_spec(), Some(&cohere_models::TWO_B));
        assert_eq!(two_b.as_str(), "cohere-transcribe-2.0");
        assert_eq!(parakeet.cohere_spec(), None);
        assert_eq!(apple.cohere_spec(), None);
        for other in [
            "QuantizedTinyEn",
            "soniqo-parakeet-streaming",
            "cohere-transcribe-2.0-8bit",
            "mlx-community/cohere-transcribe-2.0-nano-8bit",
            "",
        ] {
            assert!(
                serde_json::from_value::<LocalSttModel>(serde_json::json!(other)).is_err(),
                "{other}"
            );
        }
    }
    #[test]
    fn cohere_models_never_go_to_the_transcription_plugin() {
        for model in [LocalSttModel::CohereNano, LocalSttModel::Cohere2B] {
            let error =
                local_stt_transcription_params(model, "note".into(), "/a.mp3".into()).unwrap_err();
            assert_eq!(error.code, "start_failed");
        }
    }

    #[test]
    fn cohere_helper_gets_canonical_paths_english_and_word_times() {
        let args = cohere_args(
            Path::new("/models/cohere/cohere-transcribe-2.0-nano"),
            Path::new("/vault/sessions/n/whisper-x/audio.mp3"),
            &cohere_models::NANO,
        );
        let args: Vec<_> = args.iter().map(|a| a.to_str().unwrap()).collect();
        assert_eq!(
            args,
            [
                "--model-dir",
                "/models/cohere/cohere-transcribe-2.0-nano",
                "--audio",
                "/vault/sessions/n/whisper-x/audio.mp3",
                "--model-id",
                "cohere-transcribe-2.0-nano",
                "--language",
                "en",
                "--word-timestamps",
            ]
        );
    }

    #[test]
    fn helper_lines_parse_into_progress_results_and_errors() {
        assert_eq!(
            parse_helper_line(br#"{"type":"progress","percentage":0.25}"#),
            Ok(HelperLine::Progress(0.25))
        );
        assert_eq!(
            parse_helper_line(br#"{"type":"progress","percentage":7}"#),
            Ok(HelperLine::Progress(1.0))
        );
        assert_eq!(
            parse_helper_line(
                br#"{"type":"error","code":"model_load_failed","message":"no weights"}"#
            ),
            Ok(HelperLine::Error {
                code: "model_load_failed".into(),
                message: "no weights".into()
            })
        );
        assert_eq!(
            parse_helper_line(br#"{"type":"error","code":"Bad Code!","message":"x"}"#),
            Ok(HelperLine::Error {
                code: "helper_error".into(),
                message: "x".into()
            })
        );
        assert!(matches!(
            parse_helper_line(br#"{"type":"completed","response":{"a":1}}"#),
            Ok(HelperLine::Completed(_))
        ));
        for bad in [
            &b"not json"[..],
            br#"{"type":"progress"}"#,
            br#"{"type":"completed"}"#,
            br#"{"type":"partial","text":"hello"}"#,
            br#"[]"#,
        ] {
            assert!(parse_helper_line(bad).is_err());
        }
    }

    fn helper_response(channels: Value) -> Value {
        serde_json::json!({
            "metadata": { "duration": 61.5, "channels": 2, "model_info": { "name": "cohere-transcribe-2.0" } },
            "results": { "channels": channels },
        })
    }

    #[test]
    fn a_stereo_result_keeps_both_channels_and_tags_each_word() {
        let response = helper_response(serde_json::json!([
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
            helper_response(serde_json::json!([word(0.0, 1.0)])),
            helper_response(serde_json::json!([word(0.0, 1.0), word(2.0, 1.0)])),
            helper_response(serde_json::json!([word(0.0, 1.0), word(-1.0, 1.0)])),
            helper_response(serde_json::json!([word(0.0, 1.0), { "alternatives": [] }])),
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
