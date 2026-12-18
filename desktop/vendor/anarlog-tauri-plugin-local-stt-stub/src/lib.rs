//! Minimal zero-dependency stub for `tauri-plugin-local-stt`.
//!
//! Upstream `tauri-plugin-transcription` references only `tauri_plugin_local_stt::Error`
//! in its `Error` enum (`LocalSttError(#[from] tauri_plugin_local_stt::Error)`) and never
//! initializes or invokes `tauri-plugin-local-stt`. Replacing the upstream crate with this
//! uninhabited error type keeps `tauri-plugin-transcription` compiling while removing the
//! retired local-stt axum server, whisper.cpp, and downloader dependency graph.

use std::fmt;

#[derive(Debug)]
pub enum Error {}

impl fmt::Display for Error {
    fn fmt(&self, _f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {}
    }
}

impl std::error::Error for Error {}
