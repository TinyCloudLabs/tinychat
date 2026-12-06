//! The contract with the tile's page and the main window's setting, and where the tile docks.
//!
//! Fixed with the frontend (`frontend/call-prompt.html`, `frontend/src/callPrompt/`):
//! - window label [`WINDOW_LABEL`], page [`PAGE`];
//! - one shape for the `call_prompt_state` command and the [`EVENT`] event: [`TileState`],
//!   `{ "phase": "hidden" | "offered" | "starting" | "recording" | "ending", "elapsedMs"?,
//!   "paused"?, "remainingMs"? }`, `elapsedMs` and `paused` only in `recording`, which is sent at
//!   least once a second while it lasts, and `remainingMs` (the countdown of "Call ended?") only
//!   in `ending`, also sent at least once a second;
//! - `call_prompt_start`, `call_prompt_dismiss`, `call_prompt_stop` and
//!   `call_prompt_keep_recording` from the tile: no arguments, no answer;
//! - `call_prompt_get` from the main window: [`Setting`], `{ "enabled", "supported",
//!   "stopOnEnd" }`; `call_prompt_set` takes `{ "enabled"?: boolean, "stopOnEnd"?: boolean }`.

use crate::session::{Phase, RecordingState};
use serde::Serialize;
use std::time::Duration;

/// The tile window's label.
pub const WINDOW_LABEL: &str = "call-prompt";
/// The tile's page, a second entry of the frontend build.
pub const PAGE: &str = "call-prompt.html";
/// Native to tile: the tile's new [`TileState`].
pub const EVENT: &str = "exo://call-prompt";
/// The tile's size, in logical pixels.
pub const WIDTH: f64 = 200.0;
pub const HEIGHT: f64 = 150.0;
/// The tile as a bar while it shows a recording, in logical pixels.
pub const BAR_WIDTH: f64 = 180.0;
pub const BAR_HEIGHT: f64 = 52.0;
/// The tile as "Call ended?", in logical pixels.
pub const ENDING_WIDTH: f64 = 220.0;
pub const ENDING_HEIGHT: f64 = 136.0;
/// The gap between the tile and the right edge of the screen's usable area.
pub const EDGE_MARGIN: f64 = 16.0;
/// How long an offer that is due waits for the tile's page to ask for its state. The window is
/// never shown before that, so a page that failed to load cannot leave an empty window over the
/// call; after this wait the offer counts as "Not now" for the call.
pub const PAGE_WAIT: Duration = Duration::from_secs(2);

/// What the tile shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TileState {
    pub phase: Phase,
    /// In `recording` only: the recorder's own time, which stands still while paused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
    /// In `recording` only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    /// In `ending` only: what is left of the countdown before the recording stops, in ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_ms: Option<u64>,
}

impl TileState {
    /// A phase without a recording's time (`hidden`, `offered`, `starting`).
    pub fn of(phase: Phase) -> Self {
        TileState {
            phase,
            elapsed_ms: None,
            paused: None,
            remaining_ms: None,
        }
    }

    /// The `recording` phase with its time.
    pub fn recording(state: RecordingState) -> Self {
        TileState {
            phase: Phase::Recording,
            elapsed_ms: Some(state.elapsed_ms),
            paused: Some(state.paused),
            remaining_ms: None,
        }
    }

    /// The `ending` phase ("Call ended?") with what is left of its countdown.
    pub fn ending(remaining_ms: u64) -> Self {
        TileState {
            phase: Phase::Ending,
            elapsed_ms: None,
            paused: None,
            remaining_ms: Some(remaining_ms),
        }
    }
}

/// The setting, as the main window reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Setting {
    pub enabled: bool,
    /// The offer exists on this platform (macOS).
    pub supported: bool,
    /// "Stop when a call ends".
    #[serde(rename = "stopOnEnd")]
    pub stop_on_end: bool,
}

/// A screen's usable area (without the menu bar and the Dock), in logical pixels, in the
/// windowing system's coordinates: x to the right, y down.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The tile's top-left corner: at the right edge of `area`, [`EDGE_MARGIN`] from it, and
/// vertically centred. On a screen smaller than the tile it stays inside the area's top-left
/// corner.
pub fn dock(area: Area) -> (f64, f64) {
    dock_sized(area, WIDTH, HEIGHT)
}

/// As [`dock`], for a tile of this size (the bar while recording).
pub fn dock_sized(area: Area, width: f64, height: f64) -> (f64, f64) {
    let x = area.x + (area.width - width - EDGE_MARGIN).max(0.0);
    let y = area.y + ((area.height - height) / 2.0).max(0.0);
    (x, y)
}
