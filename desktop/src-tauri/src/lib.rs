#[cfg(all(
    feature = "transcription",
    any(debug_assertions, feature = "ipc-selftest")
))]
mod ipc_selftest;
#[cfg(target_os = "macos")]
mod app_icon;
mod app_menu;
#[cfg(feature = "transcription")]
mod ptx_upload;
#[cfg(feature = "transcription")]
mod recorder;
#[cfg(feature = "transcription")]
mod call_names;
#[cfg(feature = "transcription")]
mod call_prompt;
#[cfg(feature = "transcription")]
mod channel_diarizer;
#[cfg(feature = "transcription")]
mod tstt_models;
mod desktop_update;
#[cfg(debug_assertions)]
mod dev_log;
mod google_oauth;
mod in_app_media_guard;
mod in_app_webview;
mod live_transcript_state;
mod live_worker;
mod manage_storage;
mod oauth_loopback;
#[cfg(feature = "perf-probe")]
mod perf_probe;
mod privacy_policy;
mod trustbot_models;
mod update_check;
mod voiceprint_oauth;
#[cfg(target_os = "macos")]
mod voiceprint_renewal;
// Release-profile library tests validate probe names without putting the
// self-test in the ordinary shipped binary.
#[cfg(all(
    feature = "transcription",
    test,
    not(any(debug_assertions, feature = "ipc-selftest"))
))]
#[path = "ipc_selftest.rs"]
mod ipc_selftest_probes;
#[cfg(feature = "transcription")]
mod local;
#[cfg(feature = "transcription")]
mod record_launch;
#[cfg(feature = "transcription")]
mod session_audio;
#[cfg(all(feature = "transcription", debug_assertions))]
mod smoke;

#[cfg(feature = "transcription")]
pub(crate) static FINISHING_QUIT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(feature = "transcription")]
fn guard_user_exit(finishing: bool, code: Option<i32>) -> bool {
    finishing && code.is_none()
}

#[cfg(feature = "transcription")]
#[tauri::command]
fn recorder_quit_anyway(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg(feature = "transcription")]
fn install_recorder_runtime<R: tauri::Runtime>(app: &mut tauri::App<R>) {
    use tauri::Manager;

    app.manage(recorder::RecorderRuntime::default());
}

pub fn run() {
    #[cfg(feature = "perf-probe")]
    let run_wall = perf_probe::wall_ms();
    #[cfg(debug_assertions)]
    dev_log::install();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // In-app updates (src/desktop_update.rs). No capability grants the plugin's commands to the webview.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(google_oauth::GoogleOAuthListener::default())
        // The menu bar (src/app_menu.rs), installed in each build's setup below.
        .manage(app_menu::AppMenuState::default())
        .on_menu_event(|app, event| app_menu::handle_menu_event(app, event.id().as_ref()));

    #[cfg(not(feature = "transcription"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        google_oauth::google_oauth_listen,
        google_oauth::google_oauth_wait,
        google_oauth::google_oauth_cancel,
        google_oauth::google_oauth_open_browser,
        voiceprint_oauth::voiceprint_oauth_authorize,
        manage_storage::open_manage_storage,
        privacy_policy::open_privacy_policy,
        update_check::check_desktop_update,
        update_check::open_desktop_release,
        in_app_webview::in_app_webview_open,
        in_app_webview::in_app_webview_resize,
        in_app_webview::in_app_webview_close,
        in_app_webview::in_app_webview_set_visible,
        app_menu::desktop_menu_sync_state,
        app_menu::desktop_menu_take_pending_action,
        trustbot_models::trustbot_local_models_probe,
        trustbot_models::trustbot_provider_probe,
        desktop_update::desktop_update_status,
        desktop_update::desktop_update_check,
        desktop_update::desktop_update_install,
        #[cfg(target_os = "macos")]
        voiceprint_renewal::voiceprint_renewal_read,
        #[cfg(target_os = "macos")]
        voiceprint_renewal::voiceprint_renewal_write,
        #[cfg(target_os = "macos")]
        voiceprint_renewal::voiceprint_renewal_clear,
    ]);
    #[cfg(not(feature = "transcription"))]
    let builder = builder.setup(|app| {
        #[cfg(target_os = "macos")]
        app_icon::install();
        app_menu::install(app)?;
        desktop_update::install(app);
        Ok(())
    });

    // anarlog (MIT) transcription stack: local capture + OS-native Apple Speech
    // (downloadable local models run in-process via `tstt-engine`).
    // Ordering is load-bearing:
    //   1. `manage(Arc<dyn AudioProvider>)` — tauri-plugin-transcription's setup
    //      calls `app.state::<Arc<dyn AudioProvider>>()` and panics without it.
    //   2. `tauri_plugin_settings` — `vault_base()` (session audio dir) reads the
    //      StartupSnapshot this plugin manages, and `tstt_models` resolves the models
    //      dir through it.
    // The transcription permissions live in `capabilities-transcription/` and are
    // injected at runtime below, so a build without the feature never fails
    // permission validation for commands it does not have.
    #[cfg(feature = "transcription")]
    let builder = {
        use tauri::Manager;

        let system_audio = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let meter = std::sync::Arc::new(std::sync::Mutex::new(
            recorder::audio_provider::Meter::default(),
        ));
        let live_audio_tap = recorder::audio_provider::LiveAudioTap::default();
        let builder = builder
            .manage(system_audio.clone())
            .manage(meter.clone())
            .manage(live_audio_tap.clone())
            .manage(
                std::sync::Arc::new(recorder::audio_provider::SelectableAudio::new(
                    system_audio,
                    meter,
                    live_audio_tap,
                )) as std::sync::Arc<dyn audio_actual::AudioProvider>,
            )
            .manage(record_launch::StartRequest::default())
            .manage(record_launch::StopRequest::default())
            // Running in-process `tstt` jobs, cancelled on exit (src/local.rs).
            .manage(local::LocalSttJobs::default())
            .plugin(tauri_plugin_settings::init())
            .plugin(tauri_plugin_transcription::init());
        // The call prompt's tile is an NSPanel (src/call_prompt/panel.rs). The plugin has no
        // commands.
        #[cfg(target_os = "macos")]
        let builder = builder.plugin(tauri_nspanel::init());

        // App commands. build.rs declares them in the app ACL manifest, so each
        // one is callable only where a capability grants it.
        #[cfg(not(debug_assertions))]
        let builder = builder.invoke_handler(tauri::generate_handler![
            google_oauth::google_oauth_listen,
            google_oauth::google_oauth_wait,
            google_oauth::google_oauth_cancel,
            google_oauth::google_oauth_open_browser,
            voiceprint_oauth::voiceprint_oauth_authorize,
            manage_storage::open_manage_storage,
            privacy_policy::open_privacy_policy,
            update_check::check_desktop_update,
            update_check::open_desktop_release,
            in_app_webview::in_app_webview_open,
            in_app_webview::in_app_webview_resize,
            in_app_webview::in_app_webview_close,
            in_app_webview::in_app_webview_set_visible,
            app_menu::desktop_menu_sync_state,
            app_menu::desktop_menu_take_pending_action,
            trustbot_models::trustbot_local_models_probe,
            trustbot_models::trustbot_provider_probe,
            desktop_update::desktop_update_status,
            desktop_update::desktop_update_check,
            desktop_update::desktop_update_install,
            recorder::files::append_audio_chunk,
            ptx_upload::ptx_audio_metadata,
            ptx_upload::ptx_upload_audio,
            ptx_upload::ptx_cancel_audio_upload,
            recorder::files::audio_file_size,
            recorder::files::read_audio_chunk,
            recorder::files::finalize_audio_file,
            recorder::files::recorder_whisper_stage_audio,
            recorder::files::recorder_audio_envelope,
            recorder::files::recorder_whisper_cleanup_stages,
            local::recorder_local_stt_start,
            local::recorder_local_stt_stop,
            channel_diarizer::recorder_diarize_channel,
            recorder::files::delete_audio_file,
            recorder::engine::recorder_start,
            recorder::engine::recorder_pause,
            recorder::engine::recorder_set_max_duration,
            recorder::engine::recorder_resume,
            recorder::engine::recorder_stop,
            recorder::engine::recorder_stop_durable,
            recorder::engine::recorder_discard_durable,
            recorder::engine::recorder_finish,
            recorder_quit_anyway,
            record_launch::recorder_take_start_request,
            record_launch::recorder_take_stop_request,
            recorder::engine::recorder_status,
            recorder::engine::recorder_list_inputs,
            recorder::engine::recorder_select_input,
            recorder::engine::recorder_recover,
            recorder::engine::recorder_stopped_list,
            recorder::engine::recorder_acknowledge,
            recorder::engine::recorder_failed_list,
            recorder::engine::recorder_failed_retry,
            recorder::engine::recorder_failed_delete,
            recorder::live_transcript::recorder_live_transcript,
            recorder::extras::recorder_models_list,
            recorder::extras::recorder_models_get,
            recorder::extras::recorder_models_select,
            recorder::extras::recorder_models_download,
            recorder::extras::recorder_models_progress,
            recorder::extras::recorder_system_audio_get,
            recorder::extras::recorder_system_audio_set,
            recorder::extras::recorder_system_audio_consent_get,
            recorder::extras::recorder_system_audio_consent_set,
            call_names::call_names_get,
            call_names::call_names_set,
            call_names::call_names_open_settings,
            call_names::call_names_read,
            call_names::call_names_clear,
            call_names::call_names_speaking_read,
            call_prompt::call_prompt_get,
            call_prompt::call_prompt_set,
            call_prompt::call_prompt_state,
            call_prompt::call_prompt_start,
            call_prompt::call_prompt_dismiss,
            call_prompt::call_prompt_stop,
            call_prompt::call_prompt_open,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_read,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_write,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_clear,
        ]);
        // Debug builds add a diagnostic that lets the webview verify the
        // native wiring in one invoke before any recording is attempted.
        #[cfg(debug_assertions)]
        let builder = builder.invoke_handler(tauri::generate_handler![
            google_oauth::google_oauth_listen,
            google_oauth::google_oauth_wait,
            google_oauth::google_oauth_cancel,
            google_oauth::google_oauth_open_browser,
            voiceprint_oauth::voiceprint_oauth_authorize,
            manage_storage::open_manage_storage,
            privacy_policy::open_privacy_policy,
            update_check::check_desktop_update,
            update_check::open_desktop_release,
            in_app_webview::in_app_webview_open,
            in_app_webview::in_app_webview_resize,
            in_app_webview::in_app_webview_close,
            in_app_webview::in_app_webview_set_visible,
            app_menu::desktop_menu_sync_state,
            app_menu::desktop_menu_take_pending_action,
            trustbot_models::trustbot_local_models_probe,
            trustbot_models::trustbot_provider_probe,
            desktop_update::desktop_update_status,
            desktop_update::desktop_update_check,
            desktop_update::desktop_update_install,
            recorder::files::append_audio_chunk,
            ptx_upload::ptx_audio_metadata,
            ptx_upload::ptx_upload_audio,
            ptx_upload::ptx_cancel_audio_upload,
            recorder::files::audio_file_size,
            recorder::files::read_audio_chunk,
            recorder::files::finalize_audio_file,
            recorder::files::recorder_whisper_stage_audio,
            recorder::files::recorder_audio_envelope,
            recorder::files::recorder_whisper_cleanup_stages,
            local::recorder_local_stt_start,
            local::recorder_local_stt_stop,
            channel_diarizer::recorder_diarize_channel,
            recorder::files::delete_audio_file,
            recorder::engine::recorder_start,
            recorder::engine::recorder_pause,
            recorder::engine::recorder_set_max_duration,
            recorder::engine::recorder_resume,
            recorder::engine::recorder_stop,
            recorder::engine::recorder_stop_durable,
            recorder::engine::recorder_discard_durable,
            recorder::engine::recorder_finish,
            recorder_quit_anyway,
            record_launch::recorder_take_start_request,
            record_launch::recorder_take_stop_request,
            recorder::engine::recorder_status,
            recorder::engine::recorder_list_inputs,
            recorder::engine::recorder_select_input,
            recorder::engine::recorder_recover,
            recorder::engine::recorder_stopped_list,
            recorder::engine::recorder_acknowledge,
            recorder::engine::recorder_failed_list,
            recorder::engine::recorder_failed_retry,
            recorder::engine::recorder_failed_delete,
            recorder::live_transcript::recorder_live_transcript,
            recorder::extras::recorder_models_list,
            recorder::extras::recorder_models_get,
            recorder::extras::recorder_models_select,
            recorder::extras::recorder_models_download,
            recorder::extras::recorder_models_progress,
            recorder::extras::recorder_system_audio_get,
            recorder::extras::recorder_system_audio_set,
            recorder::extras::recorder_system_audio_consent_get,
            recorder::extras::recorder_system_audio_consent_set,
            call_names::call_names_get,
            call_names::call_names_set,
            call_names::call_names_open_settings,
            call_names::call_names_read,
            call_names::call_names_clear,
            call_names::call_names_speaking_read,
            call_prompt::call_prompt_get,
            call_prompt::call_prompt_set,
            call_prompt::call_prompt_state,
            call_prompt::call_prompt_start,
            call_prompt::call_prompt_dismiss,
            call_prompt::call_prompt_stop,
            call_prompt::call_prompt_open,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_read,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_write,
            #[cfg(target_os = "macos")]
            voiceprint_renewal::voiceprint_renewal_clear,
            smoke::exo_desktop_smoke,
            dev_log::append_dev_log,
            dev_log::debug_logging_enabled,
        ]);

        builder.setup(|app| {
            #[cfg(target_os = "macos")]
            app_icon::install();
            install_recorder_runtime(app);
            desktop_update::install(app);
            if let Err(error) = recorder::refresh_finishing_quit(app.handle()) {
                FINISHING_QUIT.store(false, std::sync::atomic::Ordering::SeqCst);
                tracing::error!(target: "exo_dev::recorder", kind = "pipeline",
                    source_id = "recorder-stopped", operation = "startup_journal_scan",
                    phase = "failed", error = %error);
            }
            app.add_capability(include_str!(
                "../capabilities-transcription/transcription.json"
            ))?;
            // The call prompt's tile window: its event and its three commands only. Without
            // it the tile cannot work, but the app must still start.
            if let Err(error) = app.add_capability(include_str!(
                "../capabilities-transcription/call-prompt.json"
            )) {
                tracing::error!(target: "exo_dev::call_prompt", operation = "add_capability",
                    error = %error);
            }
            app_menu::install(app)?;
            // Shortcut and menu-bar item start a recording. Neither is required
            // for the app to work, so a failure is logged, not fatal.
            if let Err(error) = record_launch::install(app) {
                tracing::error!(target: "exo_dev::record_launch", operation = "install",
                    error = %error);
            }
            // Names in the call. The thread reads nothing until a recording of both
            // sides is live and the user has turned the setting on.
            call_names::start(app.handle());
            // Offer to record when a call starts. The thread reads nothing while the
            // setting is off; a failure is logged, never fatal.
            call_prompt::start(app.handle());
            #[cfg(any(debug_assertions, feature = "ipc-selftest"))]
            ipc_selftest::maybe_run(app);
            // EXO_SMOKE=1 runs real plugin invokes in the webview (debug only).
            #[cfg(debug_assertions)]
            {
                app.add_capability(smoke::SMOKE_CAPABILITY)?;
                smoke::maybe_run(app);
            }
            Ok(())
        })
    };

    let app = builder
        .build(tauri::generate_context!())
        .expect("error building Exo");
    #[cfg(feature = "perf-probe")]
    perf_probe::maybe_run(app.handle(), run_wall);
    app.run(|app, event| {
            #[cfg(feature = "transcription")]
            match event {
                tauri::RunEvent::ExitRequested { code, api, .. } => {
                    use tauri::Emitter;
                    if guard_user_exit(
                        FINISHING_QUIT.load(std::sync::atomic::Ordering::SeqCst),
                        code,
                    ) {
                        api.prevent_exit();
                        let _ = app.emit("exo://recorder-exit-requested", ());
                    }
                }
                // The call prompt's tile and child webviews must close with the main window.
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { .. },
                    ..
                } if label == "main" => in_app_webview::close_in_app_webview(app),
                // Track user drags on the floating call prompt panel so size transitions preserve placement.
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Moved(pos),
                    ..
                } if label == call_prompt::WINDOW_LABEL => {
                    call_prompt::window_moved(app, pos.x, pos.y);
                }
                // The call prompt's tile must not keep the app open without its main window.
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Destroyed,
                    ..
                } if label == "main" => {
                    call_prompt::main_window_destroyed(app);
                    in_app_webview::close_in_app_webview(app);
                }
                // The call-names reader puts back what it changed in a browser; a running Cohere
                // Transcribe helper is ended.
                tauri::RunEvent::Exit => {
                    in_app_webview::close_in_app_webview(app);
                    call_prompt::stop(app);
                    call_names::stop(app);
                    recorder::tstt_live::stop_on_exit(app);
                    local::kill_local_stt_jobs(app);
                }
                _ => {}
            }
            #[cfg(not(feature = "transcription"))]
            match event {
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed,
                    ..
                } if label == "main" => in_app_webview::close_in_app_webview(app),
                tauri::RunEvent::Exit => in_app_webview::close_in_app_webview(app),
                _ => {}
            }
        });
}

#[cfg(all(test, feature = "transcription"))]
mod finishing_exit_tests {
    #[test]
    fn app_menu_quit_is_guarded_only_for_user_exit_while_finishing() {
        assert!(super::guard_user_exit(true, None));
        assert!(!super::guard_user_exit(false, None));
        assert!(!super::guard_user_exit(true, Some(0)));
    }
}

#[cfg(all(test, feature = "transcription"))]
mod tests {
    use tauri::Manager;

    #[tokio::test]
    async fn corrupt_settings_do_not_block_recorder_setup() {
        let vault =
            std::env::temp_dir().join(format!("exo-corrupt-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&vault).unwrap();
        std::fs::write(vault.join("settings.json"), "{invalid json").unwrap();

        let mut app = tauri::test::mock_builder()
            .manage(tauri_plugin_settings::StartupSnapshot::new(vault.clone()))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();

        super::install_recorder_runtime(&mut app);

        assert!(
            app.try_state::<super::recorder::RecorderRuntime>()
                .is_some()
        );
        assert!(app.try_state::<super::recorder::engine::Engine>().is_none());
        assert!(
            app.state::<tauri_plugin_settings::StartupSnapshot>()
                .load()
                .await
                .is_err()
        );
        assert!(
            super::recorder::extras::load_system_audio(app.handle())
                .await
                .is_err()
        );
        std::fs::remove_dir_all(vault).unwrap();
    }
}

#[cfg(test)]
mod csp_config_tests {
    use std::collections::HashMap;
    use tauri::utils::config::{Config, CspDirectiveSources};

    #[test]
    fn desktop_csp_keeps_unsafe_inline_styles_without_tauri_nonce_modification() {
        let config: Config = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must deserialize as Tauri Config");

        let security = &config.app.security;
        assert!(
            !security.dangerous_disable_asset_csp_modification.can_modify("style-src"),
            "style-src asset CSP modification must be disabled so Tauri does not add a nonce to index.html <style> and invalidate 'unsafe-inline'"
        );
        assert!(
            security.dangerous_disable_asset_csp_modification.can_modify("script-src"),
            "script-src asset CSP modification must remain enabled so Tauri still hashes bundled and inline scripts"
        );

        let csp_map: HashMap<String, CspDirectiveSources> = security
            .csp
            .clone()
            .expect("desktop tauri.conf.json must define app.security.csp")
            .into();
        let style_src: Vec<String> = csp_map
            .get("style-src")
            .expect("desktop CSP must define style-src")
            .clone()
            .into();
        assert!(
            style_src.iter().any(|src| src == "'unsafe-inline'"),
            "desktop style-src must allow 'unsafe-inline' for runtime-injected styles (OpenKey modal, UI libraries)"
        );
        assert!(
            !style_src
                .iter()
                .any(|src| src.starts_with("'nonce-") || src.starts_with("'sha")),
            "desktop style-src must not include nonces or hashes that cause 'unsafe-inline' to be ignored: {style_src:?}"
        );
    }
}
