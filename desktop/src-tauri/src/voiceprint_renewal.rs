//! The renderer owns the record format and serializes renewal operations. Only the
//! bundled main webview may access the Keychain slot, never the dev server.
use objc2::rc::Retained;
use objc2_foundation::NSData;
use tauri::Webview;

const UNAVAILABLE: &str = "Voiceprint secure storage unavailable";
const MAX_BYTES: usize = 16 * 1024;

extern "C" {
    fn exo_renewal_read(result: *mut *mut NSData) -> bool;
    fn exo_renewal_write(bytes: *const u8, len: usize) -> bool;
    fn exo_renewal_clear() -> bool;
}

fn bundled_main(label: &str, url: &url::Url) -> bool {
    label == "main"
        && url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

async fn keychain<T: Send + 'static>(
    webview: Webview,
    operation: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    if !bundled_main(webview.label(), &webview.url().map_err(|_| UNAVAILABLE)?) {
        return Err(UNAVAILABLE);
    }
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub async fn voiceprint_renewal_read(webview: Webview) -> Result<Option<String>, &'static str> {
    keychain(webview, || {
        let mut result = std::ptr::null_mut();
        // SAFETY: the bridge returns a retained NSData (+1) or null for a missing item.
        if !unsafe { exo_renewal_read(&mut result) } {
            return Err(UNAVAILABLE);
        }
        let Some(data) = (unsafe { Retained::from_raw(result) }) else {
            return Ok(None);
        };
        if data.len() > MAX_BYTES {
            return Err(UNAVAILABLE);
        }
        String::from_utf8(data.to_vec()).map(Some).map_err(|_| UNAVAILABLE)
    })
    .await
}

#[tauri::command]
pub async fn voiceprint_renewal_write(webview: Webview, value: String) -> Result<(), &'static str> {
    if value.len() > MAX_BYTES {
        return Err(UNAVAILABLE);
    }
    keychain(webview, move || {
        // SAFETY: the bridge only borrows these bytes for the duration of this call.
        unsafe { exo_renewal_write(value.as_ptr(), value.len()) }
            .then_some(())
            .ok_or(UNAVAILABLE)
    })
    .await
}

#[tauri::command]
pub async fn voiceprint_renewal_clear(webview: Webview) -> Result<(), &'static str> {
    keychain(webview, || {
        // SAFETY: no arguments or returned ownership.
        unsafe { exo_renewal_clear() }.then_some(()).ok_or(UNAVAILABLE)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_bundled_origin_can_use_the_slot() {
        let local = url::Url::parse("tauri://localhost/index.html#/settings").unwrap();
        assert!(bundled_main("main", &local));
        assert!(!bundled_main("in-app-link", &local));
        for raw in [
            "http://localhost:5186/",
            "https://localhost/",
            "https://tinycloud.one/",
            "tauri://localhost:443/",
            "tauri://user@localhost/",
            "tauri://localhost.example/",
        ] {
            assert!(!bundled_main("main", &url::Url::parse(raw).unwrap()), "{raw}");
        }
    }
}
