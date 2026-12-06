//! Camera and microphone capture is denied for the in-app child WebView.
//!
//! The child WebView renders remote pages. wry 0.55.1 answers every WKWebView media-capture request
//! with `WKPermissionDecisionGrant` (`wry/src/wkwebview/class/wry_web_view_ui_delegate.rs:126-137`),
//! and the app holds the microphone entitlement, so without this guard a remote page would get the
//! microphone without a prompt.
//!
//! macOS: the delegate method `webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:`
//! is wrapped once, process-wide. A request from the registered child WebView is answered with
//! `WKPermissionDecisionDeny` for every capture type; a request from any other WebView goes to wry's
//! original implementation. The wrapper is installed from `with_webview` on a child that has loaded
//! nothing but `about:blank`, and `in_app_webview` navigates only after the install is confirmed, so the
//! page never runs before the guard is in place. When the install fails the child is closed unnavigated.
//!
//! Linux: wry's WebKitGTK backend registers no `permission-request` handler and no media-stream setting,
//! and WebKitGTK denies a permission request nobody handles, so capture is unavailable.
//!
//! Other platforms: no guard is installed, so the child WebView is not created there. WebView2 exposes
//! `add_PermissionRequested`, but it is not wired up and the app is not built for Windows.

use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::PlatformWebview;
use tauri::{Runtime, Webview};

/// `WKPermissionDecisionDeny` (`WKPermissionDecisionPrompt` is 0 and `Grant` is 1).
pub const MEDIA_CAPTURE_DENY: isize = 2;

/// The decision for a media-capture request from the child WebView.
///
/// `capture_type` is a `WKMediaCaptureType`: `Camera` = 0, `Microphone` = 1, `CameraAndMicrophone` = 2.
/// Every type is denied, including values a later SDK may add.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn child_media_capture_decision(_capture_type: isize) -> isize {
    MEDIA_CAPTURE_DENY
}

/// WKWebView pointers that get the child decision. At most one child exists at a time.
static CHILD_WEBVIEWS: Mutex<Vec<usize>> = Mutex::new(Vec::new());

/// Number of requests the guard has denied since launch (read by the CI self-test).
#[cfg(any(test, debug_assertions, feature = "ipc-selftest"))]
#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
static DENIED_REQUESTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(any(test, debug_assertions, feature = "ipc-selftest"))]
#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
pub fn denied_requests() -> usize {
    DENIED_REQUESTS.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn register_child(webview: usize) {
    *CHILD_WEBVIEWS.lock().unwrap_or_else(|e| e.into_inner()) = vec![webview];
}

/// Forgets the child once it is closed, so a reused address never inherits the decision.
pub fn forget_child() {
    CHILD_WEBVIEWS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// `Some(decision)` for the child WebView, `None` for every other WebView.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn decision_for(webview: usize, capture_type: isize) -> Option<isize> {
    let is_child = CHILD_WEBVIEWS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&webview);
    is_child.then(|| child_media_capture_decision(capture_type))
}

/// Installs the guard on a freshly added child WebView. Resolves once the platform handler is in
/// place. An error means the child must not be navigated.
pub async fn install<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    let (done, installed) = std::sync::mpsc::channel();
    webview
        .with_webview(move |platform| {
            let _ = done.send(install_on_platform(platform));
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        installed
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "The media permission guard did not install.".to_owned())?
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Retain accounting for the three pointers `with_webview` hands over on macOS.
///
/// tauri-runtime-wry 2.11.4 (`lib.rs`, `WebviewMessage::WithWebview`, macOS arm) builds its `Webview` with
/// `Retained::into_raw` on `WebViewExtMacOS::webview()`, `manager()` and `ns_window()`. In wry 0.55.1 (`lib.rs`,
/// `impl WebViewExtMacOS for WebView`) the first two are `Retained::clone` of the fields (+1 each) and
/// `ns_window()` is `webview.window().unwrap()` (a retained `NSWindow`, +1). `into_raw` forgets the `Retained`, so
/// each pointer owns one reference that nothing releases: tauri's `Webview` and tauri's `PlatformWebview` have no
/// `Drop`. Left alone, those references keep the WKWebView, its page and its window alive after wry's `Drop` for
/// `InnerWebView` (wkwebview/mod.rs) has removed the view from its superview.
///
/// This function takes ownership of exactly those three references and releases each once, when it returns:
/// `inner()` (WKWebView), `controller()` (WKUserContentController) and `ns_window()` (NSWindow). The guard keeps
/// no reference of its own: it stores only the WKWebView's address (`register_child`) and compares it, never
/// messages it, so the address stays valid for the child's lifetime and `forget_child` runs after the close.
#[cfg(target_os = "macos")]
fn install_on_platform(platform: PlatformWebview) -> Result<(), String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;

    // SAFETY: each pointer carries the +1 reference described above and is converted exactly once here;
    // `from_raw` returns None for null and then there is nothing to release.
    let (webview, _controller, _ns_window) = unsafe {
        (
            Retained::from_raw(platform.inner().cast::<AnyObject>()),
            Retained::from_raw(platform.controller().cast::<AnyObject>()),
            Retained::from_raw(platform.ns_window().cast::<AnyObject>()),
        )
    };
    match webview.as_ref() {
        Some(webview) => macos::install(Retained::as_ptr(webview).cast_mut().cast()),
        None => Err("The child WebView has no native handle.".to_owned()),
    }
}

#[cfg(target_os = "linux")]
fn install_on_platform(_platform: PlatformWebview) -> Result<(), String> {
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn install_on_platform(_platform: PlatformWebview) -> Result<(), String> {
    Err("Media permissions cannot be denied for the in-app WebView on this platform.".to_owned())
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{decision_for, register_child, MEDIA_CAPTURE_DENY};
    use block2::Block;
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use std::ffi::c_void;
    use std::sync::OnceLock;

    type MediaCaptureImp = unsafe extern "C-unwind" fn(
        *mut AnyObject,
        Sel,
        *mut AnyObject,
        *mut AnyObject,
        *mut AnyObject,
        isize,
        &Block<dyn Fn(isize)>,
    );

    /// wry's implementation, called for every WebView that is not the child.
    static ORIGINAL: OnceLock<MediaCaptureImp> = OnceLock::new();

    unsafe extern "C-unwind" fn guarded_media_capture(
        this: *mut AnyObject,
        cmd: Sel,
        webview: *mut AnyObject,
        origin: *mut AnyObject,
        frame: *mut AnyObject,
        capture_type: isize,
        decision_handler: &Block<dyn Fn(isize)>,
    ) {
        if let Some(decision) = decision_for(webview as usize, capture_type) {
            #[cfg(any(test, debug_assertions, feature = "ipc-selftest"))]
            super::DENIED_REQUESTS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            decision_handler.call((decision,));
            return;
        }
        match ORIGINAL.get() {
            Some(original) => original(
                this,
                cmd,
                webview,
                origin,
                frame,
                capture_type,
                decision_handler,
            ),
            // Cannot happen: the wrapper is installed after ORIGINAL is set. Deny rather than grant.
            None => decision_handler.call((MEDIA_CAPTURE_DENY,)),
        }
    }

    /// Runs on the main thread (from `with_webview`).
    pub fn install(webview: *mut c_void) -> Result<(), String> {
        let webview = webview.cast::<AnyObject>();
        if webview.is_null() {
            return Err("The child WebView has no native handle.".to_owned());
        }
        // SAFETY: `webview` is the live WKWebView `with_webview` handed to this main-thread closure.
        let delegate: *mut AnyObject = unsafe { msg_send![webview, UIDelegate] };
        // SAFETY: `UIDelegate` returns nil or a live object.
        let delegate = unsafe { delegate.as_ref() }
            .ok_or_else(|| "The child WebView has no UI delegate.".to_owned())?;
        if ORIGINAL.get().is_none() {
            let selector = sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:);
            let method = delegate
                .class()
                .instance_method(selector)
                .ok_or_else(|| "The UI delegate does not handle media capture.".to_owned())?;
            // SAFETY: both are `extern "C-unwind"` functions with the selector's signature
            // (self, _cmd, webView, origin, frame, type, decisionHandler).
            let original: MediaCaptureImp =
                unsafe { std::mem::transmute::<Imp, MediaCaptureImp>(method.implementation()) };
            let _ = ORIGINAL.set(original);
            // SAFETY: `guarded_media_capture` has the signature the runtime expects for this selector
            // and answers or forwards every request, so it is at least as safe as the method it replaces.
            let guarded: MediaCaptureImp = guarded_media_capture;
            unsafe {
                method.set_implementation(std::mem::transmute::<MediaCaptureImp, Imp>(guarded));
            }
        }
        register_child(webview as usize);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_media_capture_type_is_denied_for_the_child() {
        // WKMediaCaptureType: Camera, Microphone, CameraAndMicrophone, and values from a later SDK.
        for capture_type in [0, 1, 2, 3, 99, -1, isize::MAX] {
            assert_eq!(
                child_media_capture_decision(capture_type),
                MEDIA_CAPTURE_DENY
            );
        }
        // WKPermissionDecision: Prompt = 0, Grant = 1, Deny = 2.
        assert_eq!(MEDIA_CAPTURE_DENY, 2);
    }

    #[test]
    fn only_the_registered_child_gets_the_deny_decision() {
        const CHILD: usize = 0x1000;
        const OTHER: usize = 0x2000;
        forget_child();
        assert_eq!(
            decision_for(CHILD, 1),
            None,
            "an unregistered WebView goes to wry's handler"
        );

        register_child(CHILD);
        for capture_type in 0..=2 {
            assert_eq!(decision_for(CHILD, capture_type), Some(MEDIA_CAPTURE_DENY));
            assert_eq!(decision_for(OTHER, capture_type), None);
        }

        // A new child replaces the old one: the old address no longer matches.
        register_child(OTHER);
        assert_eq!(decision_for(CHILD, 1), None);
        assert_eq!(decision_for(OTHER, 1), Some(MEDIA_CAPTURE_DENY));

        forget_child();
        assert_eq!(decision_for(OTHER, 1), None);
    }
}
