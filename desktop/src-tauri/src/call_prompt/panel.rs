//! The tile's window: a small `NSPanel` (tauri-nspanel), built hidden the first time it shows,
//! docked at the right edge of the screen that holds the mouse and vertically centred.
//!
//! It never takes the keyboard: its class cannot become the key or the main window, its style is
//! non-activating, and it accepts the first click without activating the app. So typing in the
//! call goes on while it shows. It floats above full-screen apps on every Space, does not hide
//! when the app is in the background, and asks not to be captured by screen sharing.
//!
//! Two traps of tauri-nspanel 2.1 (`acb3ec1`):
//! - `no_activate(true)` changes the app's activation policy while it builds the window. Not
//!   used: the window is built hidden and never focused instead.
//! - Its `Panel` methods do not go to the main thread by themselves, whatever the docs say. Every
//!   call here runs through `run_on_main_thread`, nothing waits for it, and a panic in it is
//!   caught and logged.
//!
//! The page (`call-prompt.html`) is transparent and fills the window, so the window is the tile:
//! 200 x 150 for the offer, and the 120 x 38 compact bar while the tile shows a recording
//! ([`compact`]), docked at the right edge initially and retaining any position the user drags it
//! to.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use call_prompt::tile::{self, Area};
use tauri::Monitor;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, Position, Size, WebviewUrl,
    Wry,
};
use tauri_nspanel::{
    CollectionBehavior, ManagerExt, PanelBuilder, PanelHandle, PanelLevel, StyleMask,
    WebviewPanelManager,
};

mod class {
    tauri_nspanel::tauri_panel! {
        panel!(CallPromptPanel {
            config: {
                can_become_key_window: false,
                can_become_main_window: false,
                is_floating_panel: true
            }
        })
    }
}

use class::CallPromptPanel;

/// The window is the bar now (or has been asked to become it).
static COMPACT: AtomicBool = AtomicBool::new(false);
/// The panel is currently on screen.
static VISIBLE: AtomicBool = AtomicBool::new(false);
/// The user dragged the panel to a custom position during this session.
static USER_MOVED: AtomicBool = AtomicBool::new(false);
/// Suppresses recording our own resize/dock moves as user drags.
static PROGRAMMATIC_MOVE: AtomicBool = AtomicBool::new(false);

struct PanelPlacement {
    origin: Option<(f64, f64)>,
    size: (f64, f64),
    last_programmatic: Option<((f64, f64), Instant)>,
}

static PLACEMENT: Mutex<PanelPlacement> = Mutex::new(PanelPlacement {
    origin: None,
    size: (tile::WIDTH, tile::HEIGHT),
    last_programmatic: None,
});

const PROGRAMMATIC_SETTLE: Duration = Duration::from_millis(300);

/// True only while the compact recording bar is shown on screen.
pub fn is_bar_visible() -> bool {
    COMPACT.load(Ordering::SeqCst) && VISIBLE.load(Ordering::SeqCst)
}

/// Records a manual drag position when `WindowEvent::Moved` arrives outside our own docking calls.
pub fn record_window_moved(app: &AppHandle, physical_x: i32, physical_y: i32) {
    if PROGRAMMATIC_MOVE.load(Ordering::SeqCst) || !VISIBLE.load(Ordering::SeqCst) {
        return;
    }
    let Some(window) = app.get_webview_window(tile::WINDOW_LABEL) else {
        return;
    };
    let scale = window
        .scale_factor()
        .ok()
        .or_else(|| window.current_monitor().ok().flatten().map(|m| m.scale_factor()))
        .unwrap_or(1.0);
    let logical: LogicalPosition<f64> =
        PhysicalPosition::new(physical_x, physical_y).to_logical(scale);
    let mut placement = PLACEMENT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(((px, py), at)) = placement.last_programmatic {
        if at.elapsed() <= PROGRAMMATIC_SETTLE
            && (logical.x - px).abs() <= 2.0
            && (logical.y - py).abs() <= 2.0
        {
            return;
        }
    }
    placement.origin = Some((logical.x, logical.y));
    USER_MOVED.store(true, Ordering::SeqCst);
}

/// Shows the tile, without focus, docked on the screen that holds the mouse (or at the position
/// the user dragged it to), at its current shape: the offer (200 x 150), or the bar after
/// [`compact`]. Builds it the first time.
pub fn show(app: &AppHandle) {
    let bar = COMPACT.load(Ordering::SeqCst);
    on_main(app, "show", move |app| {
        let Some(panel) = panel(app) else {
            return;
        };
        if bar {
            resize_and_dock(app, tile::BAR_WIDTH, tile::BAR_HEIGHT, false);
        } else {
            resize_and_dock(app, tile::WIDTH, tile::HEIGHT, false);
        }
        VISIBLE.store(true, Ordering::SeqCst);
        panel.show();
    });
}

/// Gives the tile back its offer size, anchored where the user placed it or docked at the right
/// edge on the same screen, when it is the bar. Later calls do nothing.
pub fn expand(app: &AppHandle) {
    if !COMPACT.swap(false, Ordering::SeqCst) {
        return;
    }
    on_main(app, "expand", |app| {
        resize_and_dock(app, tile::WIDTH, tile::HEIGHT, true);
    });
}

/// Makes the tile the compact bar of a recording, anchored where the user placed it or docked on
/// the same screen. Later calls do nothing until [`expand`].
pub fn compact(app: &AppHandle) {
    if COMPACT.swap(true, Ordering::SeqCst) {
        return;
    }
    on_main(app, "compact", |app| {
        resize_and_dock(app, tile::BAR_WIDTH, tile::BAR_HEIGHT, true);
    });
}

/// Builds the tile's window, hidden, when it is not built yet, so that its page loads before the
/// tile is shown. `created` runs on the main thread right after a new window is made.
pub fn prepare(app: &AppHandle, created: impl FnOnce(&AppHandle) + Send + 'static) {
    on_main(app, "prepare", |app| {
        if existing(app).is_none() && panel(app).is_some() {
            created(app);
        }
    });
}

/// Hides the tile. It stays built, hidden, for the next call.
pub fn hide(app: &AppHandle) {
    on_main(app, "hide", |app| {
        VISIBLE.store(false, Ordering::SeqCst);
        if let Some(panel) = existing(app) {
            panel.hide();
        }
    });
}

/// Runs `work` on the main thread, later. Never waits; a panic in `work` is caught and logged.
fn on_main(
    app: &AppHandle,
    operation: &'static str,
    work: impl FnOnce(&AppHandle) + Send + 'static,
) {
    let handle = app.clone();
    let dispatched = app.run_on_main_thread(move || {
        if catch_unwind(AssertUnwindSafe(|| work(&handle))).is_err() {
            tracing::error!(target: "exo_dev::call_prompt", operation, phase = "panicked");
        }
    });
    if let Err(error) = dispatched {
        tracing::warn!(target: "exo_dev::call_prompt", operation, error = %error);
    }
}

/// The tile's panel, if it was built. `None` without the nspanel plugin.
fn existing(app: &AppHandle) -> Option<PanelHandle<Wry>> {
    app.try_state::<WebviewPanelManager<Wry>>()?;
    app.get_webview_panel(tile::WINDOW_LABEL).ok()
}

/// The tile's panel, built hidden on first use.
fn panel(app: &AppHandle) -> Option<PanelHandle<Wry>> {
    if let Some(panel) = existing(app) {
        return Some(panel);
    }
    // No plugin, or a window with the tile's label that is not the panel: leave it alone.
    if app.try_state::<WebviewPanelManager<Wry>>().is_none()
        || app.get_webview_window(tile::WINDOW_LABEL).is_some()
    {
        return None;
    }
    match build(app) {
        Ok(panel) => Some(panel),
        Err(error) => {
            tracing::warn!(target: "exo_dev::call_prompt", operation = "build_tile",
                error = %error);
            None
        }
    }
}

fn build(app: &AppHandle) -> tauri::Result<PanelHandle<Wry>> {
    PanelBuilder::<_, CallPromptPanel>::new(app, tile::WINDOW_LABEL)
        .url(WebviewUrl::App(tile::PAGE.into()))
        .title("Record this call")
        .size(Size::Logical(LogicalSize::new(tile::WIDTH, tile::HEIGHT)))
        .resizable(false)
        .level(PanelLevel::Floating)
        .has_shadow(false)
        .hides_on_deactivate(false)
        .movable_by_window_background(true)
        .collection_behavior(
            CollectionBehavior::new()
                .full_screen_auxiliary()
                .can_join_all_spaces(),
        )
        .transparent(true)
        .with_window(|window| {
            window
                .visible(false)
                .focused(false)
                .decorations(false)
                .transparent(true)
                .accept_first_mouse(true)
                .content_protected(true)
        })
        .style_mask(StyleMask::empty().nonactivating_panel())
        .build()
}

struct ProgrammaticMoveGuard;

impl Drop for ProgrammaticMoveGuard {
    fn drop(&mut self) {
        PROGRAMMATIC_MOVE.store(false, Ordering::SeqCst);
    }
}

/// Gives the tile this size and positions it: if the user dragged it, anchors its right edge and
/// vertical center inside the current monitor; otherwise docks at the right edge of a screen's
/// usable area, vertically centred. Both window calls go to AppKit in this order.
fn resize_and_dock(app: &AppHandle, width: f64, height: f64, same_screen: bool) {
    let Some(window) = app.get_webview_window(tile::WINDOW_LABEL) else {
        return;
    };
    PROGRAMMATIC_MOVE.store(true, Ordering::SeqCst);
    let _guard = ProgrammaticMoveGuard;
    if let Err(error) = window.set_size(Size::Logical(LogicalSize::new(width, height))) {
        tracing::warn!(target: "exo_dev::call_prompt", operation = "resize", error = %error);
    }
    let custom_origin = if USER_MOVED.load(Ordering::SeqCst) {
        let placement = PLACEMENT.lock().unwrap_or_else(|e| e.into_inner());
        placement.origin.map(|origin| (origin, placement.size))
    } else {
        None
    };
    let window_screen = || window.current_monitor().ok().flatten();
    let mouse_screen = || {
        app.cursor_position()
            .ok()
            .and_then(|cursor| app.monitor_from_point(cursor.x, cursor.y).ok().flatten())
    };
    let monitor: Option<Monitor> = if same_screen || custom_origin.is_some() {
        window_screen().or_else(mouse_screen)
    } else {
        mouse_screen()
    }
    .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let scale = monitor.scale_factor();
    let position = monitor.work_area().position.to_logical::<f64>(scale);
    let size = monitor.work_area().size.to_logical::<f64>(scale);
    let area = Area {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    };
    let (x, y) = match custom_origin {
        Some((origin, old_size)) => {
            tile::reposition_on_resize(area, origin, old_size, (width, height))
        }
        None => tile::dock_sized(area, width, height),
    };
    let mut placement = PLACEMENT.lock().unwrap_or_else(|e| e.into_inner());
    placement.last_programmatic = Some(((x, y), Instant::now()));
    placement.origin = Some((x, y));
    placement.size = (width, height);
    drop(placement);
    if let Err(error) = window.set_position(Position::Logical(LogicalPosition::new(x, y))) {
        tracing::warn!(target: "exo_dev::call_prompt", operation = "dock", error = %error);
    }
}
