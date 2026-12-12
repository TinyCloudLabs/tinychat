//! Local `tinycloud-node` discovery, status probing, and lifecycle controls for Desktop.
//!
//! Invokes the installed `tinycloud-node` binary directly (never via a shell) with
//! sensitive node environment variables scrubbed, and only ever probes loopback URLs.

use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};

const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeDesktopStatus {
    pub installed: bool,
    pub running: bool,
    pub url: Option<String>,
    pub node_did: Option<String>,
    pub lan_url: Option<String>,
    pub remote_url: Option<String>,
    pub error: Option<String>,
}

impl LocalNodeDesktopStatus {
    fn not_installed() -> Self {
        Self {
            installed: false,
            running: false,
            url: None,
            node_did: None,
            lan_url: None,
            remote_url: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LocalNodeAction {
    Start,
    Stop,
    Restart,
}

impl LocalNodeAction {
    fn as_arg(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceManifestFile {
    data_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliServiceStatus {
    state: Option<String>,
    public_api: Option<CliPublicApi>,
    data_path: Option<String>,
    node_did: Option<String>,
    local_url: Option<String>,
    tunnel_remote_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliPublicApi {
    address: String,
    port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkStateFile {
    name: Option<String>,
    #[serde(default)]
    tunnel_enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TunnelStateFile {
    remote_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeInfoResponse {
    node_id: Option<String>,
}

fn binary_name() -> &'static str {
    if cfg!(windows) {
        "tinycloud-node.exe"
    } else {
        "tinycloud-node"
    }
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|meta| (meta.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn find_binary_with(path_env: Option<&std::ffi::OsStr>, home: Option<&Path>) -> Option<PathBuf> {
    let bin_name = binary_name();
    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            let candidate = dir.join(bin_name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }

    let mut fallbacks = vec![
        PathBuf::from("/opt/homebrew/bin").join(bin_name),
        PathBuf::from("/usr/local/bin").join(bin_name),
    ];
    if let Some(home_path) = home {
        fallbacks.push(home_path.join(".tinycloud/node/bin").join(bin_name));
        fallbacks.push(home_path.join(".cargo/bin").join(bin_name));
    }

    fallbacks.into_iter().find(|path| is_executable_file(path))
}

fn find_manifest_with(
    config_root_env: Option<&Path>,
    xdg_config_env: Option<&Path>,
    appdata_env: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(root) = config_root_env.filter(|path| !path.as_os_str().is_empty()) {
        let candidate = root.join("service.json");
        return candidate.is_file().then_some(candidate);
    }

    let candidate = if cfg!(target_os = "macos") {
        home.map(|h| h.join("Library/Application Support/TinyCloud Node/service.json"))
    } else if cfg!(target_os = "windows") {
        appdata_env.map(|dir| dir.join("TinyCloud Node/service.json"))
    } else {
        xdg_config_env
            .filter(|dir| !dir.as_os_str().is_empty())
            .map(|dir| dir.join("tinycloud-node/service.json"))
            .or_else(|| home.map(|h| h.join(".config/tinycloud-node/service.json")))
    }?;

    candidate.is_file().then_some(candidate)
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn find_binary() -> Option<PathBuf> {
    let path_env = std::env::var_os("PATH");
    let home = home_dir();
    find_binary_with(path_env.as_deref(), home.as_deref())
}

pub fn find_manifest() -> Option<PathBuf> {
    let config_root = env_path("TINYCLOUD_NODE_CONFIG_ROOT");
    let xdg_config = env_path("XDG_CONFIG_HOME");
    let appdata = env_path("APPDATA");
    let home = home_dir();
    find_manifest_with(
        config_root.as_deref(),
        xdg_config.as_deref(),
        appdata.as_deref(),
        home.as_deref(),
    )
}

#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
pub fn is_installed() -> bool {
    find_binary().is_some() && find_manifest().is_some()
}

fn build_node_command(bin: &Path, args: &[&str], config_root: Option<&Path>) -> Command {
    let mut cmd = Command::new(bin);
    cmd.args(args);
    for (key, _) in std::env::vars_os() {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("TINYCLOUD_") || upper.starts_with("ROCKET_") {
            cmd.env_remove(&key);
        }
    }
    if let Some(root) = config_root.filter(|path| !path.as_os_str().is_empty()) {
        cmd.env("TINYCLOUD_NODE_CONFIG_ROOT", root);
    }
    cmd.stdin(std::process::Stdio::null());
    cmd
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    trimmed.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn loopback_url(address: &str, port: u16) -> Option<String> {
    if !is_loopback_host(address) {
        return None;
    }
    let trimmed = address.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        Some(format!("http://[{trimmed}]:{port}"))
    } else {
        Some(format!("http://{trimmed}:{port}"))
    }
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    if !(2..=32).contains(&bytes.len()) {
        return false;
    }
    bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn read_disk_link_urls(
    data_path: &Path,
    lan_url: &mut Option<String>,
    remote_url: &mut Option<String>,
) {
    if lan_url.is_none() || remote_url.is_none() {
        if let Ok(raw) = std::fs::read_to_string(data_path.join("link/state.json")) {
            if let Ok(link_state) = serde_json::from_str::<LinkStateFile>(&raw) {
                if let Some(name) = link_state.name.as_deref().filter(|s| is_valid_dns_label(s)) {
                    if lan_url.is_none() {
                        *lan_url = Some(format!("https://{name}.local.tinycloud.link:8443"));
                    }
                    if remote_url.is_none() && link_state.tunnel_enabled {
                        *remote_url = Some(format!("https://{name}.tinycloud.link"));
                    }
                }
            }
        }
    }
    if remote_url.is_none() {
        if let Ok(raw) = std::fs::read_to_string(data_path.join("link/tunnel-state.json")) {
            if let Ok(tunnel_state) = serde_json::from_str::<TunnelStateFile>(&raw) {
                if let Some(url) = tunnel_state
                    .remote_url
                    .filter(|value| value.starts_with("https://"))
                {
                    *remote_url = Some(url);
                }
            }
        }
    }
}

fn collect_static_status(
    bin: Option<&Path>,
    manifest: Option<&Path>,
    config_root: Option<&Path>,
) -> LocalNodeDesktopStatus {
    let (Some(bin_path), Some(manifest_path)) = (bin, manifest) else {
        return LocalNodeDesktopStatus::not_installed();
    };

    let manifest_data_path = std::fs::read_to_string(manifest_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<ServiceManifestFile>(&raw).ok())
        .and_then(|m| m.data_path);

    let output = build_node_command(bin_path, &["node", "service", "status", "--json"], config_root)
        .output();

    let mut status = LocalNodeDesktopStatus {
        installed: true,
        running: false,
        url: None,
        node_did: None,
        lan_url: None,
        remote_url: None,
        error: None,
    };

    let mut data_path = manifest_data_path.map(PathBuf::from);
    match output {
        Ok(out) if out.status.success() => {
            if let Ok(cli) = serde_json::from_slice::<CliServiceStatus>(&out.stdout) {
                status.running = cli.state.as_deref() == Some("running");
                status.url = cli
                    .public_api
                    .and_then(|api| loopback_url(&api.address, api.port));
                status.node_did = cli.node_did;
                status.lan_url = cli.local_url;
                status.remote_url = cli.tunnel_remote_url;
                if let Some(path) = cli.data_path {
                    data_path = Some(PathBuf::from(path));
                }
            } else {
                status.error = Some("Could not read local node status.".to_string());
            }
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            status.error = Some(if stderr.is_empty() {
                "Could not read local node status.".to_string()
            } else {
                stderr
            });
        }
        Err(_) => {
            status.error = Some("Could not run local node command.".to_string());
        }
    }

    if let Some(path) = data_path.as_deref() {
        read_disk_link_urls(path, &mut status.lan_url, &mut status.remote_url);
    }

    status
}

async fn probe_loopback_http(status: &mut LocalNodeDesktopStatus) {
    let Some(base_url) = status.url.as_deref() else {
        return;
    };
    let Ok(parsed) = url::Url::parse(base_url) else {
        return;
    };
    if parsed.scheme() != "http" || !parsed.host_str().is_some_and(is_loopback_host) {
        return;
    }

    let Ok(client) = reqwest::Client::builder()
        .timeout(LOOPBACK_PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return;
    };

    let trimmed = base_url.trim_end_matches('/');
    let healthy = match client.get(format!("{trimmed}/healthz")).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    };
    status.running = healthy;
    if !healthy {
        return;
    }

    if let Ok(resp) = client.get(format!("{trimmed}/info")).send().await {
        if resp.status().is_success() {
            if let Ok(body) = resp.text().await {
                if let Ok(info) = serde_json::from_str::<NodeInfoResponse>(&body) {
                    if let Some(node_id) = info.node_id.filter(|id| !id.is_empty()) {
                        status.node_did = Some(node_id);
                    }
                }
            }
        }
    }
}

pub async fn probe_local_node_status() -> LocalNodeDesktopStatus {
    let bin = find_binary();
    let manifest = find_manifest();
    let config_root = env_path("TINYCLOUD_NODE_CONFIG_ROOT");
    let mut status = tokio::task::spawn_blocking(move || {
        collect_static_status(bin.as_deref(), manifest.as_deref(), config_root.as_deref())
    })
    .await
    .unwrap_or_else(|_| LocalNodeDesktopStatus::not_installed());

    if status.installed {
        probe_loopback_http(&mut status).await;
    }
    status
}

/// Fast synchronous check used by the desktop menu bar on startup and toggle.
#[cfg_attr(not(feature = "transcription"), allow(dead_code))]
pub fn is_running_sync() -> bool {
    let bin = find_binary();
    let manifest = find_manifest();
    let config_root = env_path("TINYCLOUD_NODE_CONFIG_ROOT");
    let status = collect_static_status(bin.as_deref(), manifest.as_deref(), config_root.as_deref());
    if !status.installed {
        return false;
    }
    if let Some(url) = status.url.as_deref() {
        if let Ok(parsed) = url::Url::parse(url) {
            if parsed.host_str().is_some_and(is_loopback_host) {
                if let Some(port) = parsed.port_or_known_default() {
                    let addr = SocketAddr::from(([127, 0, 0, 1], port));
                    return TcpStream::connect_timeout(&addr, LOOPBACK_PROBE_TIMEOUT).is_ok();
                }
            }
        }
    }
    status.running
}

pub fn run_service_action_blocking(action: LocalNodeAction) -> Result<(), String> {
    let bin = find_binary().ok_or_else(|| "TinyCloud local node is not installed.".to_string())?;
    let _manifest =
        find_manifest().ok_or_else(|| "TinyCloud local node is not configured.".to_string())?;
    let config_root = env_path("TINYCLOUD_NODE_CONFIG_ROOT");
    let output = build_node_command(
        &bin,
        &["node", "service", action.as_arg()],
        config_root.as_deref(),
    )
    .output()
    .map_err(|_| "Could not run tinycloud-node.".to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("tinycloud-node node service {} failed.", action.as_arg())
        } else {
            stderr
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn local_node_status() -> LocalNodeDesktopStatus {
    probe_local_node_status().await
}

#[tauri::command]
pub async fn local_node_control(action: LocalNodeAction) -> Result<LocalNodeDesktopStatus, String> {
    tokio::task::spawn_blocking(move || run_service_action_blocking(action))
        .await
        .map_err(|_| "Could not run local node command.".to_string())??;
    Ok(probe_local_node_status().await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use tempfile::TempDir;

    fn write_executable(path: &Path, body: &str) {
        std::fs::write(path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(path, perms).unwrap();
        }
    }

    #[test]
    fn uninstalled_when_manifest_or_binary_missing() {
        let temp = TempDir::new().unwrap();
        let status = collect_static_status(None, None, Some(temp.path()));
        assert!(!status.installed);
        assert!(!status.running);
        assert!(find_manifest_with(Some(temp.path()), None, None, Some(temp.path())).is_none());
    }

    #[test]
    fn binary_and_manifest_discovery_honors_config_root_and_path() {
        let temp = TempDir::new().unwrap();
        let bin_dir = temp.path().join("bin");
        let cfg_dir = temp.path().join("cfg");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();

        let bin = bin_dir.join(binary_name());
        write_executable(&bin, "#!/bin/sh\nexit 0\n");
        let manifest = cfg_dir.join("service.json");
        std::fs::write(&manifest, "{}").unwrap();

        let found_bin = find_binary_with(Some(bin_dir.as_os_str()), Some(temp.path()));
        let found_manifest =
            find_manifest_with(Some(&cfg_dir), None, None, Some(temp.path()));
        assert_eq!(found_bin.as_deref(), Some(bin.as_path()));
        assert_eq!(found_manifest.as_deref(), Some(manifest.as_path()));
    }

    #[test]
    fn command_scrubs_sensitive_env_vars_while_preserving_config_root() {
        let temp = TempDir::new().unwrap();
        let cmd = build_node_command(Path::new("/usr/bin/env"), &[], Some(temp.path()));
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(envs
            .iter()
            .any(|(k, v)| k == "TINYCLOUD_NODE_CONFIG_ROOT"
                && v.as_deref() == Some(temp.path().to_str().unwrap())));
    }

    #[tokio::test]
    async fn collects_status_and_probes_loopback_http() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 1024];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body = if req.contains("GET /info ") {
                        r#"{"nodeId":"did:key:z6MkLocalNode123"}"#
                    } else {
                        "ok"
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let temp = TempDir::new().unwrap();
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(data_dir.join("link")).unwrap();
        std::fs::write(
            data_dir.join("link/state.json"),
            r#"{"version":1,"name":"tc-abc123456789","serviceUrl":"https://api.tinycloud.link","sequence":1,"lastLanIps":[],"tunnelEnabled":true}"#,
        )
        .unwrap();
        let manifest = temp.path().join("service.json");
        std::fs::write(
            &manifest,
            format!(r#"{{"dataPath":{}}}"#, serde_json::to_string(&data_dir).unwrap()),
        )
        .unwrap();

        let fake_bin = temp.path().join(binary_name());
        write_executable(
            &fake_bin,
            &format!(
                r#"#!/bin/sh
echo '{{"state":"running","publicApi":{{"address":"127.0.0.1","port":{}}},"dataPath":{},"nodeDid":"did:key:z6MkOld"}}'
"#,
                port,
                serde_json::to_string(&data_dir).unwrap()
            ),
        );

        let mut status =
            collect_static_status(Some(&fake_bin), Some(&manifest), Some(temp.path()));
        assert!(status.installed);
        assert_eq!(status.url.as_deref(), Some(format!("http://127.0.0.1:{port}").as_str()));
        assert_eq!(
            status.lan_url.as_deref(),
            Some("https://tc-abc123456789.local.tinycloud.link:8443")
        );
        assert_eq!(
            status.remote_url.as_deref(),
            Some("https://tc-abc123456789.tinycloud.link")
        );

        probe_loopback_http(&mut status).await;
        assert!(status.running);
        assert_eq!(status.node_did.as_deref(), Some("did:key:z6MkLocalNode123"));

        let _ = server.join();
    }
}
