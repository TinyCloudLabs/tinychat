use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::OnceLock;
use tauri::async_runtime::Mutex;
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Runtime, Webview,
    WebviewBuilder, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt;

pub const IN_APP_WEBVIEW_LABEL: &str = "in-app-link";

/// Domains that open in the system browser, not the child WebView: passkey and account flows, and TinyCloud Secrets
/// (TC-4817). Subdomains are included. Kept equal to `PASSKEY_DOMAINS` in frontend/src/feed/inAppLink.ts.
const PASSKEY_DOMAINS: &[&str] = &["openkey.so", "account.tinycloud.xyz", "secrets.tinycloud.xyz"];
const BLOCKED_HOSTNAMES: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "metadata",
    "metadata.google.internal",
    "metadata.azure.internal",
    "instance-data",
];
const BLOCKED_HOST_SUFFIXES: &[&str] = &[
    ".localhost",
    ".local",
    ".internal",
    ".localdomain",
    ".home.arpa",
    ".arpa",
    ".svc",
    ".cluster.local",
    ".ts.net",
    ".lan",
];
const MAX_COORD: f64 = 16_384.0;

fn matches_domain(host: &str, domains: &[&str]) -> bool {
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    domains
        .iter()
        .any(|domain| normalized == *domain || normalized.ends_with(&format!(".{domain}")))
}

pub fn is_passkey_host(host: &str) -> bool {
    matches_domain(host, PASSKEY_DOMAINS)
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0 // 0.0.0.0/8
        || a == 10 // 10.0.0.0/8
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 (CGNAT)
        || a == 127 // 127.0.0.0/8 (loopback)
        || (a == 169 && b == 254) // 169.254.0.0/16 (link-local / IMDS)
        || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24
        || (a == 192 && b == 0 && c == 2) // 192.0.2.0/24
        || (a == 192 && b == 88 && c == 99) // 192.88.99.0/24 (6to4 relay)
        || (a == 192 && b == 168) // 192.168.0.0/16
        || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15
        || (a == 198 && b == 51 && c == 100) // 198.51.100.0/24
        || (a == 203 && b == 0 && c == 113) // 203.0.113.0/24
        || a >= 224 // multicast + reserved
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    let [h0, h1, h2, h3, h4, h5, h6, h7] = ip.segments();
    let trailing_v4 = Ipv4Addr::from(((h6 as u32) << 16) | (h7 as u32));

    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 && h6 == 0 && (h7 == 0 || h7 == 1) {
        return true; // :: / ::1
    }
    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && (h5 == 0xffff || h5 == 0) {
        return is_private_ipv4(trailing_v4); // IPv4-mapped / IPv4-compatible
    }
    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0xffff && h5 == 0 {
        return true; // ::ffff:0:0:0/96 (SIIT IPv4-translated)
    }
    if h0 == 0x0064 && h1 == 0xff9b && h2 == 0x0001 {
        return true; // 64:ff9b:1::/48 (NAT64 local-use)
    }
    if h0 == 0x0064 && h1 == 0xff9b && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 {
        return is_private_ipv4(trailing_v4); // 64:ff9b::/96 (NAT64 well-known)
    }
    if h0 == 0x0100 && h1 == 0 && h2 == 0 && h3 == 0 {
        return true; // discard prefix
    }
    if h0 == 0x2001
        && (h1 == 0 || h1 == 0x0db8 || (h1 & 0xfff0) == 0x0010 || (h1 & 0xfff0) == 0x0020)
    {
        return true; // Teredo, documentation, ORCHID
    }
    if h0 == 0x2002 {
        return true; // 6to4
    }
    if h0 == 0x3fff && (h1 & 0xf000) == 0 {
        return true; // 3fff::/20 (RFC 9637 documentation)
    }
    if h0 == 0x5f00 {
        return true; // 5f00::/16 (SRv6)
    }
    if (h0 & 0xfe00) == 0xfc00 || (h0 & 0xffc0) == 0xfe80 || (h0 & 0xffc0) == 0xfec0 || (h0 & 0xff00) == 0xff00 {
        return true; // ULA (includes AWS IPv6 IMDS fd00:ec2::254), link-local, site-local, multicast
    }
    false
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => is_private_ipv6(v6),
    }
}

fn validate_non_private_https(url: &url::Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err("Only https:// links are allowed in the in-app webview.".to_owned());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("URLs with embedded credentials are not allowed.".to_owned());
    }
    match url.host() {
        Some(url::Host::Ipv4(v4)) => {
            if is_private_ipv4(v4) {
                return Err("Private or loopback IPv4 addresses are not allowed.".to_owned());
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if is_private_ipv6(v6) {
                return Err("Private or loopback IPv6 addresses are not allowed.".to_owned());
            }
        }
        Some(url::Host::Domain(domain)) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            if normalized.is_empty()
                || !normalized.contains('.')
                || BLOCKED_HOSTNAMES.contains(&normalized.as_str())
                || BLOCKED_HOST_SUFFIXES.iter().any(|s| normalized.ends_with(s))
            {
                return Err("Local, internal, or single-label hostnames are not allowed.".to_owned());
            }
            if let Ok(ip) = normalized.parse::<IpAddr>() {
                if is_private_ip(ip) {
                    return Err("Private IP addresses are not allowed.".to_owned());
                }
            }
        }
        None => return Err("Missing host in URL.".to_owned()),
    }
    Ok(())
}

const MAX_URL_LEN: usize = 4_096;
const MAX_TINYCLOUD_SITE_LAUNCH_URL_LEN: usize = 65_536;

fn is_tinycloud_site_launch_url(parsed: &url::Url) -> bool {
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    let Some(sub) = normalized.strip_suffix(".tinycloud.site") else {
        return false;
    };
    let valid_sub = !sub.is_empty()
        && sub.len() <= 63
        && !sub.contains('.')
        && !sub.starts_with('-')
        && !sub.ends_with('-')
        && sub
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    valid_sub && parsed.fragment().is_some_and(|f| f.starts_with("tc-launch="))
}

/// Validates an external URL before loading or navigating inside the child WebView.
/// Passkey, account and TinyCloud Secrets hosts are rejected here so they open in the system browser.
pub fn validate_in_app_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TINYCLOUD_SITE_LAUNCH_URL_LEN {
        return Err("Invalid or oversized URL.".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    validate_non_private_https(&parsed)?;
    if trimmed.len() > MAX_URL_LEN && !is_tinycloud_site_launch_url(&parsed) {
        return Err("Invalid or oversized URL.".to_owned());
    }
    if let Some(host) = parsed.host_str() {
        if is_passkey_host(host) {
            return Err("Passkey, account and TinyCloud Secrets hosts must open in the system browser.".to_owned());
        }
    }
    Ok(parsed)
}

pub fn validate_bounds(x: f64, y: f64, width: f64, height: f64) -> Result<(f64, f64, f64, f64), String> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err("Webview coordinates must be finite numbers.".to_owned());
    }
    if !(0.0..=MAX_COORD).contains(&x)
        || !(0.0..=MAX_COORD).contains(&y)
        || !(1.0..=MAX_COORD).contains(&width)
        || !(1.0..=MAX_COORD).contains(&height)
    {
        return Err("Webview bounds out of allowed screen range.".to_owned());
    }
    Ok((x, y, width, height))
}

/// Pure navigation policy for `on_navigation` (which fires for both main frames and `<iframe>` subframes
/// in wry 0.55.1). Performs ZERO IPC emits or external launches so subframes cannot spoof the header URL
/// or auto-open the system browser; inert `about:srcdoc` / `blob:` subframes remain functional.
pub fn allow_child_navigation(target_url: &url::Url) -> bool {
    let as_str = target_url.as_str();
    if as_str == "about:blank" || as_str == "about:srcdoc" {
        return true;
    }
    if target_url.scheme() == "blob" {
        let rest = as_str.strip_prefix("blob:").unwrap_or("");
        return url::Url::parse(rest)
            .map(|inner| validate_non_private_https(&inner).is_ok())
            .unwrap_or(false);
    }
    if validate_non_private_https(target_url).is_err() {
        return false;
    }
    !target_url.host_str().is_some_and(is_passkey_host)
}

/// Main-frame page load filter (`on_page_load` fires exclusively for top-level navigation in wry 0.55.1).
pub fn allow_main_frame_page_load(target_url: &url::Url) -> bool {
    validate_non_private_https(target_url).is_ok()
        && !target_url.host_str().is_some_and(is_passkey_host)
}

static LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lifecycle_lock() -> &'static Mutex<()> {
    LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

pub fn close_in_app_webview<R: Runtime>(app: &AppHandle<R>) {
    if let Some(webview) = app.get_webview(IN_APP_WEBVIEW_LABEL) {
        let _ = webview.close();
        // Queued behind the close, so the address is forgotten only once the WebView is gone.
        let _ = app.run_on_main_thread(crate::in_app_media_guard::forget_child);
    }
}

/// Creates the child WebView on `about:blank`, installs the hook that denies every permission request
/// for it (`in_app_media_guard`), and only then navigates to `target`. The page therefore never runs
/// before the hook is in place. When the hook cannot be installed the child is closed without having
/// loaded `target`.
async fn open_guarded_child<R: Runtime>(
    app: &AppHandle<R>,
    target: url::Url,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<Webview<R>, String> {
    // Always close and recreate so each opened URL gets a fresh ephemeral `.incognito(true)` store.
    close_in_app_webview(app);

    let main_window = app
        .get_window("main")
        .ok_or_else(|| "Main window unavailable.".to_owned())?;

    let app_load = app.clone();
    let app_popup = app.clone();
    let blank = url::Url::parse("about:blank").map_err(|e| e.to_string())?;

    // Ephemeral incognito WebView with zero Tauri IPC capabilities (capabilities scope to
    // `"webviews": ["main"]` only) and downloads/new-windows restricted.
    let builder = WebviewBuilder::new(IN_APP_WEBVIEW_LABEL, WebviewUrl::External(blank))
        .incognito(true)
        .on_navigation(|target_url| allow_child_navigation(target_url))
        .on_page_load(move |_webview, payload| {
            let url = payload.url();
            if allow_main_frame_page_load(url) {
                let _ = app_load.emit_to(
                    EventTarget::Webview {
                        label: "main".to_owned(),
                    },
                    "exo://in-app-webview-navigated",
                    url.as_str(),
                );
            }
        })
        .on_new_window(move |target_url, _features| {
            if validate_non_private_https(&target_url).is_ok() {
                let _ = app_popup.opener().open_url(target_url.as_str(), None::<&str>);
                if target_url.host_str().is_some_and(is_passkey_host) {
                    let _ = app_popup.emit_to(
                        EventTarget::Webview {
                            label: "main".to_owned(),
                        },
                        "exo://in-app-webview-opened-external",
                        target_url.as_str(),
                    );
                }
            }
            NewWindowResponse::Deny
        })
        .on_download(|_webview, _event| false);

    let webview = main_window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width, height),
        )
        .map_err(|e| e.to_string())?;

    if let Err(error) = crate::in_app_media_guard::install(&webview).await {
        close_in_app_webview(app);
        return Err(error);
    }
    if let Err(error) = webview.navigate(target) {
        close_in_app_webview(app);
        return Err(error.to_string());
    }
    Ok(webview)
}

#[tauri::command]
pub async fn in_app_webview_open<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let _guard = lifecycle_lock().lock().await;
    let parsed = validate_in_app_url(&url)?;
    let (x, y, width, height) = validate_bounds(x, y, width, height)?;
    open_guarded_child(&app, parsed, x, y, width, height).await?;
    Ok(())
}

/// CI self-test: a remote page in the child WebView asks for the microphone and must be refused by
/// the guard, not by the system. Compiled out of ordinary release builds. Not run on Linux or in
/// this repository's unit tests: it needs the macOS app and a public HTTPS page.
// `test` keeps release-profile library tests compiling: they build ipc_selftest.rs as `ipc_selftest_probes`, which calls this.
#[cfg(any(test, debug_assertions, feature = "ipc-selftest"))]
#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
pub async fn selftest_child_media_denied<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    const PAGE: &str = "https://example.com/";
    const PROBE: &str = r#"(() => {
  window.__exoChildMedia = null;
  const done = (name) => { window.__exoChildMedia = { name }; };
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { done("Unavailable"); return; }
  navigator.mediaDevices.getUserMedia({ audio: true }).then(
    (stream) => { stream.getTracks().forEach((track) => track.stop()); done("Granted"); },
    (error) => done(error && error.name ? error.name : "Rejected"),
  );
})()"#;

    async fn pause() {
        let _ = tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(100))
        })
        .await;
    }

    async fn read<R: Runtime>(webview: &Webview<R>, expression: &str) -> Result<serde_json::Value, String> {
        let slot = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
        let writer = slot.clone();
        webview
            .eval_with_callback(expression, move |raw| {
                *writer.lock().unwrap_or_else(|e| e.into_inner()) = Some(raw);
            })
            .map_err(|e| e.to_string())?;
        pause().await;
        let raw = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        Ok(raw
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(serde_json::Value::Null))
    }

    let _guard = lifecycle_lock().lock().await;
    let page = validate_in_app_url(PAGE)?;
    let webview = open_guarded_child(app, page, 0.0, 0.0, 400.0, 300.0).await?;
    let outcome = async {
        let mut loaded = false;
        for _ in 0..300 {
            let state = read(&webview, "location.href + ' ' + document.readyState").await?;
            if state.as_str() == Some("https://example.com/ complete") {
                loaded = true;
                break;
            }
        }
        if !loaded {
            return Err("The child WebView did not finish loading the page.".to_owned());
        }
        webview.eval(PROBE).map_err(|e| e.to_string())?;
        for _ in 0..100 {
            let result = read(&webview, "window.__exoChildMedia ?? null").await?;
            if let Some(name) = result.get("name").and_then(|name| name.as_str()) {
                let denied = crate::in_app_media_guard::denied_requests();
                return if name == "NotAllowedError" && denied > 0 {
                    Ok(())
                } else {
                    Err(format!(
                        "getUserMedia in the child WebView ended with {name}; the guard denied {denied} request(s)."
                    ))
                };
            }
        }
        Err("getUserMedia in the child WebView did not settle.".to_owned())
    }
    .await;
    close_in_app_webview(app);
    outcome
}

#[tauri::command]
pub async fn in_app_webview_resize<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let _guard = lifecycle_lock().lock().await;
    let (x, y, width, height) = validate_bounds(x, y, width, height)?;
    if let Some(webview) = app.get_webview(IN_APP_WEBVIEW_LABEL) {
        webview
            .set_position(LogicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
        webview
            .set_size(LogicalSize::new(width, height))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The child WebView is never hidden: a hidden remote page would keep running. Hiding it closes it;
/// showing is a no-op, and the frontend opens a fresh one instead.
#[tauri::command]
pub async fn in_app_webview_set_visible<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
) -> Result<(), String> {
    let _guard = lifecycle_lock().lock().await;
    if !visible {
        close_in_app_webview(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn in_app_webview_close<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let _guard = lifecycle_lock().lock().await;
    close_in_app_webview(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_public_https_and_rejects_unsafe_or_passkey_urls() {
        assert!(validate_in_app_url("https://github.com/TinyCloudLabs/tinychat").is_ok());
        assert!(validate_in_app_url("https://linear.app/tinycloud").is_ok());
        assert!(validate_in_app_url("https://ts.net/").is_ok());

        for bad in [
            "",
            "http://example.com/plain",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "tauri://localhost/index.html",
            "https://user:pass@github.com/org",
            "https://localhost/admin",
            "https://foo.localhost/path",
            "https://printer.local/status",
            "https://nas.tail1234.ts.net/files",
            "https://router.lan/",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://intranet/",
            "https://127.0.0.1/status",
            "https://10.0.0.1/admin",
            "https://169.254.169.254/latest/meta-data",
            "https://192.168.1.1/",
            "https://[::1]/",
            "https://[fd00:ec2::254]/",
            "https://[::ffff:127.0.0.1]/",
            "https://[::ffff:0:127.0.0.1]/",
            "https://[64:ff9b:1::1]/",
            "https://[64:ff9b:1::8.8.8.8]/",
            "https://[3fff::1]/",
            "https://[5f00::1]/",
            "https://openkey.so/delegate",
            "https://app.openkey.so/login",
            "https://account.tinycloud.xyz/billing",
        ] {
            assert!(
                validate_in_app_url(bad).is_err(),
                "expected URL to be rejected: {bad}"
            );
        }

        assert!(allow_child_navigation(&url::Url::parse("about:blank").unwrap()));
        assert!(allow_child_navigation(&url::Url::parse("about:srcdoc").unwrap()));
        assert!(allow_child_navigation(&url::Url::parse("blob:https://example.com/123").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("blob:http://example.com/123").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("blob:https://127.0.0.1/123").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("https://openkey.so/login").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("https://127.0.0.1/").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("https://nas.tail1234.ts.net/files").unwrap()));
        assert!(!allow_child_navigation(&url::Url::parse("https://router.lan/").unwrap()));
        assert!(allow_child_navigation(&url::Url::parse("https://example.com/doc").unwrap()));
        assert!(allow_main_frame_page_load(&url::Url::parse("https://example.com/doc").unwrap()));
        assert!(!allow_main_frame_page_load(&url::Url::parse("about:srcdoc").unwrap()));
        assert!(!allow_main_frame_page_load(&url::Url::parse("https://openkey.so/login").unwrap()));
    }

    /// TC-4817: TinyCloud Secrets opens in the system browser, not in the child WebView.
    #[test]
    fn tinycloud_secrets_links_open_in_the_system_browser() {
        for raw in [
            "https://secrets.tinycloud.xyz/request?name=FOO",
            "https://sub.secrets.tinycloud.xyz/request?name=FOO",
        ] {
            let url = url::Url::parse(raw).unwrap();
            assert!(validate_in_app_url(raw).is_err(), "validate_in_app_url: {raw}");
            assert!(!allow_child_navigation(&url), "allow_child_navigation: {raw}");
            assert!(!allow_main_frame_page_load(&url), "allow_main_frame_page_load: {raw}");
        }
        for raw in [
            "https://notsecrets.tinycloud.xyz/request",
            "https://secrets.tinycloud.xyz.evil.example/request",
        ] {
            let url = url::Url::parse(raw).unwrap();
            assert!(validate_in_app_url(raw).is_ok(), "validate_in_app_url: {raw}");
            assert!(allow_child_navigation(&url), "allow_child_navigation: {raw}");
            assert!(allow_main_frame_page_load(&url), "allow_main_frame_page_load: {raw}");
        }
    }

    #[test]
    fn allows_large_tinycloud_site_launch_urls_only() {
        let payload_12k = "a".repeat(12_000);
        let ok_url = format!("https://notes.tinycloud.site/#tc-launch={payload_12k}");
        assert!(validate_in_app_url(&ok_url).is_ok());

        let wrong_host = format!("https://example.com/#tc-launch={payload_12k}");
        assert!(validate_in_app_url(&wrong_host).is_err());

        let nested_sub = format!("https://a.b.tinycloud.site/#tc-launch={payload_12k}");
        assert!(validate_in_app_url(&nested_sub).is_err());

        let no_fragment = format!("https://notes.tinycloud.site/{}", "a".repeat(12_000));
        assert!(validate_in_app_url(&no_fragment).is_err());

        let too_large = format!("https://notes.tinycloud.site/#tc-launch={}", "a".repeat(70_000));
        assert!(validate_in_app_url(&too_large).is_err());
    }

    #[test]
    fn validates_bounds_within_reasonable_display_range() {
        assert_eq!(validate_bounds(16.0, 64.0, 800.0, 600.0).unwrap(), (16.0, 64.0, 800.0, 600.0));
        assert!(validate_bounds(-1.0, 0.0, 100.0, 100.0).is_err());
        assert!(validate_bounds(0.0, 0.0, 0.0, 100.0).is_err());
        assert!(validate_bounds(f64::NAN, 0.0, 100.0, 100.0).is_err());
        assert!(validate_bounds(0.0, 0.0, 20_000.0, 100.0).is_err());
    }

    #[test]
    fn capabilities_isolate_child_webviews_and_scope_opener_urls() {
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("default.json must be valid JSON");

        assert!(
            default_cap.get("windows").is_none(),
            "default.json must omit 'windows' so child webviews cannot inherit IPC permissions"
        );
        assert_eq!(
            default_cap.get("webviews").and_then(|v| v.as_array()).map(|a| {
                a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>()
            }),
            Some(vec!["main"])
        );

        let perms = default_cap
            .get("permissions")
            .and_then(|p| p.as_array())
            .expect("default.json must have permissions array");

        assert!(
            !perms
                .iter()
                .any(|p| p.as_str() == Some("opener:allow-default-urls")),
            "opener:allow-default-urls must be removed (PR #1216 regression fix)"
        );

        let opener_entry = perms
            .iter()
            .find(|p| p.get("identifier").and_then(|i| i.as_str()) == Some("opener:allow-open-url"))
            .expect("opener:allow-open-url must carry explicit allow scope");
        let allowed_urls = opener_entry
            .get("allow")
            .and_then(|a| a.as_array())
            .expect("opener:allow-open-url must specify allow list")
            .iter()
            .filter_map(|entry| entry.get("url").and_then(|u| u.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(allowed_urls, vec!["https://*", "mailto:*"]);

        for cmd_perm in [
            "allow-in-app-webview-open",
            "allow-in-app-webview-resize",
            "allow-in-app-webview-close",
            "allow-in-app-webview-set-visible",
        ] {
            assert!(
                perms.iter().any(|p| p.as_str() == Some(cmd_perm)),
                "missing permission {cmd_perm} in default.json"
            );
        }

        let transcription_cap: serde_json::Value = serde_json::from_str(include_str!(
            "../capabilities-transcription/transcription.json"
        ))
        .expect("transcription.json must be valid JSON");
        assert!(
            transcription_cap.get("windows").is_none(),
            "transcription.json must omit 'windows' to isolate child webviews"
        );
        assert_eq!(
            transcription_cap
                .get("webviews")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>()),
            Some(vec!["main"])
        );
    }
}
