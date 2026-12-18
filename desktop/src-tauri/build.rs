fn main() {
    let production_env = include_str!("../../frontend/.env.production");
    let origin = std::env::var("VITE_EXO_PTX_UPLOAD_ORIGIN")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            production_env.lines().find_map(|line| {
                line.strip_prefix("VITE_EXO_PTX_UPLOAD_ORIGIN=")
                    .map(str::to_owned)
            })
        })
        .expect("VITE_EXO_PTX_UPLOAD_ORIGIN is required for the Mac uploader");
    println!("cargo:rustc-env=EXO_PTX_UPLOAD_ORIGIN={origin}");
    println!("cargo:rerun-if-env-changed=VITE_EXO_PTX_UPLOAD_ORIGIN");
    println!("cargo:rerun-if-changed=../../frontend/.env.production");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/voiceprint_keychain.m");
        cc::Build::new()
            .file("src/voiceprint_keychain.m")
            .flag("-fobjc-arc")
            .compile("voiceprint_keychain");
        for framework in ["Foundation", "Security", "LocalAuthentication"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }

    // The anarlog swift-lib crates emit `-Wl,-rpath,<swift toolchain>` via
    // `cargo:rustc-link-arg`, but Cargo only applies rustc-link-arg to the
    // emitting package's own targets — the final `exo-desktop` binary/test
    // binary never gets them, so dyld can't find libswift_Concurrency at
    // launch. Point it at the OS Swift runtime (present on every macOS the
    // bundle supports, minimumSystemVersion 14.2); never at the build
    // machine's Xcode toolchain, which users don't have.
    #[cfg(all(target_os = "macos", feature = "transcription"))]
    {
        if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
            println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        }
    }

    // Cohere Transcribe 2.0's helper (desktop/cohere-asr) and MLX's shader bundle, built and staged
    // in bin/ and resources/ before tauri-build copies them (tauri.macos.conf.json: externalBin →
    // Contents/MacOS/exo-cohere-asr, resources → Contents/Resources/mlx-swift_Cmlx.bundle).
    #[cfg(all(target_os = "macos", feature = "transcription"))]
    {
        if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
            && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("aarch64")
        {
            build_cohere_helper();
        }
    }
    // Without transcription there is no helper to bundle: tauri-build merges TAURI_CONFIG (the
    // tauri CLI's own `--config` included), where null removes the two entries.
    #[cfg(not(feature = "transcription"))]
    {
        if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
            let mut config = std::env::var("TAURI_CONFIG")
                .ok()
                .and_then(|value| serde_json::from_str::<serde_json::Value>(&value).ok())
                .filter(serde_json::Value::is_object)
                .unwrap_or_else(|| serde_json::json!({}));
            if !config["bundle"].is_object() {
                config["bundle"] = serde_json::json!({});
            }
            config["bundle"]["externalBin"] = serde_json::Value::Null;
            config["bundle"]["resources"] = serde_json::Value::Null;
            std::env::set_var("TAURI_CONFIG", config.to_string());
        }
    }

    // Declaring the app's commands puts every one of them behind the capability
    // ACL (instead of Tauri's default of allowing all app commands), so each
    // command is callable only where a capability grants it.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "exo_desktop_smoke",
            "append_dev_log",
            "debug_logging_enabled",
            "google_oauth_listen",
            "google_oauth_wait",
            "google_oauth_cancel",
            "google_oauth_open_browser",
            "voiceprint_oauth_authorize",
            "voiceprint_renewal_read",
            "voiceprint_renewal_write",
            "voiceprint_renewal_clear",
            "open_manage_storage",
            "open_privacy_policy",
            "check_desktop_update",
            "open_desktop_release",
            "in_app_webview_open",
            "in_app_webview_resize",
            "in_app_webview_close",
            "in_app_webview_set_visible",
            "desktop_menu_sync_state",
            "desktop_menu_take_pending_action",
            "trustbot_local_models_probe",
            "trustbot_provider_probe",
            "append_audio_chunk",
            "ptx_audio_metadata",
            "ptx_upload_audio",
            "ptx_cancel_audio_upload",
            "audio_file_size",
            "read_audio_chunk",
            "finalize_audio_file",
            "recorder_whisper_stage_audio",
            "recorder_audio_envelope",
            "recorder_whisper_start",
            "recorder_local_stt_start",
            "recorder_local_stt_stop",
            "recorder_diarize_channel",
            "recorder_whisper_cleanup_stages",
            "delete_audio_file",
            "recorder_start",
            "recorder_pause",
            "recorder_set_max_duration",
            "recorder_resume",
            "recorder_stop",
            "recorder_stop_durable",
            "recorder_discard_durable",
            "recorder_finish",
            "recorder_quit_anyway",
            "recorder_take_start_request",
            "recorder_take_stop_request",
            "recorder_status",
            "recorder_list_inputs",
            "recorder_select_input",
            "recorder_recover",
            "recorder_stopped_list",
            "recorder_acknowledge",
            "recorder_failed_list",
            "recorder_failed_retry",
            "recorder_failed_delete",
            "recorder_live_transcript",
            "recorder_models_list",
            "recorder_models_get",
            "recorder_models_select",
            "recorder_models_download",
            "recorder_models_progress",
            "recorder_system_audio_get",
            "recorder_system_audio_set",
            "recorder_system_audio_consent_get",
            "recorder_system_audio_consent_set",
            "call_names_get",
            "call_names_set",
            "call_names_open_settings",
            "call_names_read",
            "call_names_clear",
            "call_names_speaking_read",
            "call_prompt_get",
            "call_prompt_set",
            "call_prompt_state",
            "call_prompt_start",
            "call_prompt_dismiss",
            "call_prompt_stop",
            "call_prompt_open",
        ]),
    ))
    .expect("failed to run tauri-build");
}

/// Runs `../cohere-asr/build-helper.sh` (xcodebuild, checks, staging). Its output goes to
/// cargo's build log.
#[cfg(all(target_os = "macos", feature = "transcription"))]
fn build_cohere_helper() {
    let helper = std::path::Path::new("../cohere-asr");
    for path in ["Package.swift", "Sources", "build-helper.sh"] {
        println!("cargo:rerun-if-changed=../cohere-asr/{path}");
    }
    if helper.join("Package.resolved").exists() {
        println!("cargo:rerun-if-changed=../cohere-asr/Package.resolved");
    }
    let status = std::process::Command::new("bash")
        .arg(helper.join("build-helper.sh"))
        .stdin(std::process::Stdio::null())
        .status()
        .expect("failed to run desktop/cohere-asr/build-helper.sh");
    assert!(
        status.success(),
        "desktop/cohere-asr/build-helper.sh failed ({status}); see its output above"
    );
}
