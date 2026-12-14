//! The app's menu bar: the macOS app menu and the File/Edit/View/Window/Help menus of Windows and
//! Linux. Built natively here; no capability grants `plugin:menu|*` to any webview.
//!
//! The menu is described once as data (`build_menu_spec`), so every platform and build is
//! testable on any host, and then turned into Tauri menu items (`build_menu`).
//!
//! Items that act inside the web app (Check for Updates…, Settings…, New Chat, in-app Help) send
//! `MENU_ACTION_EVENT` to the main webview only, and hold the action here until the web app claims
//! it with `desktop_menu_take_pending_action`. A click made while the webview is still loading is
//! therefore not lost, and each action carries a monotonic id so it is acted on at most once.
//!
//! Settings…, New Chat and New Recording start disabled; the web app enables them through
//! `desktop_menu_sync_state` once the screen they lead to exists.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{
    AboutMetadata, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID,
    WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;

// Ids are namespaced so they never collide with the tray menu's ("record", "open"): every menu
// handler receives every menu event.
pub const MENU_CHECK_UPDATES: &str = "app.check_updates";
pub const MENU_SETTINGS: &str = "app.settings";
#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
pub const MENU_NEW_RECORDING: &str = "file.new_recording";
pub const MENU_NEW_CHAT: &str = "file.new_chat";
pub const MENU_VIEW_RELOAD: &str = "view.reload";
pub const MENU_VIEW_ACTUAL_SIZE: &str = "view.actual_size";
pub const MENU_VIEW_ZOOM_IN: &str = "view.zoom_in";
pub const MENU_VIEW_ZOOM_OUT: &str = "view.zoom_out";
pub const MENU_HELP_APP: &str = "help.app";
pub const MENU_HELP_WEBSITE: &str = "help.website";

/// Sent to the main webview only, with a `MenuActionPayload`.
pub const MENU_ACTION_EVENT: &str = "exo://menu-action";

const HELP_DOCS_URL: &str = "https://docs.tinycloud.xyz";
const WEBSITE_URL: &str = "https://tinycloud.one";

const APP_NAME: &str = "TinyCloud One";
const MAIN_LABEL: &str = "main";

/// Same as the Start recording request (record_launch.rs): long enough for a webview still
/// loading at launch to subscribe and claim; short enough that a later reload acts on nothing.
pub const PENDING_ACTION_TTL: Duration = Duration::from_secs(15);

pub const ZOOM_MIN_PCT: u16 = 80;
pub const ZOOM_MAX_PCT: u16 = 200;
pub const ZOOM_STEP_PCT: u16 = 10;
pub const ZOOM_DEFAULT_PCT: u16 = 100;

/// What the web app acts on. The strings are the frontend's `DesktopMenuAction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuAction {
    CheckUpdates,
    Settings,
    NewChat,
    Help,
}

impl MenuAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CheckUpdates => "check-updates",
            Self::Settings => "settings",
            Self::NewChat => "new-chat",
            Self::Help => "help",
        }
    }
}

/// The event payload and the claim's answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MenuActionPayload {
    pub id: u64,
    pub action: &'static str,
}

// ---------------------------------------------------------------------------------------------
// Menu specification (pure data, tested on every host)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuPlatform {
    MacOs,
    Other,
}

impl MenuPlatform {
    pub const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Other
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Predefined {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Quit,
    CloseWindow,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Fullscreen,
    Minimize,
    Maximize,
    BringAllToFront,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuEntry {
    Item {
        id: &'static str,
        label: &'static str,
        enabled: bool,
        accelerator: Option<&'static str>,
    },
    Predefined {
        kind: Predefined,
        label: Option<&'static str>,
    },
    Separator,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmenuSpec {
    /// `WINDOW_SUBMENU_ID` / `HELP_SUBMENU_ID` let macOS treat them as its Window and Help menus.
    pub id: Option<&'static str>,
    pub label: &'static str,
    pub entries: Vec<MenuEntry>,
}

const fn item(
    id: &'static str,
    label: &'static str,
    enabled: bool,
    accelerator: Option<&'static str>,
) -> MenuEntry {
    MenuEntry::Item {
        id,
        label,
        enabled,
        accelerator,
    }
}

const fn predefined(kind: Predefined, label: Option<&'static str>) -> MenuEntry {
    MenuEntry::Predefined { kind, label }
}

/// The record shortcut, also shown beside New Recording (record_launch.rs `RECORD_SHORTCUT`).
const NEW_RECORDING_ACCELERATOR: &str = "CommandOrControl+Shift+Alt+R";

fn about_entry() -> MenuEntry {
    predefined(Predefined::About, Some("About TinyCloud One"))
}

fn new_items(transcription: bool) -> Vec<MenuEntry> {
    let mut entries = Vec::new();
    if transcription {
        entries.push(item(
            MENU_NEW_RECORDING,
            "New Recording",
            false,
            Some(NEW_RECORDING_ACCELERATOR),
        ));
    }
    entries.push(item(MENU_NEW_CHAT, "New Chat", false, Some("CmdOrCtrl+N")));
    entries
}

fn settings_entry() -> MenuEntry {
    item(MENU_SETTINGS, "Settings…", false, Some("CmdOrCtrl+,"))
}

fn check_updates_entry() -> MenuEntry {
    item(MENU_CHECK_UPDATES, "Check for Updates…", true, None)
}

fn edit_menu() -> SubmenuSpec {
    SubmenuSpec {
        id: None,
        label: "Edit",
        entries: vec![
            predefined(Predefined::Undo, None),
            predefined(Predefined::Redo, None),
            MenuEntry::Separator,
            predefined(Predefined::Cut, None),
            predefined(Predefined::Copy, None),
            predefined(Predefined::Paste, None),
            predefined(Predefined::SelectAll, None),
        ],
    }
}

fn view_entries() -> Vec<MenuEntry> {
    vec![
        item(MENU_VIEW_RELOAD, "Reload", true, Some("CmdOrCtrl+R")),
        MenuEntry::Separator,
        item(MENU_VIEW_ACTUAL_SIZE, "Actual Size", true, Some("CmdOrCtrl+0")),
        // The accelerator parser reads "=" (the key), not "+".
        item(MENU_VIEW_ZOOM_IN, "Zoom In", true, Some("CmdOrCtrl+=")),
        item(MENU_VIEW_ZOOM_OUT, "Zoom Out", true, Some("CmdOrCtrl+-")),
    ]
}

fn help_links() -> Vec<MenuEntry> {
    vec![
        item(MENU_HELP_APP, "TinyCloud One Help", true, None),
        item(MENU_HELP_WEBSITE, "TinyCloud Website", true, None),
    ]
}

/// The whole menu bar for one platform and build. New Recording exists only in builds that can
/// record.
pub fn build_menu_spec(platform: MenuPlatform, transcription: bool) -> Vec<SubmenuSpec> {
    match platform {
        MenuPlatform::MacOs => {
            let mut file = new_items(transcription);
            file.extend([
                MenuEntry::Separator,
                predefined(Predefined::CloseWindow, None),
            ]);
            let mut view = view_entries();
            view.extend([
                MenuEntry::Separator,
                predefined(Predefined::Fullscreen, None),
            ]);
            vec![
                SubmenuSpec {
                    id: None,
                    label: APP_NAME,
                    entries: vec![
                        about_entry(),
                        check_updates_entry(),
                        MenuEntry::Separator,
                        settings_entry(),
                        MenuEntry::Separator,
                        predefined(Predefined::Services, None),
                        MenuEntry::Separator,
                        predefined(Predefined::Hide, Some("Hide TinyCloud One")),
                        predefined(Predefined::HideOthers, None),
                        predefined(Predefined::ShowAll, None),
                        MenuEntry::Separator,
                        predefined(Predefined::Quit, Some("Quit TinyCloud One")),
                    ],
                },
                SubmenuSpec {
                    id: None,
                    label: "File",
                    entries: file,
                },
                edit_menu(),
                SubmenuSpec {
                    id: None,
                    label: "View",
                    entries: view,
                },
                SubmenuSpec {
                    id: Some(WINDOW_SUBMENU_ID),
                    label: "Window",
                    entries: vec![
                        predefined(Predefined::Minimize, None),
                        predefined(Predefined::Maximize, Some("Zoom")),
                        MenuEntry::Separator,
                        predefined(Predefined::BringAllToFront, None),
                    ],
                },
                SubmenuSpec {
                    id: Some(HELP_SUBMENU_ID),
                    label: "Help",
                    entries: help_links(),
                },
            ]
        }
        MenuPlatform::Other => {
            let mut file = new_items(transcription);
            file.extend([
                MenuEntry::Separator,
                settings_entry(),
                MenuEntry::Separator,
                predefined(Predefined::CloseWindow, None),
                predefined(Predefined::Quit, None),
            ]);
            let mut help = help_links();
            help.extend([MenuEntry::Separator, check_updates_entry(), about_entry()]);
            vec![
                SubmenuSpec {
                    id: None,
                    label: "File",
                    entries: file,
                },
                edit_menu(),
                SubmenuSpec {
                    id: None,
                    label: "View",
                    entries: view_entries(),
                },
                SubmenuSpec {
                    id: Some(WINDOW_SUBMENU_ID),
                    label: "Window",
                    entries: vec![
                        predefined(Predefined::Minimize, None),
                        predefined(Predefined::Maximize, Some("Maximize")),
                    ],
                },
                SubmenuSpec {
                    id: Some(HELP_SUBMENU_ID),
                    label: "Help",
                    entries: help,
                },
            ]
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Zoom (pure)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomStep {
    ActualSize,
    In,
    Out,
}

/// The next zoom level, kept within 80%–200% in 10% steps.
pub fn next_zoom(current: u16, step: ZoomStep) -> u16 {
    let current = current.clamp(ZOOM_MIN_PCT, ZOOM_MAX_PCT);
    match step {
        ZoomStep::ActualSize => ZOOM_DEFAULT_PCT,
        ZoomStep::In => current.saturating_add(ZOOM_STEP_PCT).min(ZOOM_MAX_PCT),
        ZoomStep::Out => current.saturating_sub(ZOOM_STEP_PCT).max(ZOOM_MIN_PCT),
    }
}

/// Whether Zoom In and Zoom Out can still act at this level.
pub fn zoom_controls(pct: u16) -> (bool, bool) {
    (pct < ZOOM_MAX_PCT, pct > ZOOM_MIN_PCT)
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

/// Which web-app destinations exist right now (`desktop_menu_sync_state`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MenuAvailability {
    pub settings: bool,
    pub new_chat: bool,
    pub new_recording: bool,
    pub help_in_app: bool,
}

#[derive(Debug, Clone, Copy)]
struct PendingAction {
    id: u64,
    action: MenuAction,
    at: Instant,
}

#[derive(Debug)]
struct Inner {
    availability: MenuAvailability,
    zoom_pct: u16,
    next_id: u64,
    pending: Option<PendingAction>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            availability: MenuAvailability::default(),
            zoom_pct: ZOOM_DEFAULT_PCT,
            next_id: 0,
            pending: None,
        }
    }
}

#[derive(Debug, Default)]
pub struct AppMenuState(Mutex<Inner>);

impl AppMenuState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn availability(&self) -> MenuAvailability {
        self.lock().availability
    }

    pub fn set_availability(&self, availability: MenuAvailability) {
        self.lock().availability = availability;
    }

    /// Holds `action` for the web app to claim, replacing an older unclaimed one.
    pub fn record_action(&self, action: MenuAction, at: Instant) -> MenuActionPayload {
        let mut inner = self.lock();
        inner.next_id += 1;
        let id = inner.next_id;
        inner.pending = Some(PendingAction { id, action, at });
        MenuActionPayload {
            id,
            action: action.as_str(),
        }
    }

    /// The held action, once, and only while fresh.
    pub fn take_action(&self, now: Instant) -> Option<MenuActionPayload> {
        self.lock()
            .pending
            .take()
            .filter(|p| now.saturating_duration_since(p.at) <= PENDING_ACTION_TTL)
            .map(|p| MenuActionPayload {
                id: p.id,
                action: p.action.as_str(),
            })
    }

    #[cfg(test)]
    pub(crate) fn zoom_pct(&self) -> u16 {
        self.lock().zoom_pct
    }

    /// Applies a zoom step and returns the new level.
    pub fn step_zoom(&self, step: ZoomStep) -> u16 {
        let mut inner = self.lock();
        inner.zoom_pct = next_zoom(inner.zoom_pct, step);
        inner.zoom_pct
    }
}

// ---------------------------------------------------------------------------------------------
// Building the native menu
// ---------------------------------------------------------------------------------------------

fn about_metadata<R: Runtime>(app: &AppHandle<R>) -> AboutMetadata<'static> {
    let config = app.config();
    AboutMetadata {
        name: Some(APP_NAME.into()),
        version: Some(app.package_info().version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    }
}

fn predefined_item<R: Runtime>(
    app: &AppHandle<R>,
    kind: Predefined,
    label: Option<&str>,
) -> tauri::Result<PredefinedMenuItem<R>> {
    match kind {
        Predefined::About => PredefinedMenuItem::about(app, label, Some(about_metadata(app))),
        Predefined::Services => PredefinedMenuItem::services(app, label),
        Predefined::Hide => PredefinedMenuItem::hide(app, label),
        Predefined::HideOthers => PredefinedMenuItem::hide_others(app, label),
        Predefined::ShowAll => PredefinedMenuItem::show_all(app, label),
        // Quit asks to exit with no code, so a recording still finishing holds it
        // (lib.rs `guard_user_exit`).
        Predefined::Quit => PredefinedMenuItem::quit(app, label),
        Predefined::CloseWindow => PredefinedMenuItem::close_window(app, label),
        Predefined::Undo => PredefinedMenuItem::undo(app, label),
        Predefined::Redo => PredefinedMenuItem::redo(app, label),
        Predefined::Cut => PredefinedMenuItem::cut(app, label),
        Predefined::Copy => PredefinedMenuItem::copy(app, label),
        Predefined::Paste => PredefinedMenuItem::paste(app, label),
        Predefined::SelectAll => PredefinedMenuItem::select_all(app, label),
        Predefined::Fullscreen => PredefinedMenuItem::fullscreen(app, label),
        Predefined::Minimize => PredefinedMenuItem::minimize(app, label),
        Predefined::Maximize => PredefinedMenuItem::maximize(app, label),
        Predefined::BringAllToFront => PredefinedMenuItem::bring_all_to_front(app, label),
    }
}

/// Turns a spec into the native menu.
pub fn build_menu<R: Runtime>(app: &AppHandle<R>, spec: &[SubmenuSpec]) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    for submenu_spec in spec {
        let submenu = match submenu_spec.id {
            Some(id) => Submenu::with_id(app, id, submenu_spec.label, true)?,
            None => Submenu::new(app, submenu_spec.label, true)?,
        };
        for entry in &submenu_spec.entries {
            match entry {
                MenuEntry::Item {
                    id,
                    label,
                    enabled,
                    accelerator,
                } => submenu.append(&MenuItem::with_id(
                    app,
                    *id,
                    *label,
                    *enabled,
                    *accelerator,
                )?)?,
                MenuEntry::Predefined { kind, label } => {
                    submenu.append(&predefined_item(app, *kind, *label)?)?
                }
                MenuEntry::Separator => submenu.append(&PredefinedMenuItem::separator(app)?)?,
            }
        }
        menu.append(&submenu)?;
    }
    Ok(menu)
}

/// `Menu::get` looks at top-level entries only; the menu's items all sit inside submenus.
pub fn find_menu_item<R: Runtime>(items: Vec<MenuItemKind<R>>, id: &str) -> Option<MenuItem<R>> {
    for entry in items {
        match entry {
            MenuItemKind::MenuItem(item) if item.id().as_ref() == id => return Some(item),
            MenuItemKind::Submenu(submenu) => {
                if let Some(found) = submenu
                    .items()
                    .ok()
                    .and_then(|children| find_menu_item(children, id))
                {
                    return Some(found);
                }
            }
            _ => {}
        }
    }
    None
}

fn set_item_enabled<R: Runtime>(app: &AppHandle<R>, id: &str, enabled: bool) {
    let Some(item) = app
        .menu()
        .and_then(|menu| menu.items().ok())
        .and_then(|items| find_menu_item(items, id))
    else {
        return;
    };
    if let Err(error) = item.set_enabled(enabled) {
        tracing::warn!(target: "exo_dev::app_menu", operation = "set_enabled", id, error = %error);
    }
}

fn apply_availability<R: Runtime>(app: &AppHandle<R>, availability: MenuAvailability) {
    set_item_enabled(app, MENU_SETTINGS, availability.settings);
    set_item_enabled(app, MENU_NEW_CHAT, availability.new_chat);
    #[cfg(feature = "transcription")]
    set_item_enabled(app, MENU_NEW_RECORDING, availability.new_recording);
}

fn apply_zoom_controls<R: Runtime>(app: &AppHandle<R>, pct: u16) {
    let (zoom_in, zoom_out) = zoom_controls(pct);
    set_item_enabled(app, MENU_VIEW_ZOOM_IN, zoom_in);
    set_item_enabled(app, MENU_VIEW_ZOOM_OUT, zoom_out);
}

/// Installs the menu bar. On macOS `set_menu` also makes the Window and Help submenus the
/// system's (after the menu is the app's main menu).
pub fn install<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let handle = app.handle();
    let menu = build_menu(
        handle,
        &build_menu_spec(MenuPlatform::current(), cfg!(feature = "transcription")),
    )?;
    handle.set_menu(menu)?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Commands and events
// ---------------------------------------------------------------------------------------------

/// The web app says which menu destinations exist; the matching items are enabled or disabled.
#[tauri::command]
pub fn desktop_menu_sync_state(
    app: AppHandle,
    state: tauri::State<'_, AppMenuState>,
    settings: bool,
    new_chat: bool,
    new_recording: bool,
    help_in_app: bool,
) {
    let availability = MenuAvailability {
        settings,
        new_chat,
        new_recording: new_recording && cfg!(feature = "transcription"),
        help_in_app,
    };
    state.set_availability(availability);
    apply_availability(&app, availability);
}

/// The held menu action, once per click and only while fresh.
#[tauri::command]
pub fn desktop_menu_take_pending_action(
    state: tauri::State<'_, AppMenuState>,
) -> Option<MenuActionPayload> {
    state.take_action(Instant::now())
}

/// Brings the main window forward.
pub(crate) fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_window(MAIN_LABEL) {
        for (operation, result) in [
            ("show", window.show()),
            ("unminimize", window.unminimize()),
            ("set_focus", window.set_focus()),
        ] {
            if let Err(error) = result {
                tracing::warn!(target: "exo_dev::app_menu", operation, error = %error);
            }
        }
    }
}

fn send_action<R: Runtime>(app: &AppHandle<R>, state: &AppMenuState, action: MenuAction) {
    crate::in_app_webview::close_in_app_webview(app);
    show_main_window(app);
    let payload = state.record_action(action, Instant::now());
    // Only the main webview: in-app link webviews and the call prompt's tile never see it.
    if let Err(error) = app.emit_to(MAIN_LABEL, MENU_ACTION_EVENT, payload) {
        tracing::warn!(target: "exo_dev::app_menu", operation = "emit", error = %error);
    }
}

fn open_url<R: Runtime>(app: &AppHandle<R>, url: &str) {
    if let Err(error) = app.opener().open_url(url, None::<&str>) {
        tracing::warn!(target: "exo_dev::app_menu", operation = "open_url", url, error = %error);
    }
}

fn apply_zoom<R: Runtime>(app: &AppHandle<R>, state: &AppMenuState, step: ZoomStep) {
    let pct = state.step_zoom(step);
    // The main webview, not `get_webview_window`: that returns nothing while an in-app link
    // webview shares the main window.
    if let Some(webview) = app.get_webview(MAIN_LABEL) {
        if let Err(error) = webview.set_zoom(f64::from(pct) / 100.0) {
            tracing::warn!(target: "exo_dev::app_menu", operation = "set_zoom", error = %error);
        }
    }
    apply_zoom_controls(app, pct);
}

/// Answers a click on one of this menu's items. Other ids (the tray menu's) are ignored.
pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(state) = app.try_state::<AppMenuState>() else {
        return;
    };
    let availability = state.availability();
    match id {
        MENU_CHECK_UPDATES => send_action(app, &state, MenuAction::CheckUpdates),
        MENU_SETTINGS if availability.settings => send_action(app, &state, MenuAction::Settings),
        MENU_NEW_CHAT if availability.new_chat => send_action(app, &state, MenuAction::NewChat),
        #[cfg(feature = "transcription")]
        MENU_NEW_RECORDING if availability.new_recording => {
            crate::record_launch::launch_record(app)
        }
        MENU_VIEW_RELOAD => {
            crate::in_app_webview::close_in_app_webview(app);
            let reset = MenuAvailability::default();
            state.set_availability(reset);
            apply_availability(app, reset);
            if let Some(webview) = app.get_webview(MAIN_LABEL) {
                if let Err(error) = webview.reload() {
                    tracing::warn!(target: "exo_dev::app_menu", operation = "reload",
                        error = %error);
                }
            }
        }
        MENU_VIEW_ACTUAL_SIZE => apply_zoom(app, &state, ZoomStep::ActualSize),
        MENU_VIEW_ZOOM_IN => apply_zoom(app, &state, ZoomStep::In),
        MENU_VIEW_ZOOM_OUT => apply_zoom(app, &state, ZoomStep::Out),
        MENU_HELP_APP if availability.help_in_app => send_action(app, &state, MenuAction::Help),
        MENU_HELP_APP => open_url(app, HELP_DOCS_URL),
        MENU_HELP_WEBSITE => open_url(app, WEBSITE_URL),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    const PLATFORMS: [MenuPlatform; 2] = [MenuPlatform::MacOs, MenuPlatform::Other];

    fn all_entries(spec: &[SubmenuSpec]) -> Vec<&MenuEntry> {
        spec.iter().flat_map(|s| s.entries.iter()).collect()
    }

    fn items(spec: &[SubmenuSpec]) -> Vec<(&'static str, &'static str, bool, Option<&'static str>)> {
        all_entries(spec)
            .into_iter()
            .filter_map(|entry| match entry {
                MenuEntry::Item {
                    id,
                    label,
                    enabled,
                    accelerator,
                } => Some((*id, *label, *enabled, *accelerator)),
                _ => None,
            })
            .collect()
    }

    fn labels(entries: &[MenuEntry]) -> Vec<String> {
        entries
            .iter()
            .map(|entry| match entry {
                MenuEntry::Item { label, .. } => (*label).to_string(),
                MenuEntry::Predefined { kind, label } => match label {
                    Some(label) => format!("{kind:?}:{label}"),
                    None => format!("{kind:?}"),
                },
                MenuEntry::Separator => "---".to_string(),
            })
            .collect()
    }

    fn submenu<'a>(spec: &'a [SubmenuSpec], label: &str) -> &'a SubmenuSpec {
        spec.iter().find(|s| s.label == label).unwrap()
    }

    #[test]
    fn top_level_menus_are_in_platform_order() {
        for transcription in [false, true] {
            let mac = build_menu_spec(MenuPlatform::MacOs, transcription);
            assert_eq!(
                mac.iter().map(|s| s.label).collect::<Vec<_>>(),
                ["TinyCloud One", "File", "Edit", "View", "Window", "Help"]
            );
            let other = build_menu_spec(MenuPlatform::Other, transcription);
            assert_eq!(
                other.iter().map(|s| s.label).collect::<Vec<_>>(),
                ["File", "Edit", "View", "Window", "Help"]
            );
            for spec in [&mac, &other] {
                assert_eq!(submenu(spec, "Window").id, Some(WINDOW_SUBMENU_ID));
                assert_eq!(submenu(spec, "Help").id, Some(HELP_SUBMENU_ID));
            }
        }
    }

    #[test]
    fn mac_menus_have_the_exact_entries() {
        for transcription in [false, true] {
            let spec = build_menu_spec(MenuPlatform::MacOs, transcription);
            assert_eq!(
                labels(&submenu(&spec, "TinyCloud One").entries),
                [
                    "About:About TinyCloud One",
                    "Check for Updates…",
                    "---",
                    "Settings…",
                    "---",
                    "Services",
                    "---",
                    "Hide:Hide TinyCloud One",
                    "HideOthers",
                    "ShowAll",
                    "---",
                    "Quit:Quit TinyCloud One",
                ]
            );
            let mut file = Vec::new();
            if transcription {
                file.push("New Recording");
            }
            file.extend(["New Chat", "---", "CloseWindow"]);
            assert_eq!(labels(&submenu(&spec, "File").entries), file);
            assert_eq!(
                labels(&submenu(&spec, "Edit").entries),
                ["Undo", "Redo", "---", "Cut", "Copy", "Paste", "SelectAll"]
            );
            assert_eq!(
                labels(&submenu(&spec, "View").entries),
                [
                    "Reload",
                    "---",
                    "Actual Size",
                    "Zoom In",
                    "Zoom Out",
                    "---",
                    "Fullscreen"
                ]
            );
            assert_eq!(
                labels(&submenu(&spec, "Window").entries),
                ["Minimize", "Maximize:Zoom", "---", "BringAllToFront"]
            );
            assert_eq!(
                labels(&submenu(&spec, "Help").entries),
                ["TinyCloud One Help", "TinyCloud Website"]
            );
        }
    }

    #[test]
    fn windows_and_linux_menus_have_the_exact_entries() {
        for transcription in [false, true] {
            let spec = build_menu_spec(MenuPlatform::Other, transcription);
            let mut file = Vec::new();
            if transcription {
                file.push("New Recording");
            }
            file.extend([
                "New Chat",
                "---",
                "Settings…",
                "---",
                "CloseWindow",
                "Quit",
            ]);
            assert_eq!(labels(&submenu(&spec, "File").entries), file);
            assert_eq!(
                labels(&submenu(&spec, "Edit").entries),
                ["Undo", "Redo", "---", "Cut", "Copy", "Paste", "SelectAll"]
            );
            assert_eq!(
                labels(&submenu(&spec, "View").entries),
                ["Reload", "---", "Actual Size", "Zoom In", "Zoom Out"]
            );
            assert_eq!(
                labels(&submenu(&spec, "Window").entries),
                ["Minimize", "Maximize:Maximize"]
            );
            assert_eq!(
                labels(&submenu(&spec, "Help").entries),
                [
                    "TinyCloud One Help",
                    "TinyCloud Website",
                    "---",
                    "Check for Updates…",
                    "About:About TinyCloud One",
                ]
            );
        }
    }

    #[test]
    fn item_ids_and_initial_enablement() {
        for platform in PLATFORMS {
            for transcription in [false, true] {
                let spec = build_menu_spec(platform, transcription);
                let mut found = items(&spec)
                    .into_iter()
                    .map(|(id, label, enabled, _)| (id, label, enabled))
                    .collect::<Vec<_>>();
                found.sort();
                let mut expected = vec![
                    (MENU_CHECK_UPDATES, "Check for Updates…", true),
                    (MENU_SETTINGS, "Settings…", false),
                    (MENU_NEW_CHAT, "New Chat", false),
                    (MENU_VIEW_RELOAD, "Reload", true),
                    (MENU_VIEW_ACTUAL_SIZE, "Actual Size", true),
                    (MENU_VIEW_ZOOM_IN, "Zoom In", true),
                    (MENU_VIEW_ZOOM_OUT, "Zoom Out", true),
                    (MENU_HELP_APP, "TinyCloud One Help", true),
                    (MENU_HELP_WEBSITE, "TinyCloud Website", true),
                ];
                if transcription {
                    expected.push((MENU_NEW_RECORDING, "New Recording", false));
                }
                expected.sort();
                assert_eq!(found, expected, "{platform:?} transcription={transcription}");
            }
        }
    }

    #[test]
    fn ids_never_collide_with_the_tray_menu() {
        for platform in PLATFORMS {
            let spec = build_menu_spec(platform, true);
            let ids = items(&spec).into_iter().map(|(id, ..)| id).collect::<Vec<_>>();
            let mut unique = ids.clone();
            unique.sort();
            unique.dedup();
            assert_eq!(unique.len(), ids.len());
            assert!(!ids.contains(&"record"));
            assert!(!ids.contains(&"open"));
        }
    }

    #[test]
    fn every_accelerator_parses() {
        for platform in PLATFORMS {
            let spec = build_menu_spec(platform, true);
            let accelerators = items(&spec)
                .into_iter()
                .filter_map(|(id, _, _, accelerator)| accelerator.map(|a| (id, a)))
                .collect::<Vec<_>>();
            assert_eq!(accelerators.len(), 7);
            for (id, accelerator) in accelerators {
                assert!(
                    muda::accelerator::Accelerator::from_str(accelerator).is_ok(),
                    "{id}: {accelerator} does not parse"
                );
            }
        }
    }

    #[cfg(feature = "transcription")]
    #[test]
    fn new_recording_shows_the_record_shortcut() {
        assert_eq!(
            NEW_RECORDING_ACCELERATOR,
            crate::record_launch::RECORD_SHORTCUT
        );
    }

    #[test]
    fn new_recording_only_in_builds_that_record() {
        for platform in PLATFORMS {
            for transcription in [false, true] {
                let spec = build_menu_spec(platform, transcription);
                let has = items(&spec).iter().any(|(id, ..)| *id == MENU_NEW_RECORDING);
                assert_eq!(has, transcription);
            }
        }
    }

    #[test]
    fn no_toggle_sidebar_or_report_a_problem() {
        for platform in PLATFORMS {
            for transcription in [false, true] {
                let spec = build_menu_spec(platform, transcription);
                for (_, label, ..) in items(&spec) {
                    assert_ne!(label, "Toggle Sidebar");
                    assert_ne!(label, "Report a Problem");
                }
            }
        }
    }

    #[test]
    fn quit_is_the_predefined_item_on_every_platform() {
        for platform in PLATFORMS {
            let spec = build_menu_spec(platform, true);
            let quits = all_entries(&spec)
                .into_iter()
                .filter(|e| {
                    matches!(
                        e,
                        MenuEntry::Predefined {
                            kind: Predefined::Quit,
                            ..
                        }
                    )
                })
                .count();
            assert_eq!(quits, 1);
        }
    }

    #[test]
    fn zoom_steps_by_ten_within_80_and_200() {
        assert_eq!(next_zoom(100, ZoomStep::In), 110);
        assert_eq!(next_zoom(100, ZoomStep::Out), 90);
        assert_eq!(next_zoom(90, ZoomStep::Out), 80);
        assert_eq!(next_zoom(80, ZoomStep::Out), 80);
        assert_eq!(next_zoom(190, ZoomStep::In), 200);
        assert_eq!(next_zoom(200, ZoomStep::In), 200);
        assert_eq!(next_zoom(170, ZoomStep::ActualSize), 100);
        assert_eq!(next_zoom(10, ZoomStep::In), 90);
        assert_eq!(next_zoom(500, ZoomStep::Out), 190);

        let mut pct = ZOOM_DEFAULT_PCT;
        for _ in 0..20 {
            pct = next_zoom(pct, ZoomStep::In);
        }
        assert_eq!(pct, ZOOM_MAX_PCT);
        for _ in 0..20 {
            pct = next_zoom(pct, ZoomStep::Out);
        }
        assert_eq!(pct, ZOOM_MIN_PCT);
    }

    #[test]
    fn zoom_controls_disable_at_the_limits() {
        assert_eq!(zoom_controls(ZOOM_MIN_PCT), (true, false));
        assert_eq!(zoom_controls(ZOOM_DEFAULT_PCT), (true, true));
        assert_eq!(zoom_controls(ZOOM_MAX_PCT), (false, true));
    }

    #[test]
    fn state_starts_disabled_at_actual_size() {
        let state = AppMenuState::default();
        assert_eq!(state.availability(), MenuAvailability::default());
        assert!(!state.availability().settings);
        assert_eq!(state.step_zoom(ZoomStep::In), 110);
        assert_eq!(state.step_zoom(ZoomStep::ActualSize), 100);
    }

    #[test]
    fn a_pending_action_is_claimed_once_and_only_while_fresh() {
        let state = AppMenuState::default();
        let at = Instant::now();
        assert_eq!(state.take_action(at), None);

        let first = state.record_action(MenuAction::CheckUpdates, at);
        assert_eq!(first.action, "check-updates");
        assert_eq!(state.take_action(at + PENDING_ACTION_TTL), Some(first.clone()));
        assert_eq!(state.take_action(at), None);

        let second = state.record_action(MenuAction::Settings, at);
        assert!(second.id > first.id);
        assert_eq!(
            state.take_action(at + PENDING_ACTION_TTL + Duration::from_millis(1)),
            None
        );
        assert_eq!(state.take_action(at), None);

        // A newer click replaces an unclaimed one; ids keep rising.
        state.record_action(MenuAction::NewChat, at);
        let help = state.record_action(MenuAction::Help, at);
        assert_eq!(state.take_action(at).map(|p| (p.id, p.action)), Some((help.id, "help")));
    }

    #[test]
    fn action_strings_match_the_web_app() {
        let web = include_str!("../../../frontend/src/lib/desktopMenu.ts");
        assert!(web.contains(&format!("\"{MENU_ACTION_EVENT}\"")));
        assert!(web.contains("\"desktop_menu_sync_state\""));
        assert!(web.contains("\"desktop_menu_take_pending_action\""));
        for action in [
            MenuAction::CheckUpdates,
            MenuAction::Settings,
            MenuAction::NewChat,
            MenuAction::Help,
        ] {
            assert!(web.contains(&format!("\"{}\"", action.as_str())));
        }
    }

    #[test]
    fn the_command_capabilities_are_granted_to_the_main_webview_only() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let perms = cap["permissions"].as_array().unwrap();
        for perm in [
            "allow-desktop-menu-sync-state",
            "allow-desktop-menu-take-pending-action",
            "core:event:deny-emit",
            "core:event:deny-emit-to",
        ] {
            assert!(perms.iter().any(|p| p.as_str() == Some(perm)), "{perm}");
        }
        assert!(!perms
            .iter()
            .filter_map(|p| p.as_str())
            .any(|p| p.starts_with("core:menu") || p.starts_with("core:tray")));
        assert_eq!(cap["webviews"], serde_json::json!(["main"]));
    }

    // On macOS, `muda::Menu` requires AppKit's main thread, whereas `cargo test` executes
    // tests on worker threads and `MockRuntime::run_on_main_thread` runs closures inline on the
    // calling thread. Native macOS menu creation and installation run on the main thread during
    // app startup and `EXO_IPC_SELFTEST=1`.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn the_native_menu_builds_and_nested_items_are_found() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let handle = app.handle();
        for platform in PLATFORMS {
            for transcription in [false, true] {
                let menu = build_menu(handle, &build_menu_spec(platform, transcription)).unwrap();
                // Top level holds submenus only, so `Menu::get` alone cannot reach an item.
                assert!(menu.get(MENU_SETTINGS).is_none());
                let settings = find_menu_item(menu.items().unwrap(), MENU_SETTINGS).unwrap();
                assert!(!settings.is_enabled().unwrap());
                settings.set_enabled(true).unwrap();
                assert!(find_menu_item(menu.items().unwrap(), MENU_SETTINGS)
                    .unwrap()
                    .is_enabled()
                    .unwrap());
                assert_eq!(
                    find_menu_item(menu.items().unwrap(), MENU_NEW_RECORDING).is_some(),
                    transcription
                );
                assert!(find_menu_item(menu.items().unwrap(), "record").is_none());
            }
        }
    }

    #[test]
    fn handle_menu_event_gates_actions_and_reload_resets_availability() {
        let app = tauri::test::mock_builder()
            .manage(AppMenuState::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let handle = app.handle();
        let state = handle.state::<AppMenuState>();

        handle_menu_event(handle, MENU_SETTINGS);
        handle_menu_event(handle, MENU_NEW_CHAT);
        assert_eq!(state.take_action(Instant::now()), None);

        handle_menu_event(handle, MENU_CHECK_UPDATES);
        assert_eq!(
            state.take_action(Instant::now()).map(|p| p.action),
            Some("check-updates")
        );

        state.set_availability(MenuAvailability {
            settings: true,
            new_chat: true,
            new_recording: true,
            help_in_app: true,
        });
        handle_menu_event(handle, MENU_SETTINGS);
        assert_eq!(
            state.take_action(Instant::now()).map(|p| p.action),
            Some("settings")
        );
        handle_menu_event(handle, MENU_NEW_CHAT);
        assert_eq!(
            state.take_action(Instant::now()).map(|p| p.action),
            Some("new-chat")
        );
        handle_menu_event(handle, MENU_HELP_APP);
        assert_eq!(
            state.take_action(Instant::now()).map(|p| p.action),
            Some("help")
        );

        handle_menu_event(handle, MENU_VIEW_ZOOM_IN);
        assert_eq!(state.zoom_pct(), 110);
        handle_menu_event(handle, MENU_VIEW_ZOOM_OUT);
        assert_eq!(state.zoom_pct(), 100);
        handle_menu_event(handle, MENU_VIEW_ZOOM_OUT);
        assert_eq!(state.zoom_pct(), 90);
        handle_menu_event(handle, MENU_VIEW_ACTUAL_SIZE);
        assert_eq!(state.zoom_pct(), 100);

        handle_menu_event(handle, MENU_VIEW_RELOAD);
        assert_eq!(state.availability(), MenuAvailability::default());
        handle_menu_event(handle, MENU_SETTINGS);
        assert_eq!(state.take_action(Instant::now()), None);
    }
}
