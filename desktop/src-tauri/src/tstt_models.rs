//! Local `tstt` models on desktop: pinned `.tstt` `q8` artifacts, hardware eligibility,
//! pinned-host downloader, storage headroom check, and SHA-256 integrity verification.
//!
//! All three desktop downloadable models run in-process through `tstt-engine` on macOS 14.2+
//! (Apple Silicon and Intel) and Linux:
//! - `cohere-transcribe-2.0` (2B, `>= 12 GiB` RAM)
//! - `cohere-transcribe-2.0-nano` (Nano, all eligible desktops)
//! - `parakeet-tdt-110m-en` (Parakeet 110M English, all eligible desktops)
//!
//! Each model is stored as `<global_base>/models/tstt/<model id>/<filename>`.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

pub const TWO_B_ID: &str = "cohere-transcribe-2.0";
pub const NANO_ID: &str = "cohere-transcribe-2.0-nano";
pub const PARAKEET_110M_ID: &str = "parakeet-tdt-110m-en";

pub const TWO_B_MIN_MEMORY_BYTES: u64 = 12 * 1024 * 1024 * 1024;
pub const MIN_TSTT_MACOS_VERSION: (u32, u32) = (14, 2);
pub const TSTT_MODELS_HOST: &str = "tinycloud-models.sam-335.workers.dev";
pub const TSTT_MODELS_ORIGIN: &str = "https://tinycloud-models.sam-335.workers.dev";

const MAX_REDIRECTS: usize = 5;
const DOWNLOAD_ATTEMPTS: usize = 3;
const COPY_BUFFER: usize = 1 << 20;
const STORAGE_HEADROOM_RESERVE_BYTES: u64 = 500 * 1024 * 1024;
const CORRUPT_DOWNLOAD_ERROR: &str = "The download was incomplete or corrupted. Try again.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelFile {
    pub name: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ModelSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub repo: &'static str,
    pub revision: &'static str,
    pub base_url: &'static str,
    /// Total download size across all files in bytes.
    pub total_bytes: u64,
    /// 0 when any eligible desktop runs it.
    pub min_memory_bytes: u64,
    pub files: &'static [ModelFile],
}

const TWO_B_FILES: [ModelFile; 1] = [ModelFile {
    name: "cohere_2b.q8.tstt",
    bytes: 2_146_686_844,
    sha256: "b209e03665cf6bbe3451945778721e4a817636b5500727cae1a37786f4bb94e7",
}];

const NANO_FILES: [ModelFile; 1] = [ModelFile {
    name: "cohere_nano.q8.tstt",
    bytes: 445_565_308,
    sha256: "f0a4de440b240bf4703122749826814f3f21194d1568dac0f14887fcc48762fe",
}];

const PARAKEET_110M_FILES: [ModelFile; 1] = [ModelFile {
    name: "accurate.q8.tstt",
    bytes: 116_518_407,
    sha256: "2a817b96d9c9e134d413fbab0d6815bc95dd320a9bafb75f8d03434f04bfbc70",
}];

pub static TWO_B: ModelSpec = ModelSpec {
    id: TWO_B_ID,
    label: "Cohere Transcribe 2.0",
    repo: "CohereLabs/cohere-transcribe-2.0",
    revision: "e7a14c47621a0b2f905fe22e42f601ac0e218201",
    base_url: "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0/v1",
    total_bytes: 2_146_686_844,
    min_memory_bytes: TWO_B_MIN_MEMORY_BYTES,
    files: &TWO_B_FILES,
};

pub static NANO: ModelSpec = ModelSpec {
    id: NANO_ID,
    label: "Cohere Transcribe 2.0 Nano",
    repo: "CohereLabs/cohere-transcribe-2.0-nano",
    revision: "d99838e261282b5198596c33d7a106ca66230ff0",
    base_url: "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1",
    total_bytes: 445_565_308,
    min_memory_bytes: 0,
    files: &NANO_FILES,
};

pub static PARAKEET_110M: ModelSpec = ModelSpec {
    id: PARAKEET_110M_ID,
    label: "Parakeet TDT 110M (English)",
    repo: "nvidia/parakeet-tdt_ctc-110m",
    revision: "431a349f3051ab85c22b9b7a2741b5fe77065665",
    base_url: "https://tinycloud-models.sam-335.workers.dev/parakeet-tdt-110m/v1",
    total_bytes: 116_518_407,
    min_memory_bytes: 0,
    files: &PARAKEET_110M_FILES,
};

/// Ordered desktop `tstt` catalog: 2B (highest accuracy, `>= 12 GiB`), Nano (fast multilingual),
/// Parakeet 110M (fastest English).
pub static ALL_SPECS: [&ModelSpec; 3] = [&TWO_B, &NANO, &PARAKEET_110M];

pub fn spec(id: &str) -> Option<&'static ModelSpec> {
    ALL_SPECS.into_iter().find(|spec| spec.id == id)
}

pub fn is_tstt_model(id: &str) -> bool {
    spec(id).is_some()
}

// --- Which hosts ---------------------------------------------------------------------------

/// Hardware traits used to clamp ineligible desktop models upfront.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Host {
    pub is_macos: bool,
    pub is_linux: bool,
    pub macos_version: Option<(u32, u32)>,
    pub memory_bytes: Option<u64>,
}

/// Checks OS version and memory threshold. Every `tstt` model runs in-process on macOS 14.2+
/// (Apple Silicon and Intel) and Linux.
pub fn eligible(spec: &ModelSpec, host: Host) -> bool {
    let mem_ok = spec.min_memory_bytes == 0
        || host
            .memory_bytes
            .is_some_and(|bytes| bytes >= spec.min_memory_bytes);
    if !mem_ok {
        return false;
    }
    host.is_linux
        || (host.is_macos
            && host
                .macos_version
                .is_some_and(|version| version >= MIN_TSTT_MACOS_VERSION))
}

/// `"14.2.1"` → `(14, 2)`, `"15"` → `(15, 0)`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn parse_macos_version(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = match parts.next() {
        Some(part) => part.parse().ok()?,
        None => 0,
    };
    Some((major, minor))
}

/// Parses `MemTotal: <KiB> kB` from Linux `/proc/meminfo`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_linux_meminfo(contents: &str) -> Option<u64> {
    for line in contents.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kib: u64 = rest.split_whitespace().next()?.parse().ok()?;
            return kib.checked_mul(1024);
        }
    }
    None
}

pub fn current_host() -> Host {
    #[cfg(target_os = "macos")]
    {
        Host {
            is_macos: true,
            is_linux: false,
            macos_version: sysctl::string("kern.osproductversion")
                .as_deref()
                .and_then(parse_macos_version),
            memory_bytes: sysctl::u64("hw.memsize"),
        }
    }
    #[cfg(target_os = "linux")]
    {
        Host {
            is_macos: false,
            is_linux: true,
            macos_version: None,
            memory_bytes: std::fs::read_to_string("/proc/meminfo")
                .ok()
                .as_deref()
                .and_then(parse_linux_meminfo),
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Host {
            is_macos: false,
            is_linux: false,
            macos_version: None,
            memory_bytes: None,
        }
    }
}

#[cfg(target_os = "macos")]
mod sysctl {
    use std::ffi::{c_char, c_int, c_void, CString};

    extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
    }

    pub fn string(name: &str) -> Option<String> {
        let name = CString::new(name).ok()?;
        let mut len = 0usize;
        // SAFETY: a size query (null old pointer) on a NUL-terminated name.
        if unsafe {
            sysctlbyname(
                name.as_ptr(),
                std::ptr::null_mut(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        } != 0
            || len == 0
            || len > 256
        {
            return None;
        }
        let mut buffer = vec![0u8; len];
        // SAFETY: `buffer` holds `len` writable bytes, as `len` says.
        if unsafe {
            sysctlbyname(
                name.as_ptr(),
                buffer.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return None;
        }
        buffer.truncate(len);
        let end = buffer.iter().position(|&b| b == 0).unwrap_or(buffer.len());
        String::from_utf8(buffer[..end].to_vec()).ok()
    }

    pub fn u64(name: &str) -> Option<u64> {
        let name = CString::new(name).ok()?;
        let mut value = 0u64;
        let mut len = std::mem::size_of::<u64>();
        // SAFETY: `value` is a writable u64 and `len` its size.
        let status = unsafe {
            sysctlbyname(
                name.as_ptr(),
                (&mut value as *mut u64).cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        (status == 0 && len == std::mem::size_of::<u64>()).then_some(value)
    }
}

// --- Files on disk ------------------------------------------------------------------------

pub fn model_dir(root: &Path, spec: &ModelSpec) -> PathBuf {
    root.join(spec.id)
}

fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
}

fn regular_file_len(path: &Path) -> Option<u64> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    (meta.is_file() && !meta.file_type().is_symlink()).then_some(meta.len())
}

/// Every file present as a regular file of its exact pinned size (no hashing): used by `models_list`.
pub fn is_present(dir: &Path, spec: &ModelSpec) -> bool {
    real_dir(dir)
        && spec
            .files
            .iter()
            .all(|file| regular_file_len(&dir.join(file.name)) == Some(file.bytes))
}

/// Hex SHA-256 of a file, or `None` once `cancelled`.
fn sha256_file(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<Option<String>, String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Opening {}: {e}", file_label(path)))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; COPY_BUFFER];
    loop {
        if cancelled() {
            return Ok(None);
        }
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("Reading {}: {e}", file_label(path)))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Some(hex::encode(hasher.finalize())))
}

fn file_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Re-checks every file before a transcription: regular files (no symlinks), exact byte size,
/// and exact SHA-256 digest of the pinned artifact. Removes the corrupt model directory on any
/// size, file-type, or digest mismatch so the user can download a clean copy without looping.
pub fn verify_model_integrity(dir: &Path, spec: &ModelSpec) -> Result<(), String> {
    verify_model_integrity_unless(dir, spec, &|| false).map(|_| ())
}

/// `verify_model_integrity` that stops early once `cancelled`, leaving the files in place.
/// Returns whether the check ran to the end.
pub fn verify_model_integrity_unless(
    dir: &Path,
    spec: &ModelSpec,
    cancelled: &dyn Fn() -> bool,
) -> Result<bool, String> {
    if !real_dir(dir) {
        if std::fs::symlink_metadata(dir).is_ok() {
            let _ = remove_entry(dir);
        }
        return Err(format!("{} is not downloaded. Download the model again.", spec.label));
    }
    for file in spec.files {
        let path = dir.join(file.name);
        match regular_file_len(&path) {
            Some(len) if len == file.bytes => {}
            Some(len) => {
                tracing::warn!(
                    target: "exo_dev::whisper",
                    model = spec.id,
                    file = file.name,
                    expected_bytes = file.bytes,
                    actual_bytes = len,
                    "tstt model file has the wrong size; removing corrupt model directory"
                );
                let _ = remove_entry(dir);
                return Err(CORRUPT_DOWNLOAD_ERROR.into());
            }
            None => {
                tracing::warn!(
                    target: "exo_dev::whisper",
                    model = spec.id,
                    file = file.name,
                    "tstt model file is missing or not a regular file; removing corrupt model directory"
                );
                let _ = remove_entry(dir);
                return Err(CORRUPT_DOWNLOAD_ERROR.into());
            }
        }
        let Some(actual) = sha256_file(&path, cancelled)? else {
            return Ok(false);
        };
        if actual != file.sha256 {
            tracing::warn!(
                target: "exo_dev::whisper",
                model = spec.id,
                file = file.name,
                expected_sha256 = file.sha256,
                actual_sha256 = %actual,
                "tstt model file does not match its pinned SHA-256; removing corrupt model directory"
            );
            let _ = remove_entry(dir);
            return Err(CORRUPT_DOWNLOAD_ERROR.into());
        }
    }
    Ok(true)
}

#[cfg(unix)]
type FileStamp = (u64, u64, u64, (i64, i64), (i64, i64));
#[cfg(not(unix))]
type FileStamp = (u64, Option<std::time::SystemTime>);

#[cfg(unix)]
fn file_stamp(meta: &std::fs::Metadata) -> FileStamp {
    use std::os::unix::fs::MetadataExt;
    (
        meta.dev(),
        meta.ino(),
        meta.size(),
        (meta.mtime(), meta.mtime_nsec()),
        (meta.ctime(), meta.ctime_nsec()),
    )
}

#[cfg(not(unix))]
fn file_stamp(meta: &std::fs::Metadata) -> FileStamp {
    (meta.len(), meta.modified().ok())
}

/// Identifies the exact files of a downloaded model, so a model already verified and loaded from
/// them needs no second check. Any write or replacement changes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelFingerprint {
    id: &'static str,
    files: Vec<(PathBuf, FileStamp)>,
}

/// Returns `None` when a file is missing or is not a regular file.
pub fn fingerprint(dir: &Path, spec: &ModelSpec) -> Option<ModelFingerprint> {
    if !real_dir(dir) {
        return None;
    }
    let files = spec
        .files
        .iter()
        .map(|file| {
            let path = dir.join(file.name);
            let meta = std::fs::symlink_metadata(&path).ok()?;
            meta.is_file().then(|| (path, file_stamp(&meta)))
        })
        .collect::<Option<Vec<_>>>()?;
    Some(ModelFingerprint { id: spec.id, files })
}

/// Checks presence and full SHA-256 integrity before short-circuiting a download.
/// Evicts the model directory if a same-size corrupted or tampered file is on disk.
pub fn is_present_and_verified(dir: &Path, spec: &ModelSpec) -> bool {
    is_present(dir, spec) && verify_model_integrity(dir, spec).is_ok()
}

/// Required free disk space before starting a download: `2 * total_bytes + 500 MB`.
pub fn required_free_bytes(spec: &ModelSpec) -> u64 {
    spec.total_bytes
        .saturating_mul(2)
        .saturating_add(STORAGE_HEADROOM_RESERVE_BYTES)
}

#[cfg(unix)]
fn check_storage_headroom(root: &Path, spec: &ModelSpec) -> Result<(), String> {
    let stat = match rustix::fs::statvfs(root) {
        Ok(stat) => stat,
        Err(error) => {
            tracing::warn!(
                target: "exo_dev::whisper",
                model = spec.id,
                error = %error,
                "could not query free disk space before tstt download; continuing"
            );
            return Ok(());
        }
    };
    let available = u64::from(stat.f_bavail).saturating_mul(u64::from(stat.f_frsize));
    let required = required_free_bytes(spec);
    if available < required {
        let needed_mb = required.div_ceil(1_000_000);
        return Err(format!(
            "Not enough free disk space to download {} (need about {needed_mb} MB free)",
            spec.label
        ));
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_storage_headroom(_root: &Path, _spec: &ModelSpec) -> Result<(), String> {
    Ok(())
}

// --- Download -----------------------------------------------------------------------------

/// Pinned TinyCloud models host only, over HTTPS, within five redirects.
pub fn allowed_url(url: &reqwest::Url, redirects: usize) -> Result<(), &'static str> {
    if redirects > MAX_REDIRECTS {
        return Err("too many redirects");
    }
    if url.scheme() != "https" {
        return Err("a download URL is not HTTPS");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("a download URL carries credentials");
    }
    let host = url
        .host_str()
        .ok_or("a download URL has no host")?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host == TSTT_MODELS_HOST {
        Ok(())
    } else {
        Err("a download redirected to an untrusted host")
    }
}

pub fn file_url(spec: &ModelSpec, file: &ModelFile) -> String {
    format!("{}/{}", spec.base_url, file.name)
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .referer(false)
        .user_agent("TinyCloud-One")
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(
            |attempt| match allowed_url(attempt.url(), attempt.previous().len()) {
                Ok(()) => attempt.follow(),
                Err(reason) => attempt.error(reason),
            },
        ))
        .build()
        .map_err(|e| format!("Download client: {e}"))
}

#[cfg(unix)]
fn create_private_dir(path: &Path, recursive: bool) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(recursive)
        .mode(0o700)
        .create(path)
}

#[cfg(not(unix))]
fn create_private_dir(path: &Path, recursive: bool) -> std::io::Result<()> {
    std::fs::DirBuilder::new().recursive(recursive).create(path)
}

fn create_private_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn remove_entry(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
            std::fs::remove_dir_all(path)
        }
        Ok(_) => std::fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn staging_prefix(spec: &ModelSpec) -> String {
    format!("{}.staging.", spec.id)
}

/// Removes `<id>.staging.*` left by an interrupted download of this model.
pub fn clean_stale_staging(root: &Path, spec: &ModelSpec) -> std::io::Result<()> {
    let prefix = staging_prefix(spec);
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            remove_entry(&entry.path())?;
        }
    }
    Ok(())
}

/// `<global_base>/models/tstt`, created `0700`; refused if it is a symlink.
pub fn prepare_root(root: &Path) -> Result<(), String> {
    create_private_dir(root, true).map_err(|e| format!("Creating the models folder: {e}"))?;
    if !real_dir(root) {
        return Err("The local models folder is not a directory".into());
    }
    Ok(())
}

/// Streams one file into `path`: at most `file.bytes` bytes, hashed as they arrive.
async fn fetch_file(
    client: &reqwest::Client,
    spec: &ModelSpec,
    file: &ModelFile,
    path: &Path,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<(), String> {
    let url = file_url(spec, file);
    let url = reqwest::Url::parse(&url).map_err(|e| format!("{}: {e}", file.name))?;
    allowed_url(&url, 0).map_err(|e| e.to_string())?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Downloading {}: {}", file.name, e.without_url()))?;
    if !response.status().is_success() {
        return Err(format!(
            "Downloading {}: HTTP {}",
            file.name,
            response.status().as_u16()
        ));
    }
    allowed_url(response.url(), 0).map_err(|e| e.to_string())?;
    if let Some(length) = response.content_length() {
        if length != file.bytes {
            tracing::warn!(
                target: "exo_dev::whisper",
                model = spec.id,
                file = file.name,
                expected_bytes = file.bytes,
                content_length = length,
                "tstt download content-length does not match pinned size"
            );
            return Err(CORRUPT_DOWNLOAD_ERROR.into());
        }
    }
    let _ = remove_entry(path);
    let mut out = std::io::BufWriter::with_capacity(
        COPY_BUFFER,
        create_private_file(path).map_err(|e| format!("Creating {}: {e}", file.name))?,
    );
    let mut hasher = Sha256::new();
    let mut written: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Downloading {}: {}", file.name, e.without_url()))?
    {
        let next = written + chunk.len() as u64;
        if next > file.bytes {
            tracing::warn!(
                target: "exo_dev::whisper",
                model = spec.id,
                file = file.name,
                expected_bytes = file.bytes,
                received_bytes = next,
                "tstt download exceeded pinned size"
            );
            return Err(CORRUPT_DOWNLOAD_ERROR.into());
        }
        hasher.update(&chunk);
        out.write_all(&chunk)
            .map_err(|e| format!("Writing {}: {e}", file.name))?;
        written = next;
        progress(written);
    }
    let out = out
        .into_inner()
        .map_err(|e| format!("Writing {}: {}", file.name, e.error()))?;
    out.sync_all()
        .map_err(|e| format!("Writing {}: {e}", file.name))?;
    if written != file.bytes {
        tracing::warn!(
            target: "exo_dev::whisper",
            model = spec.id,
            file = file.name,
            expected_bytes = file.bytes,
            written_bytes = written,
            "tstt download was smaller than pinned size"
        );
        return Err(CORRUPT_DOWNLOAD_ERROR.into());
    }
    let actual_sha256 = hex::encode(hasher.finalize());
    if actual_sha256 != file.sha256 {
        tracing::warn!(
            target: "exo_dev::whisper",
            model = spec.id,
            file = file.name,
            expected_sha256 = file.sha256,
            actual_sha256 = %actual_sha256,
            "tstt download SHA-256 mismatch"
        );
        return Err(CORRUPT_DOWNLOAD_ERROR.into());
    }
    if regular_file_len(path) != Some(file.bytes) {
        tracing::warn!(
            target: "exo_dev::whisper",
            model = spec.id,
            file = file.name,
            "tstt downloaded file is not a regular file"
        );
        return Err(CORRUPT_DOWNLOAD_ERROR.into());
    }
    Ok(())
}

/// Downloads the model into a private staging folder, checks size and SHA-256, and renames
/// the folder into place. `progress` receives the fraction of all bytes.
pub async fn download(
    spec: &'static ModelSpec,
    root: &Path,
    progress: impl Fn(f32) + Send + Sync,
) -> Result<PathBuf, String> {
    prepare_root(root)?;
    check_storage_headroom(root, spec)?;
    clean_stale_staging(root, spec).map_err(|e| format!("Removing an earlier download: {e}"))?;
    let staging = root.join(format!("{}{}", staging_prefix(spec), uuid::Uuid::new_v4()));
    create_private_dir(&staging, false)
        .map_err(|e| format!("Creating the download folder: {e}"))?;
    let result = download_into(spec, &staging, &progress).await;
    let result = match result {
        Ok(()) => install(root, spec, &staging),
        Err(error) => Err(error),
    };
    if result.is_err() {
        let _ = remove_entry(&staging);
    }
    result
}

async fn download_into(
    spec: &'static ModelSpec,
    staging: &Path,
    progress: &(dyn Fn(f32) + Send + Sync),
) -> Result<(), String> {
    let client = client()?;
    let mut done: u64 = 0;
    progress(0.0);
    for file in spec.files {
        let path = staging.join(file.name);
        let mut last_error = String::new();
        for _ in 0..DOWNLOAD_ATTEMPTS {
            let base = done;
            let report = |written: u64| {
                progress(((base + written) as f64 / spec.total_bytes as f64).clamp(0.0, 1.0) as f32)
            };
            match fetch_file(&client, spec, file, &path, &report).await {
                Ok(()) => {
                    last_error.clear();
                    break;
                }
                Err(error) => {
                    last_error = error;
                    let _ = remove_entry(&path);
                }
            }
        }
        if !last_error.is_empty() {
            return Err(last_error);
        }
        done += file.bytes;
    }
    Ok(())
}

/// Checks the staging folder holds only the expected files and renames it to `<root>/<id>`.
fn install(root: &Path, spec: &ModelSpec, staging: &Path) -> Result<PathBuf, String> {
    if !is_present(staging, spec) {
        tracing::warn!(
            target: "exo_dev::whisper",
            model = spec.id,
            "tstt staging folder incomplete before install"
        );
        return Err(CORRUPT_DOWNLOAD_ERROR.into());
    }
    let names: Vec<String> = std::fs::read_dir(staging)
        .map_err(|e| format!("Reading the download folder: {e}"))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    if names.len() != spec.files.len() {
        return Err("The download folder holds unexpected files".into());
    }
    let target = model_dir(root, spec);
    if std::fs::symlink_metadata(&target).is_ok() {
        let aside = root.join(format!("{}{}", staging_prefix(spec), uuid::Uuid::new_v4()));
        std::fs::rename(&target, &aside).map_err(|e| format!("Replacing the earlier copy: {e}"))?;
        let _ = remove_entry(&aside);
    }
    std::fs::rename(staging, &target).map_err(|e| format!("Installing {}: {e}", spec.label))?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * 1024 * 1024;

    fn macos_host(major: u32, minor: u32, memory: u64) -> Host {
        Host {
            is_macos: true,
            is_linux: false,
            macos_version: Some((major, minor)),
            memory_bytes: Some(memory),
        }
    }

    fn linux_host(memory: Option<u64>) -> Host {
        Host {
            is_macos: false,
            is_linux: true,
            macos_version: None,
            memory_bytes: memory,
        }
    }

    #[test]
    fn manifests_are_pinned_and_valid() {
        for spec in ALL_SPECS {
            assert_eq!(
                spec.files.iter().map(|f| f.bytes).sum::<u64>(),
                spec.total_bytes,
                "{}",
                spec.id
            );
            assert_eq!(spec.files.len(), 1, "{}", spec.id);
            for file in spec.files {
                assert_eq!(file.sha256.len(), 64);
                assert!(file
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
            }
            assert_eq!(spec.revision.len(), 40);
            assert!(
                spec.base_url.starts_with(TSTT_MODELS_ORIGIN),
                "{}",
                spec.id
            );
        }
        assert_eq!(TWO_B.files[0].name, "cohere_2b.q8.tstt");
        assert_eq!(TWO_B.total_bytes, 2_146_686_844);
        assert_eq!(TWO_B_MIN_MEMORY_BYTES, 12_884_901_888);
        assert_eq!(NANO.files[0].name, "cohere_nano.q8.tstt");
        assert_eq!(NANO.total_bytes, 445_565_308);
        assert_eq!(PARAKEET_110M.files[0].name, "accurate.q8.tstt");
        assert_eq!(PARAKEET_110M.total_bytes, 116_518_407);
        assert_eq!(spec(TWO_B_ID), Some(&TWO_B));
        assert_eq!(spec(NANO_ID), Some(&NANO));
        assert_eq!(spec(PARAKEET_110M_ID), Some(&PARAKEET_110M));
        assert_eq!(spec("QuantizedTinyEn"), None);
        assert_eq!(spec("soniqo-parakeet-batch"), None);
        assert_eq!(
            file_url(&TWO_B, &TWO_B.files[0]),
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0/v1/cohere_2b.q8.tstt"
        );
        assert_eq!(
            file_url(&NANO, &NANO.files[0]),
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt"
        );
        assert_eq!(
            file_url(&PARAKEET_110M, &PARAKEET_110M.files[0]),
            "https://tinycloud-models.sam-335.workers.dev/parakeet-tdt-110m/v1/accurate.q8.tstt"
        );
    }

    #[test]
    fn nano_and_parakeet_run_on_macos_14_2_plus_and_linux() {
        for model in [&NANO, &PARAKEET_110M] {
            for memory in [8 * GIB, 12 * GIB, 16 * GIB] {
                assert!(!eligible(model, macos_host(14, 1, memory)), "macOS 14.1");
                assert!(eligible(model, macos_host(14, 2, memory)), "macOS 14.2");
                assert!(eligible(model, macos_host(15, 0, memory)), "macOS 15");
                assert!(eligible(model, macos_host(26, 0, memory)), "macOS 26");
            }
            assert!(eligible(model, linux_host(None)), "Linux unknown memory");
            assert!(eligible(model, linux_host(Some(8 * GIB))), "Linux 8 GiB");
            let unknown_macos = Host {
                macos_version: None,
                ..macos_host(15, 0, 16 * GIB)
            };
            assert!(!eligible(model, unknown_macos));
        }
    }

    #[test]
    fn two_b_requires_12_gib_on_macos_14_2_plus_and_linux() {
        assert!(!eligible(&TWO_B, macos_host(14, 2, 8 * GIB)), "8 GiB Mac");
        assert!(
            !eligible(&TWO_B, macos_host(26, 0, 12 * GIB - 1)),
            "just under 12 GiB"
        );
        assert!(eligible(&TWO_B, macos_host(14, 2, 12 * GIB)), "12 GiB macOS 14.2");
        assert!(eligible(&TWO_B, macos_host(26, 0, 16 * GIB)), "16 GiB macOS 26");
        assert!(!eligible(&TWO_B, macos_host(14, 1, 16 * GIB)), "macOS 14.1");
        assert!(!eligible(&TWO_B, linux_host(None)), "Linux unknown memory");
        assert!(!eligible(&TWO_B, linux_host(Some(8 * GIB))), "Linux 8 GiB");
        assert!(eligible(&TWO_B, linux_host(Some(12 * GIB))), "Linux 12 GiB");
        let unknown_memory = Host {
            memory_bytes: None,
            ..macos_host(15, 0, 0)
        };
        assert!(!eligible(&TWO_B, unknown_memory));
        assert!(eligible(&NANO, unknown_memory));
        assert!(eligible(&PARAKEET_110M, unknown_memory));
    }

    #[test]
    fn macos_versions_and_linux_meminfo_parse_cleanly() {
        assert_eq!(parse_macos_version("14.2"), Some((14, 2)));
        assert_eq!(parse_macos_version("14.7.1"), Some((14, 7)));
        assert_eq!(parse_macos_version("26"), Some((26, 0)));
        assert_eq!(parse_macos_version(""), None);
        assert_eq!(parse_macos_version("x.1"), None);

        let meminfo = "MemTotal:       16384000 kB\nMemFree:         4000000 kB\n";
        assert_eq!(parse_linux_meminfo(meminfo), Some(16_384_000 * 1024));
        assert_eq!(parse_linux_meminfo("MemFree: 1000 kB\n"), None);
    }

    #[test]
    fn downloads_stay_on_the_pinned_models_host_over_https() {
        let url = |s: &str| reqwest::Url::parse(s).unwrap();
        for ok in [
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0/v1/cohere_2b.q8.tstt",
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt",
            "https://tinycloud-models.sam-335.workers.dev/parakeet-tdt-110m/v1/accurate.q8.tstt",
        ] {
            assert_eq!(allowed_url(&url(ok), 0), Ok(()), "{ok}");
        }
        for bad in [
            "http://tinycloud-models.sam-335.workers.dev/x",
            "https://huggingface.co/x/resolve/r/config.json",
            "https://other.workers.dev/x",
            "https://sub.tinycloud-models.sam-335.workers.dev/x",
            "https://user:pw@tinycloud-models.sam-335.workers.dev/x",
            "ftp://tinycloud-models.sam-335.workers.dev/x",
        ] {
            assert!(allowed_url(&url(bad), 0).is_err(), "{bad}");
        }
        assert!(allowed_url(
            &url("https://tinycloud-models.sam-335.workers.dev/x"),
            5
        )
        .is_ok());
        assert!(allowed_url(
            &url("https://tinycloud-models.sam-335.workers.dev/x"),
            6
        )
        .is_err());
    }

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("exo-tstt-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    const SMALL_FILES: [ModelFile; 1] = [ModelFile {
        // sha256 of "hello"
        name: "model.q8.tstt",
        bytes: 5,
        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    }];

    static SMALL: ModelSpec = ModelSpec {
        id: "tstt-test",
        label: "tstt test",
        repo: "r/x",
        revision: "0000000000000000000000000000000000000000",
        base_url: "https://tinycloud-models.sam-335.workers.dev/test/v1",
        total_bytes: 5,
        min_memory_bytes: 0,
        files: &SMALL_FILES,
    };

    fn write_small(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("model.q8.tstt"), "hello").unwrap();
    }

    #[test]
    fn integrity_checks_size_digest_and_type() {
        let root = temp_root();
        let dir = root.join("model");
        write_small(&dir);
        assert!(is_present(&dir, &SMALL));
        assert_eq!(verify_model_integrity(&dir, &SMALL), Ok(()));
        assert!(dir.exists());

        // Same-size corrupted file is evicted on verify so the user can re-download cleanly.
        std::fs::write(dir.join("model.q8.tstt"), "world").unwrap();
        assert!(is_present(&dir, &SMALL));
        assert_eq!(
            verify_model_integrity(&dir, &SMALL),
            Err(CORRUPT_DOWNLOAD_ERROR.into())
        );
        assert!(!dir.exists());
        assert!(!is_present(&dir, &SMALL));

        // Wrong-size file is also evicted on verify.
        write_small(&dir);
        std::fs::write(dir.join("model.q8.tstt"), "hi").unwrap();
        assert!(!is_present(&dir, &SMALL));
        assert_eq!(
            verify_model_integrity(&dir, &SMALL),
            Err(CORRUPT_DOWNLOAD_ERROR.into())
        );
        assert!(!dir.exists());

        write_small(&dir);
        #[cfg(unix)]
        {
            let outside = root.join("outside.tstt");
            std::fs::write(&outside, "hello").unwrap();
            std::fs::remove_file(dir.join("model.q8.tstt")).unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("model.q8.tstt")).unwrap();
            assert!(!is_present(&dir, &SMALL));
            assert_eq!(
                verify_model_integrity(&dir, &SMALL),
                Err(CORRUPT_DOWNLOAD_ERROR.into())
            );
            assert!(!dir.exists());
            write_small(&dir);
            let linked = root.join("linked");
            std::os::unix::fs::symlink(&dir, &linked).unwrap();
            assert!(!is_present(&linked, &SMALL));
            assert!(verify_model_integrity(&linked, &SMALL).is_err());
            assert!(std::fs::symlink_metadata(&linked).is_err());
            assert!(dir.exists(), "removing symlink must not delete target dir");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_cancelled_check_keeps_the_files() {
        let root = temp_root();
        let dir = root.join("model");
        write_small(&dir);
        std::fs::write(dir.join("model.q8.tstt"), "world").unwrap();
        assert_eq!(verify_model_integrity_unless(&dir, &SMALL, &|| true), Ok(false));
        assert!(is_present(&dir, &SMALL));
        write_small(&dir);
        assert_eq!(verify_model_integrity_unless(&dir, &SMALL, &|| false), Ok(true));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_fingerprint_changes_with_the_file_only() {
        let root = temp_root();
        let dir = root.join("model");
        assert_eq!(fingerprint(&dir, &SMALL), None);
        write_small(&dir);
        let first = fingerprint(&dir, &SMALL).expect("the model is there");
        verify_model_integrity(&dir, &SMALL).unwrap();
        assert_eq!(fingerprint(&dir, &SMALL).as_ref(), Some(&first), "reading changes nothing");

        // A same-size replacement of the file.
        std::fs::write(root.join("other"), "world").unwrap();
        std::fs::rename(root.join("other"), dir.join("model.q8.tstt")).unwrap();
        let replaced = fingerprint(&dir, &SMALL).expect("the model is there");
        assert_ne!(replaced, first);

        std::fs::remove_file(dir.join("model.q8.tstt")).unwrap();
        assert_eq!(fingerprint(&dir, &SMALL), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn same_size_corrupted_model_is_evicted_and_not_short_circuited_by_download() {
        let root = temp_root();
        let dir = model_dir(&root, &SMALL);
        write_small(&dir);
        assert!(is_present_and_verified(&dir, &SMALL));
        assert!(dir.exists());

        // Overwrite with same byte length ("world", 5 bytes) to simulate on-disk corruption.
        std::fs::write(dir.join("model.q8.tstt"), "world").unwrap();
        assert!(is_present(&dir, &SMALL), "size-only check still sees file");
        assert!(
            !is_present_and_verified(&dir, &SMALL),
            "download pre-check must reject same-size corrupted model instead of short-circuiting"
        );
        assert!(
            !dir.exists() && !is_present(&dir, &SMALL),
            "corrupt model folder must be removed so re-download and picker state recover"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn install_renames_complete_staging_folder_and_cleans_stale_ones() {
        let root = temp_root();
        let stale = root.join("tstt-test.staging.old");
        std::fs::create_dir_all(stale.join("x")).unwrap();
        let other = root.join("tstt-other.staging.keep");
        std::fs::create_dir_all(&other).unwrap();
        clean_stale_staging(&root, &SMALL).unwrap();
        assert!(!stale.exists());
        assert!(other.exists());

        let staging = root.join("tstt-test.staging.new");
        write_small(&staging);
        let earlier = model_dir(&root, &SMALL);
        std::fs::create_dir_all(&earlier).unwrap();
        std::fs::write(earlier.join("model.q8.tstt"), "old").unwrap();
        let installed = install(&root, &SMALL, &staging).unwrap();
        assert_eq!(installed, earlier);
        assert!(is_present(&installed, &SMALL));
        assert!(!staging.exists());

        let extra = root.join("tstt-test.staging.extra");
        write_small(&extra);
        std::fs::write(extra.join("notes.txt"), "x").unwrap();
        assert!(install(&root, &SMALL, &extra).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn staging_folders_and_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_root();
        let models = root.join("models/tstt");
        prepare_root(&models).unwrap();
        assert_eq!(
            std::fs::metadata(&models).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let file = create_private_file(&models.join("f")).unwrap();
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert!(create_private_file(&models.join("f")).is_err());
        let link = root.join("link");
        std::os::unix::fs::symlink(&models, &link).unwrap();
        assert!(prepare_root(&link).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
