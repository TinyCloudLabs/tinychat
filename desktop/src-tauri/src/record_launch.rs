//! Start a recording from outside the window: a global keyboard shortcut and
//! the menu-bar (tray) item. Both bring the main window forward and ask the web
//! app to start recording through its own Record action (RecorderProvider), so
//! there is one recording path. Both are registered here in Rust: no capability
//! grants the global-shortcut or tray commands to the webview.
//!
//! A request is held here until the web app claims it with
//! `recorder_take_start_request`. The event only prompts the claim, so a press
//! made while the webview is still loading (or reloading) is not lost, and a
//! press is acted on at most once.
//!
//! The call prompt's tile stops a recording the same way, through the web app's
//! own Stop: a stop request held here (`StopRequest`), the event
//! `exo://recorder-stop-requested`, and the claim `recorder_take_stop_request`.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::image::Image;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// ⌘⇧⌥R on macOS, Ctrl+Shift+Alt+R elsewhere. A global shortcut fires in every
/// app, so it takes three modifiers: Cmd+Shift+R is a browser's hard reload,
/// Cmd+Shift+5 the system screen recorder.
pub const RECORD_SHORTCUT: &str = "CommandOrControl+Shift+Alt+R";
/// Prompts the web app to claim the request (`recorder_take_start_request`).
pub const START_REQUESTED_EVENT: &str = "exo://recorder-start-requested";
/// Prompts the web app to claim a stop request (`recorder_take_stop_request`) and to
/// stop the recording with its own Stop, so the note is finalized and saved as usual.
pub const STOP_REQUESTED_EVENT: &str = "exo://recorder-stop-requested";

/// Long enough for a webview still loading at launch to subscribe and claim a
/// request; short enough that a reload minutes later never starts a recording
/// nobody just asked for.
const START_REQUEST_TTL: Duration = Duration::from_secs(15);

/// The latest unclaimed Start recording request.
#[derive(Default)]
pub struct StartRequest(Mutex<Option<Instant>>);

impl StartRequest {
    fn request(&self, at: Instant) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(at);
    }

    fn take(&self, now: Instant) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .is_some_and(|at| now.saturating_duration_since(at) <= START_REQUEST_TTL)
    }
}

/// The latest unclaimed Stop recording request (from the call prompt's tile). It
/// expires as a start request does.
#[derive(Default)]
pub struct StopRequest(StartRequest);

/// True once per request: the web app then stops the recording with its own Stop.
#[tauri::command]
pub fn recorder_take_stop_request(request: tauri::State<'_, StopRequest>) -> bool {
    request.0.take(Instant::now())
}

/// True once per request: the web app then starts (or shows) the recorder. The call prompt is
/// told of each claim, so its status file can say how long one took after its "Start".
#[tauri::command]
pub fn recorder_take_start_request(
    app: tauri::AppHandle,
    request: tauri::State<'_, StartRequest>,
) -> bool {
    let claimed = request.take(Instant::now());
    if claimed {
        crate::call_prompt::start_claimed(&app);
    }
    claimed
}

const MENU_RECORD: &str = "record";
const MENU_OPEN: &str = "open";
const MENU_LOCAL_NODE_STATUS: &str = "local_node.status";
const MENU_LOCAL_NODE_TOGGLE: &str = "local_node.toggle";

fn local_node_status_label(running: bool) -> &'static str {
    if running {
        "Local Node: Running"
    } else {
        "Local Node: Stopped"
    }
}

fn local_node_toggle_label(running: bool) -> &'static str {
    if running {
        "Stop Local Node"
    } else {
        "Start Local Node"
    }
}

fn is_local_node_toggle(id: &str) -> bool {
    id == MENU_LOCAL_NODE_TOGGLE
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Launch {
    Record,
    Open,
}

fn menu_launch(id: &str) -> Option<Launch> {
    match id {
        MENU_RECORD => Some(Launch::Record),
        MENU_OPEN => Some(Launch::Open),
        _ => None,
    }
}

/// One recording per press: the key's release does nothing.
fn shortcut_launch(state: ShortcutState) -> Option<Launch> {
    (state == ShortcutState::Pressed).then_some(Launch::Record)
}

fn launch<R: Runtime>(app: &AppHandle<R>, launch: Launch) {
    show_main(app);
    if launch == Launch::Record {
        request_start(app);
    }
}

/// Brings the main window forward. Also used by the call prompt when a start needs the user.
pub(crate) fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_window("main") {
        for (operation, result) in [
            ("show", window.show()),
            ("unminimize", window.unminimize()),
            ("set_focus", window.set_focus()),
        ] {
            if let Err(error) = result {
                tracing::warn!(target: "exo_dev::record_launch", operation, error = %error);
            }
        }
    }
}

/// Asks the web app to start a recording, as the shortcut and the menu-bar item do. Also used
/// by the call prompt's "Start", which brings no window forward when nothing needs the user.
pub(crate) fn request_start<R: Runtime>(app: &AppHandle<R>) {
    app.state::<StartRequest>().request(Instant::now());
    if let Err(error) = app.emit(START_REQUESTED_EVENT, ()) {
        tracing::warn!(target: "exo_dev::record_launch", operation = "emit", error = %error);
    }
}

/// Asks the web app to stop the recording through its own Stop, without bringing a
/// window forward. Used by the call prompt's "Stop".
pub(crate) fn request_stop<R: Runtime>(app: &AppHandle<R>) {
    let Some(request) = app.try_state::<StopRequest>() else {
        return;
    };
    request.0.request(Instant::now());
    if let Err(error) = app.emit(STOP_REQUESTED_EVENT, ()) {
        tracing::warn!(target: "exo_dev::record_launch", operation = "emit_stop", error = %error);
    }
}

/// Registers the shortcut and the menu-bar item. A shortcut another app already
/// owns is logged and skipped: the menu-bar item still starts a recording.
pub fn install<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    app.handle()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
    if let Err(error) =
        app.global_shortcut()
            .on_shortcut(RECORD_SHORTCUT, |app, _shortcut, event| {
                if let Some(action) = shortcut_launch(event.state) {
                    launch(app, action);
                }
            })
    {
        tracing::warn!(target: "exo_dev::record_launch", operation = "register_shortcut",
            shortcut = RECORD_SHORTCUT, error = %error);
    }

    let record_item = MenuItem::with_id(
        app,
        MENU_RECORD,
        "Start recording",
        true,
        Some(RECORD_SHORTCUT),
    )?;
    let open_item = MenuItem::with_id(app, MENU_OPEN, "Open TinyCloud One", true, None::<&str>)?;

    let (menu, local_node_items) = if crate::local_node::is_installed() {
        let running = crate::local_node::is_running_sync();
        let separator = PredefinedMenuItem::separator(app)?;
        let status_item = MenuItem::with_id(
            app,
            MENU_LOCAL_NODE_STATUS,
            local_node_status_label(running),
            false,
            None::<&str>,
        )?;
        let toggle_item = MenuItem::with_id(
            app,
            MENU_LOCAL_NODE_TOGGLE,
            local_node_toggle_label(running),
            true,
            None::<&str>,
        )?;
        let items: [&dyn IsMenuItem<R>; 5] = [
            &record_item,
            &open_item,
            &separator,
            &status_item,
            &toggle_item,
        ];
        (Menu::with_items(app, &items)?, Some((status_item, toggle_item)))
    } else {
        (Menu::with_items(app, &[&record_item, &open_item])?, None)
    };

    TrayIconBuilder::with_id("exo-record")
        .icon(Image::from_bytes(include_bytes!(
            "../icons/tray-record-template.png"
        ))?)
        .icon_as_template(true)
        .tooltip("TinyCloud One")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| {
            let id = event.id().as_ref();
            if let Some(action) = menu_launch(id) {
                launch(app, action);
            } else if is_local_node_toggle(id) {
                if let Some((status_item, toggle_item)) = local_node_items.clone() {
                    std::thread::spawn(move || {
                        let action = if crate::local_node::is_running_sync() {
                            crate::local_node::LocalNodeAction::Stop
                        } else {
                            crate::local_node::LocalNodeAction::Start
                        };
                        if let Err(error) = crate::local_node::run_service_action_blocking(action) {
                            tracing::warn!(target: "exo_dev::record_launch", operation = "local_node_toggle", error = %error);
                        }
                        let running = crate::local_node::is_running_sync();
                        let _ = status_item.set_text(local_node_status_label(running));
                        let _ = toggle_item.set_text(local_node_toggle_label(running));
                    });
                }
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

    #[test]
    fn record_shortcut_is_command_or_control_shift_alt_r() {
        let shortcut: Shortcut = RECORD_SHORTCUT.parse().unwrap();
        let primary = if cfg!(target_os = "macos") {
            Modifiers::SUPER
        } else {
            Modifiers::CONTROL
        };
        assert_eq!(
            shortcut,
            Shortcut::new(
                Some(primary | Modifiers::SHIFT | Modifiers::ALT),
                Code::KeyR
            )
        );
    }

    #[test]
    fn only_the_press_starts_a_recording() {
        assert_eq!(
            shortcut_launch(ShortcutState::Pressed),
            Some(Launch::Record)
        );
        assert_eq!(shortcut_launch(ShortcutState::Released), None);
    }

    #[test]
    fn menu_items_route_to_record_and_open() {
        assert_eq!(menu_launch(MENU_RECORD), Some(Launch::Record));
        assert_eq!(menu_launch(MENU_OPEN), Some(Launch::Open));
        assert_eq!(menu_launch(MENU_LOCAL_NODE_TOGGLE), None);
        assert_eq!(menu_launch("quit"), None);
    }

    #[test]
    fn local_node_tray_labels_match_running_state() {
        assert_eq!(local_node_status_label(true), "Local Node: Running");
        assert_eq!(local_node_status_label(false), "Local Node: Stopped");
        assert_eq!(local_node_toggle_label(true), "Stop Local Node");
        assert_eq!(local_node_toggle_label(false), "Start Local Node");
        assert!(is_local_node_toggle(MENU_LOCAL_NODE_TOGGLE));
        assert!(!is_local_node_toggle(MENU_OPEN));
    }

    #[test]
    fn a_request_is_claimed_once_and_only_while_fresh() {
        let request = StartRequest::default();
        let at = Instant::now();
        assert!(!request.take(at));
        request.request(at);
        assert!(request.take(at + START_REQUEST_TTL));
        assert!(!request.take(at + START_REQUEST_TTL));
        request.request(at);
        assert!(!request.take(at + START_REQUEST_TTL + Duration::from_millis(1)));
        assert!(!request.take(at));
    }

    #[test]
    fn the_web_listener_uses_the_event_and_the_claim_command() {
        let listener = include_str!("../../../frontend/src/capture/recorder/recordShortcut.ts");
        assert!(listener.contains(&format!("\"{START_REQUESTED_EVENT}\"")));
        assert!(listener.contains("\"recorder_take_start_request\""));
    }

    #[test]
    fn a_stop_request_is_claimed_once_and_only_while_fresh() {
        let request = StopRequest::default();
        let at = Instant::now();
        assert!(!request.0.take(at));
        request.0.request(at);
        assert!(request.0.take(at + START_REQUEST_TTL));
        assert!(!request.0.take(at + START_REQUEST_TTL));
        request.0.request(at);
        assert!(!request
            .0
            .take(at + START_REQUEST_TTL + Duration::from_millis(1)));
        assert_ne!(STOP_REQUESTED_EVENT, START_REQUESTED_EVENT);
    }
}
