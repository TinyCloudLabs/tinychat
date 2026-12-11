//! TrustBot's Model & runtime settings (TC-4558): what a model server on this Mac offers, and whether
//! an AI provider accepts the owner's key. The webview's own page policy reaches neither.
//!
//! - `trustbot_local_models_probe` reads only `http://127.0.0.1` or `http://[::1]`, at two fixed paths.
//! - `trustbot_provider_probe` reads only the fixed HTTPS address of the named provider. The key is
//!   sent there and nowhere else: never stored, logged or returned.
//!
//! Neither follows a redirect or uses a proxy for loopback, and both bound the time and size of a
//! reply. An error is one of a few fixed codes, so no server text reaches the page.

use std::net::IpAddr;
use std::time::Duration;

use serde::Serialize;

const LOCAL_TIMEOUT: Duration = Duration::from_secs(3);
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_MODELS: usize = 500;
const MAX_MODEL_LEN: usize = 200;
const MAX_KEY_LEN: usize = 512;

/// Not a loopback `http` address.
const NOT_LOOPBACK: &str = "not_loopback";
/// No provider with that name, or a key that cannot be sent.
const INVALID: &str = "invalid";
/// Nothing answered in time.
const UNREACHABLE: &str = "unreachable";
/// The provider refused the key.
const REFUSED: &str = "refused";
/// Something answered, but not with a model list.
const UNEXPECTED: &str = "unexpected";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalServer {
    Ollama,
    OpenaiCompat,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct LocalModels {
    server: LocalServer,
    models: Vec<String>,
}

/// The server root at `raw`, when it is plain HTTP to 127.0.0.1 or [::1] and nothing else.
fn loopback_base(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?;
    let address: IpAddr = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host)
        .parse()
        .ok()?;
    let loopback = match address {
        IpAddr::V4(v4) => v4 == std::net::Ipv4Addr::LOCALHOST,
        IpAddr::V6(v6) => v6 == std::net::Ipv6Addr::LOCALHOST,
    };
    (url.scheme() == "http"
        && loopback
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// `base` with `path` after its own path; a base ending in `/v1` already names the API version.
fn endpoint(base: &reqwest::Url, path: &str) -> reqwest::Url {
    let root = base.path().trim_end_matches('/');
    let root = root.strip_suffix("/v1").unwrap_or(root);
    let mut url = base.clone();
    url.set_path(&format!("{root}{path}"));
    url
}

/// The `key` string of each entry of the array at `list`, e.g. Ollama's `models[].name`.
fn model_names(body: &[u8], list: &str, key: &str) -> Option<Vec<String>> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let entries = value.get(list)?.as_array()?;
    Some(
        entries
            .iter()
            .filter_map(|entry| entry.get(key)?.as_str())
            .filter(|name| !name.is_empty() && name.len() <= MAX_MODEL_LEN)
            .take(MAX_MODELS)
            .map(str::to_owned)
            .collect(),
    )
}

async fn read_bounded(mut response: reqwest::Response) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNREACHABLE)? {
        if bytes.len().saturating_add(chunk.len()) > MAX_BODY_BYTES {
            return Err(UNEXPECTED);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn probe_local(base_url: &str) -> Result<LocalModels, &'static str> {
    let base = loopback_base(base_url).ok_or(NOT_LOOPBACK)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(LOCAL_TIMEOUT)
        .build()
        .map_err(|_| UNREACHABLE)?;
    for (server, path, list, key) in [
        (LocalServer::Ollama, "/api/tags", "models", "name"),
        (LocalServer::OpenaiCompat, "/v1/models", "data", "id"),
    ] {
        let response = client
            .get(endpoint(&base, path))
            .send()
            .await
            .map_err(|_| UNREACHABLE)?;
        if !response.status().is_success() {
            continue;
        }
        if let Some(models) = model_names(&read_bounded(response).await?, list, key) {
            return Ok(LocalModels { server, models });
        }
    }
    Err(UNEXPECTED)
}

/// Where a provider lists its models, how it takes a key, and what its model ids start with.
struct Provider {
    /// Checked first, where the model list itself is public.
    key_check: Option<&'static str>,
    models: &'static str,
    anthropic: bool,
    prefix: &'static str,
}

fn provider(kind: &str) -> Option<Provider> {
    let bearer = |models| Provider { key_check: None, models, anthropic: false, prefix: "" };
    Some(match kind {
        "anthropic" => Provider {
            anthropic: true,
            ..bearer("https://api.anthropic.com/v1/models?limit=1000")
        },
        "openai" => bearer("https://api.openai.com/v1/models"),
        "openrouter" => Provider {
            key_check: Some("https://openrouter.ai/api/v1/key"),
            ..bearer("https://openrouter.ai/api/v1/models")
        },
        "google-gemini" => Provider {
            prefix: "models/",
            ..bearer("https://generativelanguage.googleapis.com/v1beta/openai/models")
        },
        _ => return None,
    })
}

/// The key as header values: printable ASCII, so it cannot add a header.
fn key_headers(provider: &Provider, api_key: &str) -> Option<Vec<(&'static str, String)>> {
    let key = api_key.trim();
    if key.is_empty() || key.len() > MAX_KEY_LEN || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    Some(if provider.anthropic {
        vec![
            ("x-api-key", key.to_owned()),
            ("anthropic-version", "2023-06-01".to_owned()),
        ]
    } else {
        vec![("authorization", format!("Bearer {key}"))]
    })
}

fn status_error(status: u16) -> Option<&'static str> {
    match status {
        200..=299 => None,
        // Gemini answers a malformed key with 400.
        400 | 401 | 403 => Some(REFUSED),
        _ => Some(UNEXPECTED),
    }
}

async fn get(
    client: &reqwest::Client,
    url: &str,
    headers: &[(&'static str, String)],
) -> Result<Vec<u8>, &'static str> {
    let mut request = client.get(url);
    for (name, value) in headers {
        let mut value = reqwest::header::HeaderValue::from_str(value).map_err(|_| INVALID)?;
        value.set_sensitive(true);
        request = request.header(*name, value);
    }
    let response = request.send().await.map_err(|_| UNREACHABLE)?;
    match status_error(response.status().as_u16()) {
        Some(error) => Err(error),
        None => read_bounded(response).await,
    }
}

async fn probe_provider(kind: &str, api_key: &str) -> Result<Vec<String>, &'static str> {
    let provider = provider(kind).ok_or(INVALID)?;
    let headers = key_headers(&provider, api_key).ok_or(INVALID)?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROVIDER_TIMEOUT)
        .build()
        .map_err(|_| UNREACHABLE)?;
    if let Some(url) = provider.key_check {
        get(&client, url, &headers).await?;
    }
    let body = get(&client, provider.models, &headers).await?;
    let models = model_names(&body, "data", "id").ok_or(UNEXPECTED)?;
    Ok(models
        .into_iter()
        .map(|id| id.strip_prefix(provider.prefix).map(str::to_owned).unwrap_or(id))
        .collect())
}

/// The models a server on this Mac offers: Ollama's, or any OpenAI-compatible server's.
#[tauri::command]
pub async fn trustbot_local_models_probe(base_url: String) -> Result<LocalModels, String> {
    probe_local(&base_url).await.map_err(str::to_owned)
}

/// The models `api_key` can use at one of the named providers.
#[tauri::command]
pub async fn trustbot_provider_probe(kind: String, api_key: String) -> Result<Vec<String>, String> {
    probe_provider(&kind, &api_key).await.map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// A loopback server answering each path with a fixed status line and body; records request lines.
    fn serve(routes: &'static [(&'static str, &'static str, &'static str)]) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0u8; 1024];
                while !bytes.windows(4).any(|part| part == b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buffer[..read]);
                }
                let request = String::from_utf8_lossy(&bytes).into_owned();
                let path = request.split(' ').nth(1).unwrap_or("").to_owned();
                log.lock().unwrap().push(path.clone());
                let (_, status, body) = routes
                    .iter()
                    .find(|(route, _, _)| *route == path)
                    .copied()
                    .unwrap_or(("", "404 Not Found", ""));
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (base, seen)
    }

    fn probe(base: &str) -> Result<LocalModels, &'static str> {
        tauri::async_runtime::block_on(probe_local(base))
    }

    #[test]
    fn only_plain_http_to_this_machine_is_a_base_address() {
        for raw in [
            "http://127.0.0.1:11434",
            "http://127.0.0.1:8080/v1",
            "http://[::1]:1234/",
            " http://127.0.0.1 ",
        ] {
            assert!(loopback_base(raw).is_some(), "{raw}");
        }
        for raw in [
            "",
            "127.0.0.1:11434",
            "https://127.0.0.1:11434",
            "ftp://127.0.0.1",
            "http://localhost:11434",
            "http://127.0.0.2:11434",
            "http://0.0.0.0:11434",
            "http://10.0.0.1",
            "http://192.168.1.10:11434",
            "http://169.254.169.254/latest",
            "http://[::]:11434",
            "http://[::ffff:127.0.0.1]:11434",
            "http://[fe80::1]:11434",
            "http://example.com",
            "http://127.0.0.1.example.com",
            "http://127.0.0.1@example.com",
            "http://user@127.0.0.1:11434",
            "http://user:pass@127.0.0.1:11434",
            "http://127.0.0.1:11434/?x=1",
            "http://127.0.0.1:11434/#x",
        ] {
            assert!(loopback_base(raw).is_none(), "{raw}");
            assert_eq!(probe(raw), Err(NOT_LOOPBACK), "{raw}");
        }
    }

    #[test]
    fn endpoints_keep_the_base_path_and_never_double_the_version() {
        let path = |base: &str| endpoint(&loopback_base(base).unwrap(), "/v1/models").to_string();
        assert_eq!(path("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1/models");
        assert_eq!(path("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080/v1/models");
        assert_eq!(path("http://[::1]:8080/llm"), "http://[::1]:8080/llm/v1/models");
    }

    #[test]
    fn lists_ollama_models() {
        let (base, seen) = serve(&[(
            "/api/tags",
            "200 OK",
            r#"{"models":[{"name":"qwen3:8b"},{"name":"llama3.2:latest"},{"size":1},{"name":""}]}"#,
        )]);
        assert_eq!(
            probe(&base),
            Ok(LocalModels {
                server: LocalServer::Ollama,
                models: vec!["qwen3:8b".into(), "llama3.2:latest".into()]
            })
        );
        assert_eq!(*seen.lock().unwrap(), ["/api/tags"]);
    }

    #[test]
    fn lists_an_openai_compatible_servers_models() {
        let (base, seen) = serve(&[("/v1/models", "200 OK", r#"{"data":[{"id":"mlx-community/x"}]}"#)]);
        for raw in [base.clone(), format!("{base}/v1")] {
            assert_eq!(
                probe(&raw),
                Ok(LocalModels {
                    server: LocalServer::OpenaiCompat,
                    models: vec!["mlx-community/x".into()]
                })
            );
        }
        assert_eq!(seen.lock().unwrap().len(), 4);
    }

    #[test]
    fn another_kind_of_server_is_unexpected_and_a_closed_port_unreachable() {
        let (base, _) = serve(&[("/api/tags", "200 OK", "<html>"), ("/v1/models", "200 OK", r#"{"ok":true}"#)]);
        assert_eq!(probe(&base), Err(UNEXPECTED));
        let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        assert_eq!(probe(&format!("http://{closed}")), Err(UNREACHABLE));
    }

    #[test]
    fn a_redirect_is_not_followed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (target, seen) = serve(&[("/api/tags", "200 OK", r#"{"models":[{"name":"x"}]}"#)]);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 4096]);
                let _ = write!(
                    stream,
                    "HTTP/1.1 302 Found\r\nLocation: {target}/api/tags\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
            }
        });
        assert_eq!(probe(&base), Err(UNEXPECTED));
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn an_oversized_reply_is_refused() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 4096]);
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
                let _ = stream.write_all(&vec![b' '; MAX_BODY_BYTES + 1]);
            }
        });
        assert_eq!(probe(&base), Err(UNEXPECTED));
    }

    #[test]
    fn model_lists_are_bounded() {
        let entries: Vec<String> = (0..MAX_MODELS + 5).map(|i| format!(r#"{{"id":"m{i}"}}"#)).collect();
        let long = "x".repeat(MAX_MODEL_LEN + 1);
        let body = format!(r#"{{"data":[{{"id":"{long}"}},{}]}}"#, entries.join(","));
        let models = model_names(body.as_bytes(), "data", "id").unwrap();
        assert_eq!(models.len(), MAX_MODELS);
        assert_eq!(models[0], "m0");
    }

    #[test]
    fn providers_are_a_fixed_list_of_https_addresses() {
        for kind in ["anthropic", "openai", "openrouter", "google-gemini"] {
            let provider = provider(kind).unwrap();
            for url in provider.key_check.iter().chain([&provider.models]) {
                assert!(url.starts_with("https://"), "{url}");
            }
        }
        for kind in ["", "tinycloud-hosted", "local-ollama", "https://example.com"] {
            let result = tauri::async_runtime::block_on(probe_provider(kind, "key"));
            assert_eq!(result, Err(INVALID), "{kind}");
        }
    }

    #[test]
    fn a_key_is_sent_only_as_its_own_header() {
        let anthropic = provider("anthropic").unwrap();
        assert_eq!(
            key_headers(&anthropic, " sk-ant ").unwrap()[0],
            ("x-api-key", "sk-ant".to_owned())
        );
        let openai = provider("openai").unwrap();
        assert_eq!(
            key_headers(&openai, "sk").unwrap(),
            [("authorization", "Bearer sk".to_owned())]
        );
        for key in ["", "  ", "a b", "a\r\nx: y", "kéy", &"x".repeat(MAX_KEY_LEN + 1)] {
            assert!(key_headers(&openai, key).is_none(), "{key:?}");
        }
    }

    #[test]
    fn provider_statuses_map_to_fixed_errors() {
        assert_eq!(status_error(200), None);
        for status in [400, 401, 403] {
            assert_eq!(status_error(status), Some(REFUSED));
        }
        for status in [302, 404, 429, 500] {
            assert_eq!(status_error(status), Some(UNEXPECTED));
        }
    }
}
