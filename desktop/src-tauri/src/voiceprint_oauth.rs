//! The registered native OpenKey client has a fixed loopback redirect. Binding it
//! before launching the browser also prevents two simultaneous sign-in attempts.
use crate::oauth_loopback::{run_listener, Callback, TIMEOUT};
use std::{
    net::{Ipv4Addr, TcpListener},
    sync::{atomic::AtomicBool, Arc},
};
use tauri_plugin_opener::OpenerExt;

const AUTHORIZE: &str = "https://api.openkey.so/api/auth/oauth2/authorize";
const CLIENT_ID: &str = "ok_8612b49215b1b22710ddb40f4a6d1828";

fn is_base64url_256(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn approved_url(url: &str, state: &str) -> bool {
    let Some((AUTHORIZE, query)) = url.split_once('?') else {
        return false;
    };
    if !is_base64url_256(state)
        || query.contains('#')
        || query.bytes().any(|b| b.is_ascii_control())
    {
        return false;
    }
    let redirect = Callback::VOICEPRINTS.redirect_uri();
    let mut required = [
        ("client_id", CLIENT_ID, false),
        ("response_type", "code", false),
        ("redirect_uri", redirect.as_str(), false),
        ("state", state, false),
        ("scope", "openid offline_access", false),
        ("code_challenge_method", "S256", false),
    ];
    let mut challenge = false;
    for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if name == "code_challenge" && !challenge && is_base64url_256(&value) {
            challenge = true;
            continue;
        }
        let Some((_, expected, seen)) = required.iter_mut().find(|(key, _, _)| *key == name.as_ref())
        else {
            return false;
        };
        if *seen || *expected != value.as_ref() {
            return false;
        }
        *seen = true;
    }
    challenge && required.iter().all(|(_, _, seen)| *seen)
}

#[tauri::command]
pub async fn voiceprint_oauth_authorize(
    url: String,
    state: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    if !approved_url(&url, &state) {
        return Err("Invalid OpenKey sign-in URL".into());
    }
    let callback = Callback::VOICEPRINTS;
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, callback.port))
        .map_err(|_| "Could not bind the OpenKey sign-in port")?;
    socket
        .set_nonblocking(true)
        .map_err(|_| "Could not start the OpenKey sign-in listener")?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open the system browser")?;
    tauri::async_runtime::spawn_blocking(move || {
        run_listener(
            socket,
            callback,
            &state,
            &Arc::new(AtomicBool::new(false)),
            TIMEOUT,
        )
    })
    .await
    .map_err(|_| "OpenKey sign-in listener stopped")?
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATE: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopQ";
    const CHALLENGE: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_A";

    fn authorization_url() -> String {
        format!(
            "{AUTHORIZE}?client_id={CLIENT_ID}&response_type=code\
             &redirect_uri=http%3A%2F%2F127.0.0.1%3A49173%2Foauth%2Fvoiceprints\
             &state={STATE}&scope=openid+offline_access\
             &code_challenge_method=S256&code_challenge={CHALLENGE}"
        )
    }

    #[test]
    fn only_the_registered_openkey_client_and_redirect_are_allowed() {
        let url = authorization_url();
        assert!(approved_url(&url, STATE));
        for (from, to) in [
            ("https://", "http://"),
            ("api.openkey.so", "api.openkey.so.example.com"),
            ("api.openkey.so", "user@api.openkey.so"),
            ("api.openkey.so", "api.openkey.so:8443"),
            ("/authorize", "/token"),
            (CLIENT_ID, "other"),
            ("127.0.0.1", "localhost"),
            ("49173", "49174"),
            ("voiceprints", "google"),
            ("openid+offline_access", "openid"),
            ("response_type=code", "response_type=token"),
            ("S256", "plain"),
            (CHALLENGE, "short"),
        ] {
            assert!(!approved_url(&url.replace(from, to), STATE), "{from}");
        }
    }

    #[test]
    fn state_must_match_and_security_fields_must_be_unique() {
        let url = authorization_url();
        assert!(!approved_url(&url, CHALLENGE));
        assert!(!approved_url(&url.replace(STATE, "x"), "x"));
        assert!(!approved_url(url.split_once("&code_challenge=").unwrap().0, STATE));
        for suffix in [
            "&%73tate=other",
            "&redirect_uri=https://example.com/",
            "&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_A",
            "&prompt=none",
            "#fragment",
        ] {
            assert!(!approved_url(&format!("{url}{suffix}"), STATE));
        }
    }
}
