//! Native macOS channel-1 speaker diarization backed by pyannote Community-1 CoreML.
//! On non-macOS targets every call returns `Ok(None)`.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiarizationTurn {
    pub start: f64,
    pub end: f64,
    pub speaker: String,
}

#[cfg(target_os = "macos")]
mod imp {
    use super::DiarizationTurn;
    use serde::Deserialize;
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_int};
    use std::path::Path;

    extern "C" {
        fn exo_diarize_channel_json(
            path: *const c_char,
            channel: c_int,
            allow_download: bool,
        ) -> *mut c_char;
        fn exo_diarize_free_str(ptr: *mut c_char);
    }

    #[derive(Deserialize)]
    struct BridgeResponse {
        ok: bool,
        turns: Option<Vec<DiarizationTurn>>,
        error: Option<String>,
    }

    pub fn diarize_channel(
        path: &Path,
        channel: u8,
        allow_download: bool,
    ) -> Result<Option<Vec<DiarizationTurn>>, String> {
        if channel > 1 {
            return Err("invalid_channel".into());
        }
        let path_str = path.to_str().ok_or_else(|| "invalid_path".to_string())?;
        let c_path = CString::new(path_str).map_err(|_| "invalid_path".to_string())?;
        let raw_ptr =
            unsafe { exo_diarize_channel_json(c_path.as_ptr(), channel as c_int, allow_download) };
        if raw_ptr.is_null() {
            return Ok(None);
        }
        let json = unsafe {
            let s = CStr::from_ptr(raw_ptr).to_string_lossy().into_owned();
            exo_diarize_free_str(raw_ptr);
            s
        };
        let parsed: BridgeResponse =
            serde_json::from_str(&json).map_err(|e| format!("diarizer_decode_failed: {e}"))?;
        if !parsed.ok {
            return Err(parsed.error.unwrap_or_else(|| "diarizer_failed".into()));
        }
        Ok(parsed.turns)
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::DiarizationTurn;
    use std::path::Path;

    pub fn diarize_channel(
        _path: &Path,
        channel: u8,
        _allow_download: bool,
    ) -> Result<Option<Vec<DiarizationTurn>>, String> {
        if channel > 1 {
            return Err("invalid_channel".into());
        }
        Ok(None)
    }
}

pub fn diarize_channel(
    path: &Path,
    channel: u8,
    allow_download: bool,
) -> Result<Option<Vec<DiarizationTurn>>, String> {
    imp::diarize_channel(path, channel, allow_download)
}
