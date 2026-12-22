//! In-app updates (TC-4275). The bundled release Mac app checks the stable release's latest.json
//! (tauri.conf.json plugins.updater) at launch and every 4 hours of wall-clock time, downloads a newer version
//! in the background (tauri-plugin-updater verifies its signature against a pinned public key), and offers
//! "Restart to update". Users can also trigger an on-demand check or click-to-update directly from the build
//! line, Check for Updates dialog, or Settings, with live progress streamed to the webview.
//!
//! Restarting is withheld while a recording is in progress or a stopped recording is still being finished, and
//! `desktop_update_install` refuses to restart then too: an update never interrupts a recording. Updater
//! failures are logged and otherwise silent for background checks; manual commands return opaque error codes.
//!
//! Two keys are trusted: plugins.updater.pubkey, which releases are signed with, and plugins.updater.backupPubkey,
//! an offline key kept for rotation. If the primary key is lost or leaks, a release signed with the backup key
//! (carrying a new pair) still updates every install, with no manual step. The plugin verifies with one key, so the
//! signature's minisign key id picks which trusted key it is verified with; a signature that names a trusted key
//! it was not made with still fails that verification.
//!
//! The webview gets no updater plugin permission: it can only read state, ask for a check, and ask to download,
//! verify, install, and restart.
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use tauri::{Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Emitted whenever the updater state changes.
pub const STATE_EVENT: &str = "exo://update-state";
const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);
/// How often a due check is looked for. Wall-clock comparison, because the monotonic clock stops while the Mac
/// sleeps.
const CHECK_TICK: Duration = Duration::from_secs(60);
/// How often the ready/blocked state follows the recording state.
const PROMPT_TICK: Duration = Duration::from_secs(2);
const PROGRESS_MIN_PERCENT_STEP: u64 = 5;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum DesktopUpdateState {
    #[default]
    Idle,
    Checking,
    #[serde(rename_all = "camelCase")]
    Downloading {
        version: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Ready {
        version: String,
        recording_blocked: bool,
    },
    #[serde(rename_all = "camelCase")]
    Installing { version: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DesktopUpdateCheckResult {
    #[serde(rename_all = "camelCase")]
    Ready {
        version: String,
        recording_blocked: bool,
    },
    #[serde(rename_all = "camelCase")]
    Available {
        version: String,
        current_version: String,
    },
    #[serde(rename_all = "camelCase")]
    UpToDate { current_version: String },
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProgressMarker {
    percent: Option<u64>,
    at: Instant,
}

/// Pure state machine for the updater UI state, with progress throttling and recording guards.
#[derive(Debug, Default)]
pub struct UpdaterMachine {
    state: DesktopUpdateState,
    last_progress: Option<ProgressMarker>,
}

impl UpdaterMachine {
    pub fn state(&self) -> DesktopUpdateState {
        self.state.clone()
    }

    fn set(&mut self, next: DesktopUpdateState) -> Option<DesktopUpdateState> {
        if !matches!(next, DesktopUpdateState::Downloading { .. }) {
            self.last_progress = None;
        }
        if next == self.state {
            return None;
        }
        self.state = next.clone();
        Some(next)
    }

    pub fn begin_check(&mut self) -> Option<DesktopUpdateState> {
        if matches!(
            self.state,
            DesktopUpdateState::Downloading { .. }
                | DesktopUpdateState::Ready { .. }
                | DesktopUpdateState::Installing { .. }
        ) {
            return None;
        }
        self.set(DesktopUpdateState::Checking)
    }

    pub fn finish_check_idle(&mut self) -> Option<DesktopUpdateState> {
        if !matches!(self.state, DesktopUpdateState::Checking) {
            return None;
        }
        self.set(DesktopUpdateState::Idle)
    }

    pub fn begin_download(
        &mut self,
        version: &str,
        total_bytes: Option<u64>,
        now: Instant,
    ) -> Option<DesktopUpdateState> {
        let next = DesktopUpdateState::Downloading {
            version: version.to_owned(),
            downloaded_bytes: 0,
            total_bytes,
        };
        let percent = total_bytes.filter(|&t| t > 0).map(|_| 0);
        self.last_progress = Some(ProgressMarker { percent, at: now });
        if next == self.state {
            return None;
        }
        self.state = next.clone();
        Some(next)
    }

    /// Update download progress, emitting only on initial 0, final completion, >= 5% jump, or >= 250ms elapsed.
    pub fn record_progress(
        &mut self,
        version: &str,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        now: Instant,
    ) -> Option<DesktopUpdateState> {
        let percent = total_bytes
            .filter(|&total| total > 0)
            .map(|total| downloaded_bytes.saturating_mul(100) / total)
            .map(|p| p.min(100));
        let is_first = self.last_progress.is_none();
        let is_done = total_bytes.is_some_and(|total| total > 0 && downloaded_bytes >= total);
        let should_emit = match self.last_progress {
            None => true,
            Some(_) if is_done => true,
            Some(prev) => {
                let pct_jumped = match (prev.percent, percent) {
                    (Some(a), Some(b)) => b.saturating_sub(a) >= PROGRESS_MIN_PERCENT_STEP,
                    _ => false,
                };
                pct_jumped || now.duration_since(prev.at) >= PROGRESS_MIN_INTERVAL
            }
        };
        if !should_emit && !is_first {
            return None;
        }
        let next = DesktopUpdateState::Downloading {
            version: version.to_owned(),
            downloaded_bytes,
            total_bytes,
        };
        if next == self.state {
            return None;
        }
        self.last_progress = Some(ProgressMarker { percent, at: now });
        self.state = next.clone();
        Some(next)
    }

    pub fn fail_to_idle(&mut self) -> Option<DesktopUpdateState> {
        if matches!(
            self.state,
            DesktopUpdateState::Ready { .. } | DesktopUpdateState::Installing { .. }
        ) {
            return None;
        }
        self.set(DesktopUpdateState::Idle)
    }

    pub fn mark_ready(&mut self, version: &str, recording: bool) -> Option<DesktopUpdateState> {
        self.set(DesktopUpdateState::Ready {
            version: version.to_owned(),
            recording_blocked: recording,
        })
    }

    pub fn begin_install(&mut self, version: &str) -> Option<DesktopUpdateState> {
        self.set(DesktopUpdateState::Installing {
            version: version.to_owned(),
        })
    }

    pub fn finish_install_idle(&mut self) -> Option<DesktopUpdateState> {
        if !matches!(self.state, DesktopUpdateState::Installing { .. }) {
            return None;
        }
        self.set(DesktopUpdateState::Idle)
    }

    pub fn observe_downloaded(
        &mut self,
        downloaded: Option<&str>,
        recording: bool,
    ) -> Option<DesktopUpdateState> {
        if matches!(
            self.state,
            DesktopUpdateState::Installing { .. } | DesktopUpdateState::Downloading { .. }
        ) {
            return None;
        }
        if let Some(version) = downloaded {
            return self.set(DesktopUpdateState::Ready {
                version: version.to_owned(),
                recording_blocked: recording,
            });
        }
        if matches!(self.state, DesktopUpdateState::Ready { .. }) {
            return self.set(DesktopUpdateState::Idle);
        }
        None
    }
}

struct Downloaded {
    update: Update,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub struct DesktopUpdate {
    downloaded: Mutex<Option<Downloaded>>,
    machine: Mutex<UpdaterMachine>,
    /// Serializes network check and download calls so manual clicks coalesce with the background loop.
    op_lock: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// A recording is live, paused, starting or stopping, or a stopped one is not finished yet (the same journal the
/// quit guard reads).
fn recording_in_progress(app: &tauri::AppHandle) -> bool {
    #[cfg(feature = "transcription")]
    {
        crate::FINISHING_QUIT.load(std::sync::atomic::Ordering::SeqCst)
            || crate::recorder::engine::restart_would_interrupt_recording(app)
    }
    #[cfg(not(feature = "transcription"))]
    {
        let _ = app;
        false
    }
}

/// Only an installed app bundle updates itself: not `cargo run`, not CI's bare release binary.
fn bundled() -> bool {
    std::env::current_exe()
        .map(|exe| exe.to_string_lossy().contains(".app/Contents/MacOS/"))
        .unwrap_or(false)
}

fn supported() -> bool {
    !cfg!(debug_assertions) && bundled()
}

fn emit_state(app: &tauri::AppHandle, next: Option<DesktopUpdateState>) {
    if let Some(state) = next {
        if let Err(error) = app.emit(STATE_EVENT, state) {
            tracing::warn!(target: "exo_dev::updater", operation = "emit", error = %error);
        }
    }
}

pub fn install(app: &tauri::App) {
    app.manage(DesktopUpdate::default());
    if !supported() {
        return;
    }
    let checker = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut next_check = SystemTime::UNIX_EPOCH;
        loop {
            if SystemTime::now() >= next_check {
                next_check = SystemTime::now() + CHECK_EVERY;
                if let Err(error) = background_check_and_download(&checker).await {
                    tracing::warn!(target: "exo_dev::updater", operation = "check", error = %error);
                }
            }
            tokio::time::sleep(CHECK_TICK).await;
        }
    });
    let app = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            refresh_state(&app);
            tokio::time::sleep(PROMPT_TICK).await;
        }
    });
}

type CheckError = Box<dyn std::error::Error + Send + Sync>;

/// Checks the configured endpoint and verifies that the release signature names one of the app's trusted keys.
async fn check_verified_update(app: &tauri::AppHandle) -> Result<Option<Update>, CheckError> {
    let Some(update) = app.updater()?.check().await? else {
        return Ok(None);
    };
    let trusted = trusted_keys(app);
    let Some(key) = trusted_key_for(&update.signature, &trusted) else {
        return Err(format!("{} is not signed by a key this app trusts", update.version).into());
    };
    // The check above ran with the primary key (tauri.conf.json); the download verifies with the key the signature
    // names, so a backup-signed release needs an updater built with that key. latest.json must be unchanged.
    if key == trusted[0] {
        Ok(Some(update))
    } else {
        let Some(again) = app.updater_builder().pubkey(key).build()?.check().await? else {
            return Ok(None);
        };
        if again.signature != update.signature {
            return Err("latest.json changed between checks".into());
        }
        Ok(Some(again))
    }
}

async fn background_check_and_download(app: &tauri::AppHandle) -> Result<(), CheckError> {
    let state = app.state::<DesktopUpdate>();
    let _guard = state.op_lock.lock().await;
    let _ = check_and_download_locked(app, false).await?;
    Ok(())
}

/// Caller must hold `state.op_lock`. Returns `Ok(Some(version))` when a verified download is ready (existing or new),
/// or `Ok(None)` when already up to date.
async fn check_and_download_locked(
    app: &tauri::AppHandle,
    replace_existing: bool,
) -> Result<Option<String>, CheckError> {
    let state = app.state::<DesktopUpdate>();
    if !replace_existing {
        let existing_version = lock(&state.downloaded)
            .as_ref()
            .map(|downloaded| downloaded.update.version.clone());
        if let Some(version) = existing_version {
            // Still check for a newer release later; keep the verified download ready in the meantime.
            if let Ok(Some(candidate)) = check_verified_update(app).await {
                if candidate.version == version {
                    return Ok(Some(version));
                }
                return download_verified_update(app, candidate).await.map(Some);
            }
            return Ok(Some(version));
        }
    }

    let change = lock(&state.machine).begin_check();
    emit_state(app, change);

    let update = match check_verified_update(app).await {
        Ok(Some(update)) => update,
        Ok(None) => {
            let change = lock(&state.machine).finish_check_idle();
            emit_state(app, change);
            return Ok(None);
        }
        Err(error) => {
            let change = lock(&state.machine).fail_to_idle();
            emit_state(app, change);
            return Err(error);
        }
    };

    let already_downloaded = lock(&state.downloaded)
        .as_ref()
        .is_some_and(|downloaded| downloaded.update.version == update.version);
    if already_downloaded {
        let version = update.version.clone();
        let change = lock(&state.machine).mark_ready(&version, recording_in_progress(app));
        emit_state(app, change);
        return Ok(Some(version));
    }

    download_verified_update(app, update).await.map(Some)
}

async fn download_verified_update(
    app: &tauri::AppHandle,
    update: Update,
) -> Result<String, CheckError> {
    let state = app.state::<DesktopUpdate>();
    let version = update.version.clone();
    let change = lock(&state.machine).begin_download(&version, None, Instant::now());
    emit_state(app, change);

    let app_for_progress = app.clone();
    let version_for_progress = version.clone();
    let accumulated = Arc::new(Mutex::new(0_u64));
    let accumulated_for_progress = Arc::clone(&accumulated);

    let bytes = match update
        .download(
            move |chunk_length, content_length| {
                let downloaded_bytes = {
                    let mut total = lock(&accumulated_for_progress);
                    *total = total.saturating_add(chunk_length as u64);
                    *total
                };
                let change = lock(&app_for_progress.state::<DesktopUpdate>().machine)
                    .record_progress(
                        &version_for_progress,
                        downloaded_bytes,
                        content_length,
                        Instant::now(),
                    );
                emit_state(&app_for_progress, change);
            },
            || {},
        )
        .await
    {
        Ok(bytes) => bytes,
        Err(error) => {
            let prev_version = lock(&state.downloaded)
                .as_ref()
                .map(|downloaded| downloaded.update.version.clone());
            if let Some(prev) = prev_version {
                let change = lock(&state.machine).mark_ready(&prev, recording_in_progress(app));
                emit_state(app, change);
            } else {
                let change = lock(&state.machine).fail_to_idle();
                emit_state(app, change);
            }
            return Err(error.into());
        }
    };

    tracing::info!(target: "exo_dev::updater", operation = "download", version = %version);
    *lock(&state.downloaded) = Some(Downloaded { update, bytes });
    let change = lock(&state.machine).mark_ready(&version, recording_in_progress(app));
    emit_state(app, change);
    Ok(version)
}

/// plugins.updater.pubkey, then plugins.updater.backupPubkey.
fn trusted_keys(app: &tauri::AppHandle) -> Vec<String> {
    let updater = app.config().plugins.0.get("updater");
    ["pubkey", "backupPubkey"]
        .into_iter()
        .filter_map(|field| Some(updater?.get(field)?.as_str()?.to_owned()))
        .collect()
}

/// The minisign key id of a Tauri updater public key or signature: base64 of minisign's text form, whose second
/// line is base64 of a 2-byte algorithm, the 8-byte key id, then the key or signature. A placeholder has none.
fn key_id(wrapped: &str) -> Option<[u8; 8]> {
    use base64::Engine;
    let base64 = &base64::engine::general_purpose::STANDARD;
    let text = String::from_utf8(base64.decode(wrapped.trim()).ok()?).ok()?;
    let raw = base64.decode(text.lines().nth(1)?.trim()).ok()?;
    raw.get(2..10)?.try_into().ok()
}

/// The trusted key whose id the signature names, if any. Routing only: the updater then verifies the signature
/// with that key.
fn trusted_key_for<'a>(signature: &str, trusted: &'a [String]) -> Option<&'a str> {
    let id = key_id(signature)?;
    trusted
        .iter()
        .find(|key| key_id(key) == Some(id))
        .map(String::as_str)
}

fn refresh_state(app: &tauri::AppHandle) {
    let state = app.state::<DesktopUpdate>();
    let version = lock(&state.downloaded)
        .as_ref()
        .map(|downloaded| downloaded.update.version.clone());
    let change = lock(&state.machine).observe_downloaded(version.as_deref(), recording_in_progress(app));
    emit_state(app, change);
}

/// The current updater state, for a webview that subscribed after an event was emitted.
#[tauri::command]
pub async fn desktop_update_status(app: tauri::AppHandle) -> DesktopUpdateState {
    refresh_state(&app);
    lock(&app.state::<DesktopUpdate>().machine).state()
}

/// Check the signed update manifest without installing. Returns `Ready` immediately if a verified download is
/// already stored (even offline).
#[tauri::command]
pub async fn desktop_update_check(
    app: tauri::AppHandle,
) -> Result<DesktopUpdateCheckResult, String> {
    if !supported() {
        return Ok(DesktopUpdateCheckResult::Unsupported);
    }
    let state = app.state::<DesktopUpdate>();
    if let Some(version) = lock(&state.downloaded)
        .as_ref()
        .map(|downloaded| downloaded.update.version.clone())
    {
        return Ok(DesktopUpdateCheckResult::Ready {
            version,
            recording_blocked: recording_in_progress(&app),
        });
    }

    let _guard = state.op_lock.lock().await;
    // Another task (such as the background loop) may have finished downloading while waiting for the lock.
    if let Some(version) = lock(&state.downloaded)
        .as_ref()
        .map(|downloaded| downloaded.update.version.clone())
    {
        return Ok(DesktopUpdateCheckResult::Ready {
            version,
            recording_blocked: recording_in_progress(&app),
        });
    }

    let current_version = app.package_info().version.to_string();
    match check_verified_update(&app).await {
        Ok(Some(update)) => Ok(DesktopUpdateCheckResult::Available {
            version: update.version,
            current_version,
        }),
        Ok(None) => Ok(DesktopUpdateCheckResult::UpToDate { current_version }),
        Err(error) => {
            tracing::warn!(target: "exo_dev::updater", operation = "manual_check", error = %error);
            Err("check_failed".into())
        }
    }
}

/// Download (if not already downloaded), verify, install, and restart into the latest signed stable release.
/// Refused while a recording is in progress. On install failure, keeps the verified download for retry.
#[tauri::command]
pub async fn desktop_update_install(app: tauri::AppHandle) -> Result<(), String> {
    if !supported() {
        return Err("unsupported".into());
    }
    if recording_in_progress(&app) {
        refresh_state(&app);
        return Err("recording_in_progress".into());
    }

    let state = app.state::<DesktopUpdate>();
    let has_downloaded = lock(&state.downloaded).is_some();
    if !has_downloaded {
        let _guard = state.op_lock.lock().await;
        if lock(&state.downloaded).is_none() {
            match check_and_download_locked(&app, true).await {
                Ok(Some(_)) => {}
                Ok(None) => return Err("no_update".into()),
                Err(error) => {
                    tracing::warn!(target: "exo_dev::updater", operation = "manual_download", error = %error);
                    return Err("download_failed".into());
                }
            }
        }
    }

    // Re-check after a potentially long download: never cut off a recording that started meanwhile.
    if recording_in_progress(&app) {
        refresh_state(&app);
        return Err("recording_in_progress".into());
    }

    let Some(downloaded) = lock(&state.downloaded).take() else {
        return Err("no_update".into());
    };
    let version = downloaded.update.version.clone();
    let change = lock(&state.machine).begin_install(&version);
    emit_state(&app, change);

    let (install_result, kept) = tauri::async_runtime::spawn_blocking(move || {
        let result = downloaded.update.install(&downloaded.bytes);
        (result, downloaded)
    })
    .await
    .map_err(|error| error.to_string())?;

    if let Err(error) = install_result {
        // Restore verified bytes so a retry does not re-download.
        tracing::warn!(target: "exo_dev::updater", operation = "install", %version, %error);
        *lock(&state.downloaded) = Some(kept);
        let change = lock(&state.machine).mark_ready(&version, recording_in_progress(&app));
        emit_state(&app, change);
        return Err("install_failed".into());
    }

    let change = lock(&state.machine).finish_install_idle();
    emit_state(&app, change);

    // Installed on disk. A recording that started during the install is never cut short: the new version then
    // starts with the next launch.
    if recording_in_progress(&app) {
        return Err("recording_in_progress".into());
    }
    tracing::info!(target: "exo_dev::updater", operation = "restart", %version);
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{key_id, trusted_key_for, DesktopUpdateState, UpdaterMachine};
    use base64::Engine;
    use std::time::{Duration, Instant};

    const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
    const FIXTURES: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../scripts/__tests__/fixtures"
    );

    fn fixture(path: &str) -> Vec<u8> {
        std::fs::read(format!("{FIXTURES}/{path}")).unwrap()
    }

    fn fixture_text(path: &str) -> String {
        String::from_utf8(fixture(path)).unwrap()
    }

    /// What check_verified_update does before download: pick the trusted key the signature names, then
    /// verify as tauri-plugin-updater's verify_signature does (minisign-verify, legacy signatures allowed).
    fn verifies(data: &[u8], signature: &str, trusted: &[String]) -> bool {
        let Some(key) = trusted_key_for(signature, trusted) else {
            return false;
        };
        let text = |wrapped: &str| String::from_utf8(B64.decode(wrapped.trim()).unwrap()).unwrap();
        let public_key = minisign_verify::PublicKey::decode(&text(key)).unwrap();
        let signature = minisign_verify::Signature::decode(&text(signature)).unwrap();
        public_key.verify(data, &signature, true).is_ok()
    }

    /// Primary: the release script's key (desktop-updater-signature.json). Backup: the key tauri-cli 2.11.4
    /// generated (desktop-updater-tauri-cli). Neither: the script-generated release-format key
    /// (desktop-updater-generated).
    fn trusted() -> Vec<String> {
        let script: serde_json::Value =
            serde_json::from_slice(&fixture("desktop-updater-signature.json")).unwrap();
        vec![
            script["pubkey"].as_str().unwrap().to_owned(),
            fixture_text("desktop-updater-tauri-cli/test-only.key.pub"),
        ]
    }

    #[test]
    fn a_release_signed_with_the_primary_key_verifies() {
        let script: serde_json::Value =
            serde_json::from_slice(&fixture("desktop-updater-signature.json")).unwrap();
        let signature = script["signature"].as_str().unwrap();
        let trusted = trusted();
        assert_eq!(
            trusted_key_for(signature, &trusted),
            Some(trusted[0].as_str())
        );
        assert!(verifies(
            script["data"].as_str().unwrap().as_bytes(),
            signature,
            &trusted
        ));
    }

    #[test]
    fn a_release_signed_with_the_backup_key_verifies() {
        let signature = fixture_text("desktop-updater-tauri-cli/payload.bin.sig");
        let trusted = trusted();
        assert_eq!(
            trusted_key_for(&signature, &trusted),
            Some(trusted[1].as_str())
        );
        assert!(verifies(
            &fixture("desktop-updater-tauri-cli/payload.bin"),
            &signature,
            &trusted
        ));
        assert!(!verifies(b"tampered", &signature, &trusted));
    }

    #[test]
    fn a_release_signed_with_neither_key_is_refused() {
        let data = fixture("desktop-updater-generated/payload.bin");
        let signature = fixture_text("desktop-updater-generated/payload.bin.sig");
        let trusted = trusted();
        // A valid signature by an untrusted key names no trusted key: nothing is downloaded.
        assert_eq!(trusted_key_for(&signature, &trusted), None);
        assert!(!verifies(&data, &signature, &trusted));
        // The same signature relabelled with each trusted key's id is routed to that key, which rejects it.
        let text = String::from_utf8(B64.decode(signature.trim()).unwrap()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        for key in &trusted {
            let mut signature_box = B64.decode(lines[1]).unwrap();
            signature_box[2..10].copy_from_slice(&key_id(key).unwrap());
            let mut forged_lines = lines.clone();
            let forged_box = B64.encode(&signature_box);
            forged_lines[1] = &forged_box;
            let forged = B64.encode(format!("{}\n", forged_lines.join("\n")));
            assert_eq!(trusted_key_for(&forged, &trusted), Some(key.as_str()));
            assert!(!verifies(&data, &forged, &trusted));
        }
        // A placeholder key is trusted by nobody's signature.
        assert_eq!(
            key_id("PLACEHOLDER-TC-4275-replace-with-the-minted-updater-public-key-before-merge"),
            None
        );
    }

    #[test]
    fn updater_machine_progress_is_throttled_and_emits_completion() {
        let mut machine = UpdaterMachine::default();
        let t0 = Instant::now();
        assert_eq!(machine.state(), DesktopUpdateState::Idle);
        assert_eq!(machine.begin_check(), Some(DesktopUpdateState::Checking));
        assert_eq!(
            machine.begin_download("0.32.0", Some(100), t0),
            Some(DesktopUpdateState::Downloading {
                version: "0.32.0".into(),
                downloaded_bytes: 0,
                total_bytes: Some(100),
            })
        );
        // Tiny jump right away is suppressed.
        assert_eq!(
            machine.record_progress("0.32.0", 2, Some(100), t0 + Duration::from_millis(50)),
            None
        );
        // >= 5% jump emits immediately.
        assert_eq!(
            machine.record_progress("0.32.0", 5, Some(100), t0 + Duration::from_millis(60)),
            Some(DesktopUpdateState::Downloading {
                version: "0.32.0".into(),
                downloaded_bytes: 5,
                total_bytes: Some(100),
            })
        );
        // Small jump after >= 250ms emits.
        assert_eq!(
            machine.record_progress("0.32.0", 6, Some(100), t0 + Duration::from_millis(320)),
            Some(DesktopUpdateState::Downloading {
                version: "0.32.0".into(),
                downloaded_bytes: 6,
                total_bytes: Some(100),
            })
        );
        // Completion always emits.
        assert_eq!(
            machine.record_progress("0.32.0", 100, Some(100), t0 + Duration::from_millis(330)),
            Some(DesktopUpdateState::Downloading {
                version: "0.32.0".into(),
                downloaded_bytes: 100,
                total_bytes: Some(100),
            })
        );
    }

    #[test]
    fn updater_machine_respects_recording_guard_and_restores_on_install_failure() {
        let mut machine = UpdaterMachine::default();
        assert_eq!(machine.observe_downloaded(None, false), None);
        assert_eq!(
            machine.observe_downloaded(Some("1.4.0"), true),
            Some(DesktopUpdateState::Ready {
                version: "1.4.0".into(),
                recording_blocked: true,
            })
        );
        assert_eq!(machine.observe_downloaded(Some("1.4.0"), true), None);
        assert_eq!(
            machine.observe_downloaded(Some("1.4.0"), false),
            Some(DesktopUpdateState::Ready {
                version: "1.4.0".into(),
                recording_blocked: false,
            })
        );
        // Recording starts again: becomes blocked without discarding the download.
        assert_eq!(
            machine.observe_downloaded(Some("1.4.0"), true),
            Some(DesktopUpdateState::Ready {
                version: "1.4.0".into(),
                recording_blocked: true,
            })
        );
        // Recording stops, install starts; background ticks do not stomp Installing.
        assert_eq!(
            machine.begin_install("1.4.0"),
            Some(DesktopUpdateState::Installing {
                version: "1.4.0".into(),
            })
        );
        assert_eq!(machine.observe_downloaded(None, false), None);
        // Simulated install failure restores Ready.
        assert_eq!(
            machine.mark_ready("1.4.0", false),
            Some(DesktopUpdateState::Ready {
                version: "1.4.0".into(),
                recording_blocked: false,
            })
        );
        // Newer download replaces Ready version.
        assert_eq!(
            machine.mark_ready("1.5.0", false),
            Some(DesktopUpdateState::Ready {
                version: "1.5.0".into(),
                recording_blocked: false,
            })
        );
        // Clearing downloaded returns to Idle.
        assert_eq!(
            machine.observe_downloaded(None, false),
            Some(DesktopUpdateState::Idle)
        );
    }

    #[test]
    fn updater_machine_does_not_regress_ready_or_installing_on_background_check() {
        let mut machine = UpdaterMachine::default();
        assert_eq!(
            machine.mark_ready("1.4.0", false),
            Some(DesktopUpdateState::Ready {
                version: "1.4.0".into(),
                recording_blocked: false,
            })
        );
        assert_eq!(machine.begin_check(), None);
        assert_eq!(machine.fail_to_idle(), None);
        assert_eq!(
            machine.begin_install("1.4.0"),
            Some(DesktopUpdateState::Installing {
                version: "1.4.0".into(),
            })
        );
        assert_eq!(machine.begin_check(), None);
        assert_eq!(machine.fail_to_idle(), None);
    }

    #[test]
    fn updater_machine_guards_downloading_and_finishes_install_to_idle() {
        let mut machine = UpdaterMachine::default();
        let t0 = Instant::now();
        assert_eq!(
            machine.begin_download("1.5.0", Some(100), t0),
            Some(DesktopUpdateState::Downloading {
                version: "1.5.0".into(),
                downloaded_bytes: 0,
                total_bytes: Some(100),
            })
        );
        // Background tick must not overwrite an active download with an older ready version.
        assert_eq!(machine.observe_downloaded(Some("1.4.0"), false), None);
        assert_eq!(
            machine.state(),
            DesktopUpdateState::Downloading {
                version: "1.5.0".into(),
                downloaded_bytes: 0,
                total_bytes: Some(100),
            }
        );
        assert_eq!(
            machine.begin_install("1.5.0"),
            Some(DesktopUpdateState::Installing {
                version: "1.5.0".into(),
            })
        );
        assert_eq!(machine.finish_install_idle(), Some(DesktopUpdateState::Idle));
        assert_eq!(machine.finish_install_idle(), None);
    }

    /// scripts/release/desktop-updater.mjs signs release archives with Node's crypto; this is the verifier
    /// tauri-plugin-updater runs (minisign-verify, base64 of the minisign boxes) on a signature it produced
    /// (scripts/__tests__/desktop-updater.test.mjs checks the script still produces exactly this signature).
    #[test]
    fn release_script_signatures_verify_like_the_updater() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../scripts/__tests__/fixtures/desktop-updater-signature.json"
        ))
        .unwrap();
        let text = |key: &str| {
            String::from_utf8(B64.decode(fixture[key].as_str().unwrap()).unwrap()).unwrap()
        };
        let public_key = minisign_verify::PublicKey::decode(&text("pubkey")).unwrap();
        let signature = minisign_verify::Signature::decode(&text("signature")).unwrap();
        let data = fixture["data"].as_str().unwrap().as_bytes();
        public_key.verify(data, &signature, false).unwrap();
        assert!(signature
            .trusted_comment()
            .split('\t')
            .any(|field| field == format!("version:{}", fixture["version"].as_str().unwrap())));
        assert!(public_key.verify(b"tampered", &signature, false).is_err());
    }
}
