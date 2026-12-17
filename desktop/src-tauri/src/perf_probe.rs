//! Opt-in boot-timing probe (`EXO_PERF_PROBE=1`), for local and CI measurement only. Compiled only
//! with the `perf-probe` Cargo feature, so a release build never contains it (CI asserts `EXO_PERF_PROBE`
//! is absent from shipped binaries).
//!
//! Polls the main webview every 10 ms from Rust and prints one `[EXO_PERF_PROBE] {json}` line with
//! wall-clock milestones and sanitized `exo:*` User Timing marks, then exits. Every timestamp is
//! Unix-epoch milliseconds from the same system clock so the harness can subtract spawn time.
//! `EXO_PERF_PROBE_WAIT_MARK` waits for a specific `exo:*` mark name, `EXO_PERF_PROBE_WAIT_TEXT`
//! matches in-memory without emitting raw page text, and `EXO_PERF_PROBE_SECONDS` bounds the wait
//! (default 30).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::Manager;

pub fn wall_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

const POLL: &str = r#"(() => {
  const nav = performance.getEntriesByType("navigation")[0] || null;
  const paint = {};
  for (const e of performance.getEntriesByType("paint")) paint[e.name] = e.startTime;
  const root = document.getElementById("root");
  const text = ((root && root.innerText) || "").trim();
  const marks = {};
  for (const entry of performance.getEntriesByType("mark")) {
    if (typeof entry.name !== "string" || !entry.name.startsWith("exo:") || Object.prototype.hasOwnProperty.call(marks, entry.name)) {
      continue;
    }
    const item = { startTime: Math.round(entry.startTime * 100) / 100 };
    if (entry.detail && typeof entry.detail === "object") {
      const safeDetail = {};
      if (typeof entry.detail.state === "string") safeDetail.state = entry.detail.state;
      if (typeof entry.detail.from === "string") safeDetail.from = entry.detail.from;
      if (Object.keys(safeDetail).length > 0) item.detail = safeDetail;
    }
    marks[entry.name] = item;
  }
  const resources = performance.getEntriesByType("resource");
  const isNonApp = (entry) => {
    try {
      const u = new URL(entry.name, location.href);
      if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return false;
      if (u.protocol === "tauri:" || u.hostname === "tauri.localhost") return false;
      return location.origin !== "null" ? u.origin !== location.origin : true;
    } catch {
      return false;
    }
  };
  let nonAppResources = 0;
  for (const entry of resources) {
    if (isNonApp(entry)) nonAppResources += 1;
  }
  const feedMark = marks["exo:feed-first-paint"];
  const feedStart = feedMark && typeof feedMark.startTime === "number" ? feedMark.startTime : null;
  let nonAppResourcesBeforeFeed = nonAppResources;
  if (feedStart !== null) {
    nonAppResourcesBeforeFeed = 0;
    for (const entry of resources) {
      if (typeof entry.startTime === "number" && entry.startTime <= feedStart && isNonApp(entry)) {
        nonAppResourcesBeforeFeed += 1;
      }
    }
  }
  return {
    wall: Date.now(),
    timeOrigin: performance.timeOrigin,
    readyState: document.readyState,
    dcl: nav ? nav.domContentLoadedEventEnd : null,
    load: nav ? nav.loadEventEnd : null,
    fp: paint["first-paint"] ?? null,
    fcp: paint["first-contentful-paint"] ?? null,
    rootChildren: root ? root.childElementCount : -1,
    textLen: text.length,
    text: text.slice(0, 160),
    resources: resources.length,
    nonAppResources,
    nonAppResourcesBeforeFeed,
    marks,
    lsKeys: (() => { try { return localStorage.length; } catch (e) { return -1; } })(),
  };
})()"#;

fn sanitize_snapshot(mut value: serde_json::Value) -> serde_json::Value {
    if let Some(obj) = value.as_object_mut() {
        obj.remove("text");
        if let Some(marks) = obj.get_mut("marks").and_then(|v| v.as_object_mut()) {
            for (_name, mark_val) in marks.iter_mut() {
                let Some(mark_obj) = mark_val.as_object_mut() else {
                    continue;
                };
                if let Some(detail) = mark_obj.get_mut("detail").and_then(|v| v.as_object_mut()) {
                    detail.retain(|k, v| (k == "state" || k == "from") && v.is_string());
                    if detail.is_empty() {
                        mark_obj.remove("detail");
                    }
                }
            }
        }
    }
    value
}

fn target_matched(
    raw: &serde_json::Value,
    wait_mark: Option<&str>,
    wait_text: Option<&str>,
) -> bool {
    if wait_mark.is_none() && wait_text.is_none() {
        return false;
    }
    let mark_ok = wait_mark
        .map(|mark| raw.get("marks").and_then(|m| m.get(mark)).is_some())
        .unwrap_or(true);
    let text_ok = wait_text
        .map(|wanted| raw.get("text").and_then(|v| v.as_str()).unwrap_or("").contains(wanted))
        .unwrap_or(true);
    mark_ok && text_ok
}

pub fn maybe_run<R: tauri::Runtime>(app: &tauri::AppHandle<R>, run_wall: f64) {
    if std::env::var("EXO_PERF_PROBE").as_deref() != Ok("1") {
        return;
    }
    let built_wall = wall_ms();
    let wait_text = std::env::var("EXO_PERF_PROBE_WAIT_TEXT")
        .ok()
        .filter(|s| !s.is_empty());
    let wait_mark = std::env::var("EXO_PERF_PROBE_WAIT_MARK")
        .ok()
        .filter(|s| !s.is_empty());
    let seconds: u64 = std::env::var("EXO_PERF_PROBE_SECONDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(30);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        let window = loop {
            if let Some(window) = app.get_webview_window("main") {
                break window;
            }
            if Instant::now() >= deadline {
                println!("[EXO_PERF_PROBE] {{\"error\":\"no main window\"}}");
                std::process::exit(2);
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        let window_wall = wall_ms();
        let mut first_answer: Option<serde_json::Value> = None;
        let mut first_content: Option<serde_json::Value> = None;
        let mut target: Option<serde_json::Value> = None;
        let mut last = serde_json::Value::Null;
        while Instant::now() < deadline {
            let slot = Arc::new(Mutex::new(None::<String>));
            let out = slot.clone();
            let _ = window.eval_with_callback(POLL, move |raw| {
                *out.lock().unwrap_or_else(|e| e.into_inner()) = Some(raw);
            });
            tokio::time::sleep(Duration::from_millis(10)).await;
            let raw = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            let Some(value) = raw.and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            else {
                continue;
            };
            if !value.is_object() {
                continue;
            }
            let matched = target_matched(&value, wait_mark.as_deref(), wait_text.as_deref());
            let clean = sanitize_snapshot(value);
            if first_answer.is_none() {
                first_answer = Some(clean.clone());
            }
            let text_len = clean["textLen"].as_u64().unwrap_or(0);
            if first_content.is_none() && text_len > 0 {
                first_content = Some(clean.clone());
            }
            if target.is_none() && matched {
                target = Some(clean.clone());
            }
            last = clean;
            let loaded = last["load"].as_f64().unwrap_or(0.0) > 0.0;
            let done = if wait_mark.is_some() || wait_text.is_some() {
                target.is_some()
            } else {
                first_content.is_some()
            };
            // Wait until the document load event fires so paint entries and exo:* marks settle.
            if done && loaded {
                break;
            }
        }
        let report = serde_json::json!({
            "run_wall": run_wall,
            "built_wall": built_wall,
            "window_wall": window_wall,
            "first_answer": first_answer,
            "first_content": first_content,
            "target": target,
            "wait_text": wait_text,
            "wait_mark": wait_mark,
            "last": last,
        });
        println!("[EXO_PERF_PROBE] {report}");
        if std::env::var("EXO_PERF_PROBE_STAY").as_deref() != Ok("1") {
            std::process::exit(0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wall_ms_returns_positive_epoch_ms() {
        assert!(wall_ms() > 1_000_000_000_000.0);
    }

    #[test]
    fn sanitize_snapshot_strips_raw_text_and_unknown_mark_detail() {
        let raw = serde_json::json!({
            "wall": 1234.0,
            "textLen": 18,
            "text": "sensitive user msg",
            "marks": {
                "exo:session-settled": {
                    "startTime": 42.5,
                    "detail": {
                        "state": "signed_out",
                        "email": "private@example.com"
                    }
                },
                "exo:boot": {
                    "startTime": 10.0,
                    "detail": { "secret": "nope" }
                }
            }
        });
        let clean = sanitize_snapshot(raw);
        assert!(clean.get("text").is_none());
        assert_eq!(clean["textLen"], 18);
        assert_eq!(
            clean["marks"]["exo:session-settled"]["detail"],
            serde_json::json!({ "state": "signed_out" })
        );
        assert!(clean["marks"]["exo:boot"].get("detail").is_none());
    }

    #[test]
    fn target_matched_respects_wait_mark_and_wait_text() {
        let raw = serde_json::json!({
            "text": "Sign in to continue",
            "marks": {
                "exo:shell-paint": { "startTime": 50.0 }
            }
        });
        assert!(!target_matched(&raw, None, None));
        assert!(target_matched(&raw, Some("exo:shell-paint"), None));
        assert!(!target_matched(&raw, Some("exo:feed-first-paint"), None));
        assert!(target_matched(&raw, None, Some("Sign in")));
        assert!(target_matched(&raw, Some("exo:shell-paint"), Some("Sign in")));
        assert!(!target_matched(&raw, Some("exo:feed-first-paint"), Some("Sign in")));
    }
}
