//! Cohere Transcribe 2.0 on this Mac: the pinned model files, which Macs run which model, the
//! Hugging Face downloader, and the integrity check that runs before every transcription.
//!
//! Both checkpoints are MLX conversions run by the `exo-cohere-asr` helper
//! (`desktop/cohere-asr/`): Nano on Apple silicon with macOS 15 or later, the 2B model on those
//! Macs with at least 12 GiB of memory. A model is stored as
//! `<global_base>/models/cohere/<model id>/` holding exactly its five files.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

pub const NANO_ID: &str = "cohere-transcribe-2.0-nano";
pub const TWO_B_ID: &str = "cohere-transcribe-2.0";
/// The helper next to the app binary (`Contents/MacOS/`), from tauri `externalBin`.
pub const HELPER_NAME: &str = "exo-cohere-asr";
/// MLX's shaders under the app's resources (`Contents/Resources/`).
pub const METALLIB_RELATIVE: &str = "mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib";
pub const MIN_MACOS_MAJOR: u32 = 15;
pub const TWO_B_MIN_MEMORY_BYTES: u64 = 12 * 1024 * 1024 * 1024;

const MAX_REDIRECTS: usize = 5;
const DOWNLOAD_ATTEMPTS: usize = 3;
const COPY_BUFFER: usize = 1 << 20;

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
    /// Optional base URL when artifacts are hosted outside Hugging Face.
    pub base_url: Option<&'static str>,
    /// True when run in-process via `tstt-engine` instead of the `exo-cohere-asr` MLX helper.
    pub is_tstt: bool,
    /// Total download size across all files in bytes.
    pub total_bytes: u64,
    /// 0 when any eligible host runs it.
    pub min_memory_bytes: u64,
    pub files: &'static [ModelFile],
}

const PROCESSOR_CONFIG: ModelFile = ModelFile {
    name: "processor_config.json",
    bytes: 1187,
    sha256: "c6b8badb39b4621af0348edf9c2fca088ff178d8b6e664933c5023ced493b773",
};
const TOKENIZER: ModelFile = ModelFile {
    name: "tokenizer.json",
    bytes: 1_816_684,
    sha256: "e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5",
};
const TOKENIZER_CONFIG: ModelFile = ModelFile {
    name: "tokenizer_config.json",
    bytes: 4238,
    sha256: "9acb489676f6933e83f121cb0974d1f055b283dca5b7bf7c99cc647c7942abc3",
};

pub const TSTT_MODELS_BASE_URL: &str =
    "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1";
pub const TSTT_MODELS_HOST: &str = "tinycloud-models.sam-335.workers.dev";
pub const MIN_TSTT_MACOS_VERSION: (u32, u32) = (14, 2);

const NANO_FILES: [ModelFile; 1] = [ModelFile {
    name: "cohere_nano.q8.tstt",
    bytes: 445_565_308,
    sha256: "f0a4de440b240bf4703122749826814f3f21194d1568dac0f14887fcc48762fe",
}];

const TWO_B_FILES: [ModelFile; 5] = [
    ModelFile {
        name: "config.json",
        bytes: 2424,
        sha256: "c51ecb2c4277eda94f6ecd3c07703331261585325ad7fabaec45eb4a61ec7032",
    },
    PROCESSOR_CONFIG,
    TOKENIZER,
    TOKENIZER_CONFIG,
    ModelFile {
        name: "model.safetensors",
        bytes: 2_095_739_688,
        sha256: "dcf851bfeab9fdba574b3427e75620da818b1ad3d6f56a2392b1c75f98dc6ba1",
    },
];

pub static NANO: ModelSpec = ModelSpec {
    id: NANO_ID,
    label: "Cohere Transcribe 2.0 Nano",
    repo: "CohereLabs/cohere-transcribe-2.0-nano",
    revision: "d99838e261282b5198596c33d7a106ca66230ff0",
    base_url: Some(TSTT_MODELS_BASE_URL),
    is_tstt: true,
    total_bytes: 445_565_308,
    min_memory_bytes: 0,
    files: &NANO_FILES,
};

pub static TWO_B: ModelSpec = ModelSpec {
    id: TWO_B_ID,
    label: "Cohere Transcribe 2.0",
    repo: "mlx-community/cohere-transcribe-2.0-6bit",
    revision: "5084d9c8cb806833dbd92568fb333dfb12a4c49a",
    base_url: None,
    is_tstt: false,
    total_bytes: 2_097_564_221,
    min_memory_bytes: TWO_B_MIN_MEMORY_BYTES,
    files: &TWO_B_FILES,
};

pub fn spec(id: &str) -> Option<&'static ModelSpec> {
    [&NANO, &TWO_B].into_iter().find(|spec| spec.id == id)
}

pub fn is_cohere_model(id: &str) -> bool {
    spec(id).is_some()
}

// --- Which hosts ---------------------------------------------------------------------------

/// What eligibility reads from this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Host {
    pub is_macos: bool,
    pub is_linux: bool,
    pub apple_silicon: bool,
    pub macos_version: Option<(u32, u32)>,
    pub memory_bytes: Option<u64>,
}

/// Checks OS, architecture, memory, and (for MLX 2B) the Swift helper bundle.
pub fn eligible(spec: &ModelSpec, host: Host, helper_present: bool) -> bool {
    let mem_ok = spec.min_memory_bytes == 0
        || host
            .memory_bytes
            .is_some_and(|bytes| bytes >= spec.min_memory_bytes);
    if !mem_ok {
        return false;
    }
    if spec.is_tstt {
        return host.is_linux
            || (host.is_macos
                && host
                    .macos_version
                    .is_some_and(|version| version >= MIN_TSTT_MACOS_VERSION));
    }
    helper_present
        && host.is_macos
        && host.apple_silicon
        && host
            .macos_version
            .is_some_and(|(major, _)| major >= MIN_MACOS_MAJOR)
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

/// `"15.1.1"` → 15.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn parse_macos_major(version: &str) -> Option<u32> {
    parse_macos_version(version).map(|(major, _)| major)
}

pub fn current_host() -> Host {
    #[cfg(target_os = "macos")]
    {
        Host {
            is_macos: true,
            is_linux: false,
            apple_silicon: cfg!(target_arch = "aarch64"),
            macos_version: sysctl::string("kern.osproductversion")
                .as_deref()
                .and_then(parse_macos_version),
            memory_bytes: sysctl::u64("hw.memsize"),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Host {
            is_macos: false,
            is_linux: cfg!(target_os = "linux"),
            apple_silicon: false,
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

// --- The helper ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperPaths {
    pub binary: PathBuf,
    pub metallib: PathBuf,
}

/// The installed helper and its shaders: both regular non-symlink files inside a real resource
/// bundle, with the binary executable.
pub fn helper_paths(binary_dir: &Path, resource_dir: &Path) -> Option<HelperPaths> {
    let binary = binary_dir.join(HELPER_NAME);
    let bundle = resource_dir.join("mlx-swift_Cmlx.bundle");
    let metallib = resource_dir.join(METALLIB_RELATIVE);
    let binary_meta = std::fs::symlink_metadata(&binary).ok()?;
    if !binary_meta.is_file() || binary_meta.file_type().is_symlink() || binary_meta.len() == 0 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if binary_meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    if !real_dir(&bundle) {
        return None;
    }
    let metallib_meta = std::fs::symlink_metadata(&metallib).ok()?;
    (metallib_meta.is_file() && !metallib_meta.file_type().is_symlink() && metallib_meta.len() > 0)
        .then_some(HelperPaths { binary, metallib })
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

/// Every file there as a regular file of its exact size (no hashing): what the model list shows.
pub fn is_present(dir: &Path, spec: &ModelSpec) -> bool {
    real_dir(dir)
        && spec
            .files
            .iter()
            .all(|file| regular_file_len(&dir.join(file.name)) == Some(file.bytes))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Opening {}: {e}", file_label(path)))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; COPY_BUFFER];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("Reading {}: {e}", file_label(path)))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn file_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Re-checks all five files before a transcription: regular files (no symlinks), the exact
/// byte sizes and SHA-256 digests of the pinned revision.
pub fn verify_model_integrity(dir: &Path, spec: &ModelSpec) -> Result<(), String> {
    if !real_dir(dir) {
        return Err(format!("{} is not downloaded", spec.label));
    }
    for file in spec.files {
        let path = dir.join(file.name);
        match regular_file_len(&path) {
            Some(len) if len == file.bytes => {}
            Some(_) => return Err(format!("{} has the wrong size", file.name)),
            None => return Err(format!("{} is missing", file.name)),
        }
        if sha256_file(&path)? != file.sha256 {
            return Err(format!("{} does not match its SHA-256", file.name));
        }
    }
    Ok(())
}

// --- Download -----------------------------------------------------------------------------

/// Hugging Face hosts and our pinned model bucket only, over HTTPS, within five redirects.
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
    let allowed = host == TSTT_MODELS_HOST
        || ["huggingface.co", "hf.co"]
            .iter()
            .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
    if allowed {
        Ok(())
    } else {
        Err("a download redirected to an untrusted host")
    }
}

pub fn file_url(spec: &ModelSpec, file: &ModelFile) -> String {
    if let Some(base) = spec.base_url {
        format!("{base}/{}", file.name)
    } else {
        format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            spec.repo, spec.revision, file.name
        )
    }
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

/// `<global_base>/models/cohere`, created `0700`; refused if it is a symlink.
pub fn prepare_root(root: &Path) -> Result<(), String> {
    create_private_dir(root, true).map_err(|e| format!("Creating the models folder: {e}"))?;
    if !real_dir(root) {
        return Err("The Cohere models folder is not a directory".into());
    }
    Ok(())
}

/// Streams one file into `path`: at most `file.bytes` bytes, hashed as they arrive. Calls
/// `progress` with the bytes written so far.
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
            return Err(format!("{} is not the pinned size", file.name));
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
            return Err(format!("{} is larger than the pinned size", file.name));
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
        return Err(format!("{} is smaller than the pinned size", file.name));
    }
    if hex::encode(hasher.finalize()) != file.sha256 {
        return Err(format!("{} does not match its SHA-256", file.name));
    }
    if regular_file_len(path) != Some(file.bytes) {
        return Err(format!("{} is not a regular file", file.name));
    }
    Ok(())
}

/// Downloads the model's five files into a private staging folder, checks each one's size and
/// SHA-256, and renames the folder into place. `progress` gets the fraction of all bytes.
pub async fn download(
    spec: &'static ModelSpec,
    root: &Path,
    progress: impl Fn(f32) + Send + Sync,
) -> Result<PathBuf, String> {
    prepare_root(root)?;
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

/// Checks the staging folder holds exactly the five files and renames it to `<root>/<id>`.
fn install(root: &Path, spec: &ModelSpec, staging: &Path) -> Result<PathBuf, String> {
    if !is_present(staging, spec) {
        return Err(format!("{} did not download completely", spec.label));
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

    fn host(major: u32, minor: u32, memory: u64) -> Host {
        Host {
            is_macos: true,
            is_linux: false,
            apple_silicon: true,
            macos_version: Some((major, minor)),
            memory_bytes: Some(memory),
        }
    }

    #[test]
    fn manifests_are_pinned_and_valid() {
        for spec in [&NANO, &TWO_B] {
            assert_eq!(
                spec.files.iter().map(|f| f.bytes).sum::<u64>(),
                spec.total_bytes,
                "{}",
                spec.id
            );
            for file in spec.files {
                assert_eq!(file.sha256.len(), 64);
                assert!(file
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
            }
            assert_eq!(spec.revision.len(), 40);
        }
        assert_eq!(NANO.files.len(), 1);
        assert_eq!(NANO.files[0].name, "cohere_nano.q8.tstt");
        assert_eq!(NANO.total_bytes, 445_565_308);
        assert!(NANO.is_tstt);
        assert_eq!(TWO_B.files.len(), 5);
        assert!(!TWO_B.is_tstt);
        assert_eq!(TWO_B.total_bytes, 2_097_564_221);
        assert_eq!(TWO_B_MIN_MEMORY_BYTES, 12_884_901_888);
        assert_eq!(spec(NANO_ID), Some(&NANO));
        assert_eq!(spec(TWO_B_ID), Some(&TWO_B));
        assert_eq!(spec("cohere-transcribe-2.0-8bit"), None);
        assert_eq!(
            file_url(&NANO, &NANO.files[0]),
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt"
        );
        assert_eq!(
            file_url(&TWO_B, &TWO_B.files[0]),
            "https://huggingface.co/mlx-community/cohere-transcribe-2.0-6bit/resolve/5084d9c8cb806833dbd92568fb333dfb12a4c49a/config.json"
        );
    }

    #[test]
    fn nano_tstt_runs_on_macos_14_2_plus_intel_arm64_and_linux_without_helper() {
        for memory in [8 * GIB, 12 * GIB, 16 * GIB] {
            assert!(!eligible(&NANO, host(14, 1, memory), true), "macOS 14.1");
            assert!(eligible(&NANO, host(14, 2, memory), false), "macOS 14.2 without helper");
            assert!(eligible(&NANO, host(15, 0, memory), false), "macOS 15 without helper");
            assert!(eligible(&NANO, host(26, 0, memory), false), "macOS 26 without helper");
        }
        let intel = Host {
            apple_silicon: false,
            ..host(14, 2, 16 * GIB)
        };
        assert!(eligible(&NANO, intel, false), "Intel macOS 14.2+");
        let linux = Host {
            is_macos: false,
            is_linux: true,
            apple_silicon: false,
            macos_version: None,
            memory_bytes: None,
        };
        assert!(eligible(&NANO, linux, false), "Linux without helper");
        let unknown_macos = Host {
            macos_version: None,
            ..host(15, 0, 16 * GIB)
        };
        assert!(!eligible(&NANO, unknown_macos, true));
    }

    #[test]
    fn the_2b_model_still_needs_macos_15_apple_silicon_12_gib_and_helper() {
        assert!(!eligible(&TWO_B, host(15, 0, 8 * GIB), true), "8 GB");
        assert!(
            !eligible(&TWO_B, host(26, 0, 12 * GIB - 1), true),
            "just under 12 GiB"
        );
        assert!(eligible(&TWO_B, host(15, 0, 12 * GIB), true), "12 GB");
        assert!(eligible(&TWO_B, host(26, 0, 16 * GIB), true), "16 GB");
        assert!(!eligible(&TWO_B, host(14, 5, 16 * GIB), true), "macOS 14");
        assert!(!eligible(&TWO_B, host(15, 0, 16 * GIB), false), "no helper");
        let unknown_memory = Host {
            memory_bytes: None,
            ..host(15, 0, 0)
        };
        assert!(!eligible(&TWO_B, unknown_memory, true));
        assert!(eligible(&NANO, unknown_memory, false));
    }

    #[test]
    fn macos_versions_parse_to_their_major_and_minor() {
        assert_eq!(parse_macos_version("14.2"), Some((14, 2)));
        assert_eq!(parse_macos_version("14.7.1"), Some((14, 7)));
        assert_eq!(parse_macos_version("26"), Some((26, 0)));
        assert_eq!(parse_macos_major("14.7.1"), Some(14));
        assert_eq!(parse_macos_major("15.0"), Some(15));
        assert_eq!(parse_macos_major("26.1\n"), Some(26));
        assert_eq!(parse_macos_major(""), None);
        assert_eq!(parse_macos_major("x.1"), None);
    }

    #[test]
    fn downloads_stay_on_allowed_hosts_over_https() {
        let url = |s: &str| reqwest::Url::parse(s).unwrap();
        for ok in [
            "https://huggingface.co/x/resolve/r/config.json",
            "https://cdn-lfs-us-1.hf.co/repos/a/b",
            "https://cas-bridge.xethub.hf.co/xet-bridge-us/abc",
            "https://HF.CO./x",
            "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt",
        ] {
            assert_eq!(allowed_url(&url(ok), 0), Ok(()), "{ok}");
        }
        for bad in [
            "http://huggingface.co/x",
            "https://huggingface.co.evil.example/x",
            "https://evilhuggingface.co/x",
            "https://other.workers.dev/x",
            "https://sub.tinycloud-models.sam-335.workers.dev/x",
            "https://hf.com/x",
            "https://user:pw@huggingface.co/x",
            "ftp://huggingface.co/x",
        ] {
            assert!(allowed_url(&url(bad), 0).is_err(), "{bad}");
        }
        assert!(allowed_url(&url("https://hf.co/x"), 5).is_ok());
        assert!(allowed_url(&url("https://hf.co/x"), 6).is_err());
    }

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("exo-cohere-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    const SMALL_FILES: [ModelFile; 5] = [
        // sha256 of "a", "bb", "ccc", "dddd", "eeeee"
        ModelFile {
            name: "config.json",
            bytes: 1,
            sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
        },
        ModelFile {
            name: "processor_config.json",
            bytes: 2,
            sha256: "3b64db95cb55c763391c707108489ae18b4112d783300de38e033b4c98c3deaf",
        },
        ModelFile {
            name: "tokenizer.json",
            bytes: 3,
            sha256: "64daa44ad493ff28a96effab6e77f1732a3d97d83241581b37dbd70a7a4900fe",
        },
        ModelFile {
            name: "tokenizer_config.json",
            bytes: 4,
            sha256: "5bf8aa57fc5a6bc547decf1cc6db63f10deb55a3c6c5df497d631fb3d95e1abf",
        },
        ModelFile {
            name: "model.safetensors",
            bytes: 5,
            sha256: "0766fa0a0cd628539962c6464ec047994482dc5dee9a1cb77847abefc3e88a1c",
        },
    ];

    static SMALL: ModelSpec = ModelSpec {
        id: "cohere-test",
        label: "Cohere test",
        repo: "r/x",
        revision: "0000000000000000000000000000000000000000",
        base_url: None,
        is_tstt: false,
        total_bytes: 15,
        min_memory_bytes: 0,
        files: &SMALL_FILES,
    };

    fn write_small(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        for (file, contents) in SMALL.files.iter().zip(["a", "bb", "ccc", "dddd", "eeeee"]) {
            std::fs::write(dir.join(file.name), contents).unwrap();
        }
    }

    #[test]
    fn integrity_checks_every_files_size_digest_and_type() {
        let root = temp_root();
        let dir = root.join("model");
        write_small(&dir);
        assert!(is_present(&dir, &SMALL));
        assert_eq!(verify_model_integrity(&dir, &SMALL), Ok(()));
        // Same size, other bytes: every file's digest is read, the last one included.
        std::fs::write(dir.join("model.safetensors"), "eeeef").unwrap();
        assert!(is_present(&dir, &SMALL));
        assert_eq!(
            verify_model_integrity(&dir, &SMALL),
            Err("model.safetensors does not match its SHA-256".into())
        );
        std::fs::write(dir.join("model.safetensors"), "eeeee").unwrap();
        let good = &SMALL;

        std::fs::write(dir.join("tokenizer.json"), "cc").unwrap();
        assert!(!is_present(&dir, good));
        assert_eq!(
            verify_model_integrity(&dir, good),
            Err("tokenizer.json has the wrong size".into())
        );
        std::fs::write(dir.join("tokenizer.json"), "ccx").unwrap();
        assert!(is_present(&dir, good));
        assert_eq!(
            verify_model_integrity(&dir, good),
            Err("tokenizer.json does not match its SHA-256".into())
        );
        std::fs::write(dir.join("tokenizer.json"), "ccc").unwrap();
        #[cfg(unix)]
        {
            let outside = root.join("outside.json");
            std::fs::write(&outside, "dddd").unwrap();
            std::fs::remove_file(dir.join("tokenizer_config.json")).unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("tokenizer_config.json")).unwrap();
            assert!(!is_present(&dir, good));
            assert_eq!(
                verify_model_integrity(&dir, good),
                Err("tokenizer_config.json is missing".into())
            );
            let linked = root.join("linked");
            std::os::unix::fs::symlink(&dir, &linked).unwrap();
            assert!(!is_present(&linked, good));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn install_renames_a_complete_staging_folder_and_cleans_stale_ones() {
        let root = temp_root();
        let stale = root.join("cohere-test.staging.old");
        std::fs::create_dir_all(stale.join("x")).unwrap();
        let other = root.join("cohere-test-nano.staging.keep");
        std::fs::create_dir_all(&other).unwrap();
        clean_stale_staging(&root, &SMALL).unwrap();
        assert!(!stale.exists());
        assert!(
            other.exists(),
            "another model's staging folder is left alone"
        );

        let staging = root.join("cohere-test.staging.new");
        write_small(&staging);
        let earlier = model_dir(&root, &SMALL);
        std::fs::create_dir_all(&earlier).unwrap();
        std::fs::write(earlier.join("config.json"), "partial").unwrap();
        let installed = install(&root, &SMALL, &staging).unwrap();
        assert_eq!(installed, earlier);
        assert!(is_present(&installed, &SMALL));
        assert!(!staging.exists());

        let incomplete = root.join("cohere-test.staging.short");
        write_small(&incomplete);
        std::fs::remove_file(incomplete.join("model.safetensors")).unwrap();
        assert!(install(&root, &SMALL, &incomplete).is_err());
        let extra = root.join("cohere-test.staging.extra");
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
        let models = root.join("models/cohere");
        prepare_root(&models).unwrap();
        assert_eq!(
            std::fs::metadata(&models).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let file = create_private_file(&models.join("f")).unwrap();
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert!(
            create_private_file(&models.join("f")).is_err(),
            "never reuses a file"
        );
        let link = root.join("link");
        std::os::unix::fs::symlink(&models, &link).unwrap();
        assert!(prepare_root(&link).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_helper_counts_only_with_its_shaders() {
        let root = temp_root();
        let bin = root.join("MacOS");
        let resources = root.join("Resources");
        std::fs::create_dir_all(&bin).unwrap();
        assert_eq!(helper_paths(&bin, &resources), None);
        std::fs::write(bin.join(HELPER_NAME), "#!").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                bin.join(HELPER_NAME),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
            let metallib = resources.join(METALLIB_RELATIVE);
            std::fs::create_dir_all(metallib.parent().unwrap()).unwrap();
            std::fs::write(&metallib, "MTLB").unwrap();
            assert_eq!(helper_paths(&bin, &resources), None, "not executable");
            std::fs::set_permissions(
                bin.join(HELPER_NAME),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            assert_eq!(
                helper_paths(&bin, &resources),
                Some(HelperPaths {
                    binary: bin.join(HELPER_NAME),
                    metallib
                })
            );
            std::fs::remove_file(resources.join(METALLIB_RELATIVE)).unwrap();
            assert_eq!(helper_paths(&bin, &resources), None, "no shaders");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
