//! Guarded channel diarization command (`recorder_diarize_channel`): resolves a sealed voice-note
//! recording strictly by validated recording id and runs local pyannote Community-1 CoreML on the
//! requested channel (channel 1 = remote speakers) without ever accepting a path from the webview.

use channel_diarizer::DiarizationTurn;

use crate::recorder;

#[tauri::command]
pub async fn recorder_diarize_channel(
    app: tauri::AppHandle,
    id: String,
    channel: u8,
    allow_download: Option<bool>,
) -> Result<Option<Vec<DiarizationTurn>>, String> {
    if channel > 1 {
        return Err("invalid_channel".into());
    }
    if !recorder::files::valid_recording_id(&id) {
        return Ok(None);
    }
    let download = allow_download.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        recorder::ensure(&app);
        let root = match recorder::files::root(&app) {
            Ok(root) => root,
            Err(_) => return Ok(None),
        };
        let path = match recorder::files::sealed_audio_path(&root, &id) {
            Ok(path) => path,
            Err(_) => return Ok(None),
        };
        let result = channel_diarizer::diarize_channel(&path, channel, download);
        match &result {
            Ok(Some(turns)) => {
                tracing::info!(
                    target: "exo_dev::channel_diarizer",
                    source_id = %id,
                    channel = channel,
                    turns = turns.len(),
                    outcome = "diarized"
                );
            }
            Ok(None) => {
                tracing::info!(
                    target: "exo_dev::channel_diarizer",
                    source_id = %id,
                    channel = channel,
                    outcome = "unavailable"
                );
            }
            Err(error) => {
                tracing::warn!(
                    target: "exo_dev::channel_diarizer",
                    source_id = %id,
                    channel = channel,
                    error = %error,
                    outcome = "failed"
                );
            }
        }
        result
    })
    .await
    .map_err(|_| "diarizer_join_failed".to_string())?
}
