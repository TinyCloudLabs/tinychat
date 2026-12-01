use std::cmp::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri_plugin_opener::OpenerExt;

const TAG_PREFIX: &str = "exo-desktop@";
const MAX_TAG_LEN: usize = 64;
const USER_AGENT: &str = "TinyCloudOne-Desktop-Updater";
const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/TinyCloudLabs/tinychat/releases/latest";
const RELEASES_LIST_URL: &str =
    "https://api.github.com/repos/TinyCloudLabs/tinychat/releases?per_page=20";
const RELEASE_TAG_URL_PREFIX: &str =
    "https://github.com/TinyCloudLabs/tinychat/releases/tag/";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BODY_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub update_available: bool,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Option<Vec<PreId>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreId {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreId::Numeric(a), PreId::Numeric(b)) => a.cmp(b),
            (PreId::Numeric(_), PreId::Alpha(_)) => Ordering::Less,
            (PreId::Alpha(_), PreId::Numeric(_)) => Ordering::Greater,
            (PreId::Alpha(a), PreId::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => {
                    for (left, right) in a.iter().zip(b.iter()) {
                        let ord = left.cmp(right);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    a.len().cmp(&b.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver(version: &str) -> Result<SemVer, String> {
    let (core, pre_opt) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let mut parts = core.split('.');
    let major_s = parts.next().ok_or_else(|| "Invalid version".to_string())?;
    let minor_s = parts.next().ok_or_else(|| "Invalid version".to_string())?;
    let patch_s = parts.next().ok_or_else(|| "Invalid version".to_string())?;
    if parts.next().is_some() {
        return Err("Invalid version".into());
    }
    let parse_num = |segment: &str| -> Result<u64, String> {
        if segment.is_empty()
            || !segment.bytes().all(|b| b.is_ascii_digit())
            || (segment.len() > 1 && segment.starts_with('0'))
        {
            return Err("Invalid version".into());
        }
        segment.parse::<u64>().map_err(|_| "Invalid version".into())
    };
    let major = parse_num(major_s)?;
    let minor = parse_num(minor_s)?;
    let patch = parse_num(patch_s)?;

    let prerelease = match pre_opt {
        None => None,
        Some(pre) => {
            if pre.is_empty()
                || !pre
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.')
            {
                return Err("Invalid prerelease".into());
            }
            let mut ids = Vec::new();
            for segment in pre.split('.') {
                if segment.is_empty() {
                    return Err("Invalid prerelease".into());
                }
                if segment.bytes().all(|b| b.is_ascii_digit()) {
                    if segment.len() > 1 && segment.starts_with('0') {
                        return Err("Invalid prerelease".into());
                    }
                    let n = segment
                        .parse::<u64>()
                        .map_err(|_| "Invalid prerelease".to_string())?;
                    ids.push(PreId::Numeric(n));
                } else {
                    ids.push(PreId::Alpha(segment.to_string()));
                }
            }
            Some(ids)
        }
    };

    Ok(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

/// Validates `^exo-desktop@[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$` with strict SemVer 2.0 rules and `<= 64` char cap.
pub(crate) fn validate_release_tag(tag: &str) -> Result<&str, String> {
    if tag.len() > MAX_TAG_LEN || tag.contains("..") || tag.contains('/') || tag.contains('\\') {
        return Err("Invalid release tag".into());
    }
    let version = tag
        .strip_prefix(TAG_PREFIX)
        .ok_or_else(|| "Invalid release tag".to_string())?;
    parse_semver(version)?;
    Ok(version)
}

/// Builds the fixed GitHub release URL from a strictly validated desktop release tag.
pub(crate) fn release_url_for_tag(tag: &str) -> Result<String, String> {
    validate_release_tag(tag)?;
    Ok(format!("{RELEASE_TAG_URL_PREFIX}{tag}"))
}

pub(crate) fn is_beta_channel(version: &str) -> bool {
    version.contains("-beta.")
}

pub(crate) fn releases_endpoint(current_version: &str) -> &'static str {
    if is_beta_channel(current_version) {
        RELEASES_LIST_URL
    } else {
        RELEASES_LATEST_URL
    }
}

pub(crate) fn compare_versions(current: &str, latest: &str) -> Result<Ordering, String> {
    let cur = parse_semver(current)?;
    let lat = parse_semver(latest)?;
    Ok(lat.cmp(&cur))
}

pub(crate) fn parse_release_response(
    current_version: &str,
    beta: bool,
    body: &[u8],
) -> Result<UpdateCheckResult, String> {
    let tag = if beta {
        let releases: Vec<GithubRelease> =
            serde_json::from_slice(body).map_err(|_| "Could not read release feed".to_string())?;
        releases
            .into_iter()
            .find(|release| !release.draft && validate_release_tag(&release.tag_name).is_ok())
            .map(|release| release.tag_name)
            .ok_or_else(|| "No desktop release found".to_string())?
    } else {
        let release: GithubRelease =
            serde_json::from_slice(body).map_err(|_| "Could not read release feed".to_string())?;
        if release.draft || release.prerelease {
            return Err("No published desktop release found".into());
        }
        validate_release_tag(&release.tag_name)?;
        release.tag_name
    };

    let latest_version = validate_release_tag(&tag)?.to_string();
    let update_available = compare_versions(current_version, &latest_version)? == Ordering::Greater;
    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version,
        tag,
        update_available,
    })
}

async fn read_bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length() {
        if len > MAX_BODY_BYTES as u64 {
            return Err("Release response exceeded size limit".into());
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read release response".to_string())?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_BODY_BYTES {
            return Err("Release response exceeded size limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn check_desktop_update(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let beta = is_beta_channel(&current_version);
    let url = releases_endpoint(&current_version);

    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|_| "Could not initialize update client".to_string())?;

    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "Could not reach release server".to_string())?;

    if !response.status().is_success() {
        return Err("Update check failed".into());
    }

    let body = read_bounded_body(response).await?;
    parse_release_response(&current_version, beta, &body)
}

/// Opens the GitHub release page for a strictly validated desktop release tag.
#[tauri::command]
pub fn open_desktop_release(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    let url = release_url_for_tag(&tag)?;
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|_| "Could not open the system browser".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_ordering_handles_stable_and_prerelease() {
        assert_eq!(
            compare_versions("0.23.7-beta.0", "0.23.7").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.23.7-beta.2", "0.23.7-beta.10").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.23.7", "0.23.7").unwrap(),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("0.24.0", "0.23.9").unwrap(),
            Ordering::Less
        );
        assert_eq!(
            compare_versions("0.23.7-beta.1", "0.23.7-beta.1.1").unwrap(),
            Ordering::Greater
        );
    }

    #[test]
    fn release_tag_validation_is_strict() {
        assert_eq!(validate_release_tag("exo-desktop@0.23.7").unwrap(), "0.23.7");
        assert_eq!(
            validate_release_tag("exo-desktop@0.23.7-beta.12").unwrap(),
            "0.23.7-beta.12"
        );
        for bad in [
            "0.23.7",
            "@tinychat/frontend@0.23.7",
            "exo-desktop@0.23",
            "exo-desktop@01.23.7",
            "exo-desktop@0.23.7-beta.01",
            "exo-desktop@0.23.7-beta..1",
            "exo-desktop@0.23.7/../../evil",
            "exo-desktop@0.23.7?redirect=1",
            "exo-desktop@0.23.7#frag",
            "https://example.com/release",
            "exo-desktop@0.23.7-",
            &format!("exo-desktop@0.23.7-beta.{}", "a".repeat(60)),
        ] {
            assert!(validate_release_tag(bad).is_err(), "should reject {bad}");
            assert!(release_url_for_tag(bad).is_err(), "should reject URL for {bad}");
        }
    }

    #[test]
    fn release_url_is_constructed_only_from_validated_tag() {
        assert_eq!(
            release_url_for_tag("exo-desktop@0.23.7-beta.4").unwrap(),
            "https://github.com/TinyCloudLabs/tinychat/releases/tag/exo-desktop@0.23.7-beta.4"
        );
    }

    #[test]
    fn channel_routing_selects_expected_endpoint() {
        assert_eq!(releases_endpoint("0.23.7-beta.0"), RELEASES_LIST_URL);
        assert_eq!(releases_endpoint("0.23.7"), RELEASES_LATEST_URL);
    }

    #[test]
    fn parses_beta_list_skipping_drafts_and_non_desktop_tags() {
        let json = br#"[
            {"tag_name": "exo-desktop@0.23.8-beta.0", "draft": true},
            {"tag_name": "@tinychat/frontend@0.23.8-beta.1", "draft": false},
            {"tag_name": "exo-desktop@0.23.7-beta.10", "draft": false},
            {"tag_name": "exo-desktop@0.23.7-beta.2", "draft": false}
        ]"#;
        let result = parse_release_response("0.23.7-beta.2", true, json).unwrap();
        assert_eq!(
            result,
            UpdateCheckResult {
                current_version: "0.23.7-beta.2".into(),
                latest_version: "0.23.7-beta.10".into(),
                tag: "exo-desktop@0.23.7-beta.10".into(),
                update_available: true,
            }
        );
    }

    #[test]
    fn parses_stable_latest_release() {
        let json = br#"{"tag_name": "exo-desktop@0.23.7", "draft": false, "prerelease": false, "html_url": "https://evil.example/hijack"}"#;
        let same = parse_release_response("0.23.7", false, json).unwrap();
        assert!(!same.update_available);
        let newer = parse_release_response("0.23.6", false, json).unwrap();
        assert!(newer.update_available);
        let prerelease = br#"{"tag_name": "exo-desktop@0.23.8-beta.0", "draft": false, "prerelease": true}"#;
        assert!(parse_release_response("0.23.7", false, prerelease).is_err());
    }
}
