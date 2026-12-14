//! One pending Google return, bound before the system browser opens.
use crate::oauth_loopback::{run_listener, Callback, TIMEOUT};
use std::{
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
pub struct GoogleOAuthListener(Mutex<Option<Attempt>>);

struct Attempt {
    state: String,
    cancel: Arc<AtomicBool>,
    receiver: Option<mpsc::Receiver<Result<String, String>>>,
}

#[tauri::command]
pub fn google_oauth_listen(
    state: String,
    listener: tauri::State<'_, GoogleOAuthListener>,
) -> Result<String, String> {
    if state.len() < 16
        || state.len() > 512
        || !state
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid OAuth state".into());
    }
    let socket = TcpListener::bind("127.0.0.1:0")
        .map_err(|_| "Could not start the local sign-in listener")?;
    let port = socket
        .local_addr()
        .map_err(|_| "Could not read the local sign-in port")?
        .port();
    socket
        .set_nonblocking(true)
        .map_err(|_| "Could not start the local sign-in listener")?;
    let cancel = Arc::new(AtomicBool::new(false));
    let (sender, receiver) = mpsc::channel();
    let old = listener
        .0
        .lock()
        .map_err(|_| "Sign-in listener unavailable")?
        .take();
    if let Some(old) = old {
        old.cancel.store(true, Ordering::SeqCst);
    }
    let worker_cancel = cancel.clone();
    let worker_state = state.clone();
    std::thread::spawn(move || {
        let _ = sender.send(run_listener(
            socket,
            Callback::google(port),
            &worker_state,
            &worker_cancel,
            TIMEOUT,
        ));
    });
    *listener
        .0
        .lock()
        .map_err(|_| "Sign-in listener unavailable")? = Some(Attempt {
        state,
        cancel,
        receiver: Some(receiver),
    });
    Ok(Callback::google(port).redirect_uri())
}

#[tauri::command]
pub async fn google_oauth_wait(
    state: String,
    listener: tauri::State<'_, GoogleOAuthListener>,
) -> Result<String, String> {
    let receiver = {
        let mut guard = listener
            .0
            .lock()
            .map_err(|_| "Sign-in listener unavailable")?;
        let attempt = guard.as_mut().ok_or("No sign-in in progress")?;
        if attempt.state != state {
            return Err("Sign-in state mismatch".into());
        }
        attempt.receiver.take().ok_or("Sign-in already waiting")?
    };
    let result = tauri::async_runtime::spawn_blocking(move || receiver.recv())
        .await
        .map_err(|_| "Sign-in listener stopped")?
        .map_err(|_| "Sign-in listener stopped")?;
    let mut guard = listener
        .0
        .lock()
        .map_err(|_| "Sign-in listener unavailable")?;
    if guard.as_ref().is_some_and(|attempt| attempt.state == state) {
        guard.take();
    }
    result
}

#[tauri::command]
pub fn google_oauth_cancel(listener: tauri::State<'_, GoogleOAuthListener>) {
    if let Ok(mut guard) = listener.0.lock() {
        if let Some(attempt) = guard.take() {
            attempt.cancel.store(true, Ordering::SeqCst);
        }
    }
}

#[tauri::command]
pub fn google_oauth_open_browser(url: String, app: tauri::AppHandle) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|_| "Invalid Google sign-in URL")?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("accounts.google.com")
        || parsed.path() != "/o/oauth2/v2/auth"
        || parsed.port().is_some()
        || parsed.username() != ""
        || parsed.password().is_some()
    {
        return Err("Invalid Google sign-in URL".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open the system browser".into())
}
