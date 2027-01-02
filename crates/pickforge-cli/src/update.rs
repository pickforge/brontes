//! Signed self-update for the standalone Rust CLI (`pickforge update` / `brontes update`).
//!
//! Linux bundles delegate to their own lab launcher under the bundle lock.
//! A single binary verifies the manifest, size, hash and version before replacement.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// The minisign public key that signs `update.json` in GitHub Releases.
pub const UPDATE_PUBLIC_KEY: &str = "RWSa1Yc10JwwvQDesxm+iErBoVyt2cJhcM7CnP3oCpNNyD5XgzTFEkHZ";

const RELEASES_BASE: &str = "https://github.com/pickforge/brontes/releases";
const MANIFEST_LIMIT: usize = 64 * 1024;
const SIGNATURE_LIMIT: usize = 4 * 1024;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const BACKUP_PREFIX: &str = ".brontes.prev-";

#[derive(Debug, Error)]
pub enum UpdateError {
    #[error("{0}")]
    Message(String),
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
}

/// HTTPS byte fetcher, injectable so tests never touch the network.
pub trait Fetcher {
    fn fetch(&self, url: &str, max_bytes: usize, timeout: Duration)
        -> Result<Vec<u8>, UpdateError>;
}

/// Production HTTPS fetcher backed by `curl` (argv-only, HTTPS redirects only).
#[derive(Debug, Clone)]
pub struct CurlFetcher {
    user_agent: String,
}

impl CurlFetcher {
    pub fn new(version: &str) -> Self {
        Self {
            user_agent: format!("pickforge/{version}"),
        }
    }
}

impl Fetcher for CurlFetcher {
    fn fetch(
        &self,
        url: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, UpdateError> {
        if !url.starts_with("https://") {
            return Err(UpdateError::Message(format!(
                "refusing non-HTTPS update URL: {url}"
            )));
        }
        let secs = timeout.as_secs().max(1).to_string();
        let mut child = Command::new("curl")
            .args([
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--tlsv1.2",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--max-redirs",
                "5",
                "--max-time",
                &secs,
                "--user-agent",
                &self.user_agent,
                "--",
                url,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| UpdateError::Message(format!("could not run curl: {err}")))?;

        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| UpdateError::Message("curl stdout unavailable".into()))?;
        let mut body = Vec::new();
        let cap = max_bytes.saturating_add(1) as u64;
        stdout.by_ref().take(cap).read_to_end(&mut body)?;

        let status = child.wait()?;
        if body.len() > max_bytes {
            return Err(UpdateError::Message(format!(
                "{url} is larger than {max_bytes} bytes"
            )));
        }
        if !status.success() {
            let mut stderr_text = String::new();
            if let Some(stderr) = child.stderr.take() {
                let _ = stderr.take(4096).read_to_string(&mut stderr_text);
            }
            let detail = stderr_text.trim();
            return Err(UpdateError::Message(if detail.is_empty() {
                format!("{url} failed with exit status {status}")
            } else {
                format!("{url} failed: {detail}")
            }));
        }
        Ok(body)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AssetEntry {
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ReleaseManifest {
    pub version: String,
    pub assets: BTreeMap<String, AssetEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateResult {
    Current {
        version: String,
    },
    Available {
        current: String,
        latest: String,
    },
    Updated {
        from: String,
        to: String,
        kept: Vec<String>,
    },
}

pub struct StandaloneUpdateConfig<'a> {
    pub current_version: &'a str,
    pub target_exe: &'a Path,
    pub os: &'a str,
    pub arch: &'a str,
    pub public_key: &'a str,
    pub check_only: bool,
}

pub fn manifest_url() -> String {
    format!("{RELEASES_BASE}/latest/download/update.json")
}

pub fn download_url(version: &str, name: &str) -> String {
    format!("{RELEASES_BASE}/download/v{version}/{name}")
}

pub const MIGRATION: &str = "Migrate alongside existing packages with curl -fsSL https://pickforge.dev/install.sh | sh -s -- --migrate";

/// Run only the launcher inside the installed Linux bundle. A global bin
/// directory can contain an old package or another product under either name.
pub fn bundle_root(exe: &Path) -> Option<&Path> {
    let bin = exe.parent()?;
    let root = bin.parent()?;
    if !root.ends_with("lib/brontes") || !bin.ends_with("bin") || !exe.ends_with("brontes") {
        return None;
    }
    let marker = root.join("brontes-bundle.json");
    if !fs::symlink_metadata(&marker).ok()?.is_file() {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&fs::read(marker).ok()?).ok()?;
    (data["format"] == 1 && data["name"] == "brontes-bundle" && data["target"] == "linux-x86_64")
        .then_some(root)
}

pub fn delegate_to_lab(root: &Path, args: &[&str]) -> Result<i32, UpdateError> {
    let lab = root.join("bin/brontes-lab");
    if !fs::symlink_metadata(&lab)?.is_file() {
        return Err(UpdateError::Message(
            "invalid Brontes bundle launcher".into(),
        ));
    }
    let status = Command::new(lab).args(args).status()?;
    Ok(status.code().unwrap_or(1))
}

/// Both the original and current Apple silicon installers use one regular
/// executable and one exact, relative alias.
pub fn is_single_install(exe: &Path) -> bool {
    exe.ends_with("bin/brontes")
        && fs::symlink_metadata(exe).is_ok_and(|m| m.is_file())
        && fs::read_link(exe.with_file_name("pickforge")).is_ok_and(|p| p == Path::new("brontes"))
}

// A single rename publishes both the backup and its checksum. Legacy
// brontes.prev files have no proof of ownership. Never run or replace them.
fn managed_backups(bin: &Path) -> io::Result<Vec<PathBuf>> {
    let mut backups = Vec::new();
    for entry in fs::read_dir(bin)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(hash) = name
            .to_str()
            .and_then(|name| name.strip_prefix(BACKUP_PREFIX))
        else {
            continue;
        };
        if is_valid_sha256_hex(hash)
            && entry.file_type()?.is_file()
            && sha256_hex(&fs::read(entry.path())?) == hash
        {
            backups.push(entry.path());
        }
    }
    backups.sort();
    Ok(backups)
}

pub fn uninstall_single(exe: &Path, dry_run: bool) -> Result<Vec<PathBuf>, UpdateError> {
    if !is_single_install(exe) {
        return Err(UpdateError::Message(
            "Cannot verify the standalone Brontes command and its pickforge alias. Nothing was removed.".into(),
        ));
    }
    let _lock = if dry_run {
        None
    } else {
        Some(acquire_lock(exe.parent().unwrap())?)
    };
    if !is_single_install(exe) {
        return Err(UpdateError::Message(
            "Installation changed. Nothing was removed.".into(),
        ));
    }
    let mut paths = managed_backups(exe.parent().unwrap())?;
    paths.extend([exe.with_file_name("pickforge"), exe.to_path_buf()]);
    if !dry_run {
        for path in &paths {
            fs::remove_file(path)?;
        }
    }
    Ok(paths)
}

/// Linux shares the lab's notice cache, opt-outs and lock. The single-file
/// installation has no lab, so it uses its own signed lookup and daily limit.
pub fn after_command(env: &crate::Environment) {
    if [
        "CI",
        "BRONTES_NO_UPDATE_CHECK",
        "PICKFORGE_NO_UPDATE_CHECK",
        "PICKLAB_NO_UPDATE_CHECK",
    ]
    .iter()
    .any(|key| env.var(key).is_some_and(|s| !s.is_empty()))
    {
        return;
    }
    let Ok(exe) = std::env::current_exe().and_then(fs::canonicalize) else {
        return;
    };
    if let Some(root) = bundle_root(&exe) {
        if !lab_notice_cached(env) {
            let _ = delegate_to_lab(root, &["internal", "update-notice"]);
        }
    } else if is_single_install(&exe) {
        let Ok(state) = crate::state::state_root(env) else {
            return;
        };
        let current = env!("CARGO_PKG_VERSION");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if let Some(latest) = single_notice(
            &state,
            now,
            current,
            &CurlFetcher::new(current),
            UPDATE_PUBLIC_KEY,
        ) {
            eprintln!(
                "note: brontes {latest} is available (this is {current}). Run 'brontes update'."
            );
        }
    }
}

// Skip launching Node only when a recent, completed lookup owes no notice.
// The lab still owns all writes, retries and signature checks.
fn lab_notice_cached(env: &crate::Environment) -> bool {
    let home = ["BRONTES_HOME", "PICKFORGE_HOME", "PICKLAB_HOME"]
        .iter()
        .find_map(|key| env.var(key))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| env.home_dir().map(|p| p.join(".pickforge/lab")));
    let Some(home) = home else {
        return false;
    };
    let Ok(bytes) = fs::read(home.join("update-check.json")) else {
        return false;
    };
    let Ok(cache) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let recent = |value: &serde_json::Value| {
        value
            .as_u64()
            .and_then(|at| now.checked_sub(at))
            .is_some_and(|age| age < 86_400_000)
    };
    cache["pending"] != true
        && recent(&cache["checkedAt"])
        && (cache["latest"].is_null() || recent(&cache["noticedAt"]))
}

fn single_notice(
    state: &Path,
    now: u64,
    current: &str,
    fetcher: &dyn Fetcher,
    key: &str,
) -> Option<String> {
    let mut file = open_lock_file(&state.join(".brontes-update-check")).ok()?;
    file.try_lock().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().ok()?.nlink() != 1 {
            return None;
        }
    }
    let mut last = String::new();
    (&file).take(32).read_to_string(&mut last).ok()?;
    if let Ok(then) = last.parse::<u64>() {
        if now >= then && now - then < 86400 {
            return None;
        }
    }
    // Record attempts even when offline. No failure can fail the command.
    use std::io::Seek;
    file.rewind().ok()?;
    file.set_len(0).ok()?;
    write!(file, "{now}").ok()?;
    let manifest = fetch_release(fetcher, key, Duration::from_secs(2)).ok()?;
    select_asset(&manifest, std::env::consts::OS, std::env::consts::ARCH).ok()?;
    is_newer(&manifest.version, current).then_some(manifest.version)
}

fn parse_core_semver(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let major = parse_digits(parts.next()?)?;
    let minor = parse_digits(parts.next()?)?;
    let patch = parse_digits(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_digits(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// Split an installed semver into `((major, minor, patch), has_prerelease)`.
fn parse_installed_semver(text: &str) -> Option<((u64, u64, u64), bool)> {
    let without_build = text.split_once('+').map_or(text, |(head, _)| head);
    let (core, has_pre) = match without_build.split_once('-') {
        Some((head, pre)) if !pre.is_empty() => (head, true),
        Some(_) => return None,
        None => (without_build, false),
    };
    Some((parse_core_semver(core)?, has_pre))
}

/// Whether stable release `candidate` is strictly newer than `current`.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    let Some(next) = parse_core_semver(candidate) else {
        return false;
    };
    let Some((now, has_pre)) = parse_installed_semver(current) else {
        return false;
    };
    next > now || (next == now && has_pre)
}

fn is_valid_sha256_hex(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn parse_manifest(bytes: &[u8]) -> Result<ReleaseManifest, UpdateError> {
    let manifest: ReleaseManifest = serde_json::from_slice(bytes)
        .map_err(|_| UpdateError::Message("update.json is not a release manifest".into()))?;
    if parse_core_semver(&manifest.version).is_none() {
        return Err(UpdateError::Message(
            "update.json has an invalid release version".into(),
        ));
    }
    for (name, entry) in &manifest.assets {
        if !is_valid_sha256_hex(&entry.sha256) {
            return Err(UpdateError::Message(format!(
                "update.json has an invalid sha256 for {name}"
            )));
        }
    }
    Ok(manifest)
}

pub fn verify_minisign(
    message: &[u8],
    signature_text: &str,
    public_key_b64: &str,
) -> Result<(), UpdateError> {
    let pk = PublicKey::from_base64(public_key_b64).map_err(|_| {
        UpdateError::Message("the update key in this build is not a minisign key".into())
    })?;
    let sig = Signature::decode(signature_text).map_err(|_| {
        UpdateError::Message("the update signature is not a minisign signature".into())
    })?;
    // `allow_legacy = false` enforces prehashed Ed25519 signatures only.
    pk.verify(message, &sig, false)
        .map_err(|_| UpdateError::Message("the update signature does not match update.json".into()))
}

pub fn latest_release(
    fetcher: &dyn Fetcher,
    public_key: &str,
) -> Result<ReleaseManifest, UpdateError> {
    fetch_release(fetcher, public_key, LOOKUP_TIMEOUT)
}

fn fetch_release(
    fetcher: &dyn Fetcher,
    public_key: &str,
    timeout: Duration,
) -> Result<ReleaseManifest, UpdateError> {
    let body = fetcher.fetch(&manifest_url(), MANIFEST_LIMIT, timeout)?;
    let manifest = parse_manifest(&body)?;
    let sig_url = download_url(&manifest.version, "update.json.minisig");
    let sig_bytes = fetcher.fetch(&sig_url, SIGNATURE_LIMIT, timeout)?;
    let sig_text = std::str::from_utf8(&sig_bytes)
        .map_err(|_| UpdateError::Message("the update signature is not valid UTF-8".into()))?;
    verify_minisign(&body, sig_text, public_key)?;
    Ok(manifest)
}

fn platform_asset_candidates(os: &str, arch: &str) -> &'static [&'static str] {
    match (os, arch) {
        ("linux", "x86_64") => &["pickforge-linux-x86_64", "brontes-linux-x86_64"],
        ("macos", "aarch64") => &["pickforge-macos-arm64", "brontes-macos-arm64"],
        _ => &[],
    }
}

fn select_asset<'a>(
    manifest: &'a ReleaseManifest,
    os: &str,
    arch: &str,
) -> Result<(&'a str, &'a AssetEntry), UpdateError> {
    let candidates = platform_asset_candidates(os, arch);
    if candidates.is_empty() {
        return Err(UpdateError::Message(format!(
            "standalone self-update is not supported on {os}/{arch}"
        )));
    }
    for name in candidates {
        if let Some((key, entry)) = manifest.assets.get_key_value(*name) {
            return Ok((key.as_str(), entry));
        }
    }
    Err(UpdateError::Message(format!(
        "update.json of {} has no binary for {os}/{arch}",
        manifest.version
    )))
}

struct LockGuard {
    _file: File,
}

fn open_lock_file(lock_path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(lock_path)
}

fn acquire_lock(bin_dir: &Path) -> Result<LockGuard, UpdateError> {
    // Lock the existing directory on Unix. A regular lock file would
    // conflict with the Linux installer's PID symlink in a shared prefix.
    #[cfg(unix)]
    let file = File::open(bin_dir)?;
    // Windows cannot open a directory as a regular file. Keep the existing lock path.
    #[cfg(not(unix))]
    let file = open_lock_file(&bin_dir.join(".pickforge-update.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(LockGuard { _file: file }),
        Err(TryLockError::WouldBlock) => Err(UpdateError::Message(format!(
            "another pickforge update is running ({})",
            bin_dir.display()
        ))),
        Err(TryLockError::Error(err)) => Err(UpdateError::Io(err)),
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn validate_target_files(target: &Path, previous: &Path) -> Result<(), UpdateError> {
    let meta = fs::symlink_metadata(target)?;
    if !meta.file_type().is_file() {
        return Err(UpdateError::Message(format!(
            "{} is not a regular file, so it cannot be replaced",
            target.display()
        )));
    }
    if let Ok(prev_meta) = fs::symlink_metadata(previous) {
        if !prev_meta.file_type().is_file() {
            return Err(UpdateError::Message(format!(
                "{} is not a regular file, so the old binary cannot go there",
                previous.display()
            )));
        }
    }
    Ok(())
}

fn parse_reported_version(output: &str) -> Option<&str> {
    let trimmed = output.trim();
    trimmed
        .strip_prefix("pickforge ")
        .or_else(|| trimmed.strip_prefix("brontes "))
        .filter(|ver| parse_installed_semver(ver).is_some())
}

fn probe_installed_version(binary: &Path) -> Option<String> {
    let output = run_version(binary).ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_reported_version(&stdout).map(str::to_string)
}

/// Run `--version` on a file written moments ago. A child forked by another
/// thread can still hold the file open for writing, so ETXTBSY is retried.
fn run_version(binary: &Path) -> io::Result<std::process::Output> {
    let mut attempt = 0;
    loop {
        match Command::new(binary)
            .arg("--version")
            .stdin(Stdio::null())
            .output()
        {
            Err(err) if err.kind() == io::ErrorKind::ExecutableFileBusy && attempt < 40 => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
            result => return result,
        }
    }
}

fn probe_staged_version(staged: &Path, expected_version: &str) -> Result<(), UpdateError> {
    let output = run_version(staged).map_err(|err| {
        UpdateError::Message(format!(
            "the downloaded binary did not run --version: {err}"
        ))
    })?;
    if !output.status.success() {
        return Err(UpdateError::Message(format!(
            "the downloaded binary exited with {} during --version",
            output.status
        )));
    }
    let reported = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if parse_reported_version(&reported) != Some(expected_version) {
        return Err(UpdateError::Message(format!(
            "the new binary reported \"{reported}\"; expected version {expected_version}"
        )));
    }
    Ok(())
}

fn write_executable(path: &Path, data: &[u8]) -> Result<(), UpdateError> {
    let mut file = File::create(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    drop(file);
    Ok(())
}

fn backup_current(target: &Path, staging_prev: &Path) -> Result<(), UpdateError> {
    if fs::hard_link(target, staging_prev).is_err() {
        fs::copy(target, staging_prev)?;
    }
    Ok(())
}

/// Run a standalone signed self-update for the current Rust binary.
pub fn run_standalone_update(
    fetcher: &dyn Fetcher,
    cfg: &StandaloneUpdateConfig<'_>,
) -> Result<UpdateResult, UpdateError> {
    let manifest = latest_release(fetcher, cfg.public_key)?;
    if !is_newer(&manifest.version, cfg.current_version) {
        return Ok(UpdateResult::Current {
            version: cfg.current_version.to_string(),
        });
    }
    let (asset_name, entry) = select_asset(&manifest, cfg.os, cfg.arch)?;
    if cfg.check_only {
        return Ok(UpdateResult::Available {
            current: cfg.current_version.to_string(),
            latest: manifest.version,
        });
    }

    let bin_dir = cfg.target_exe.parent().ok_or_else(|| {
        UpdateError::Message(format!(
            "cannot resolve install directory for {}",
            cfg.target_exe.display()
        ))
    })?;
    let _lock = acquire_lock(bin_dir)?;
    let hash = sha256_hex(&fs::read(cfg.target_exe)?);
    let prev = bin_dir.join(format!("{BACKUP_PREFIX}{hash}"));
    validate_target_files(cfg.target_exe, &prev)?;
    // Another updater may have finished while this process fetched update.json.
    // Recheck the binary on disk under the lock so we never overwrite `.prev`.
    if let Some(on_disk) = probe_installed_version(cfg.target_exe) {
        if !is_newer(&manifest.version, &on_disk) {
            return Ok(UpdateResult::Current { version: on_disk });
        }
    }
    let max_bytes = usize::try_from(entry.size)
        .map_err(|_| UpdateError::Message("release asset size exceeds platform limit".into()))?;
    let data = fetcher.fetch(
        &download_url(&manifest.version, asset_name),
        max_bytes,
        DOWNLOAD_TIMEOUT,
    )?;
    if data.len() as u64 != entry.size || sha256_hex(&data) != entry.sha256 {
        return Err(UpdateError::Message(format!(
            "{asset_name} does not match update.json"
        )));
    }

    let staging = tempfile::Builder::new()
        .prefix(".pickforge-update-")
        .tempdir_in(bin_dir)?;
    let staged_new = staging.path().join("binary.new");
    let staged_prev = staging.path().join("binary.prev");
    write_executable(&staged_new, &data)?;
    probe_staged_version(&staged_new, &manifest.version)?;
    backup_current(cfg.target_exe, &staged_prev)?;
    replace_binary(cfg.target_exe, &staged_new, &staged_prev, &prev)?;

    Ok(UpdateResult::Updated {
        from: cfg.current_version.to_string(),
        to: manifest.version,
        kept: vec![prev.to_string_lossy().to_string()],
    })
}

fn replace_binary(
    target: &Path,
    staged_new: &Path,
    staged_prev: &Path,
    prev: &Path,
) -> Result<(), UpdateError> {
    let bin_dir = target.parent().unwrap();
    let older = managed_backups(bin_dir)?;
    if prev.try_exists()? && !older.iter().any(|path| path == prev) {
        return Err(UpdateError::Message(format!(
            "Leaving unrecognized backup {} untouched",
            prev.display()
        )));
    }
    fs::rename(staged_prev, prev)?;
    fs::rename(staged_new, target)?;
    for path in older {
        if path != prev && is_single_install(target) {
            // A cleanup failure must not report the completed update as failed.
            let _ = fs::remove_file(path);
        }
    }

    Ok(())
}

pub fn format_update_text(result: &UpdateResult) -> String {
    match result {
        UpdateResult::Current { version } => format!("pickforge {version} is up to date\n"),
        UpdateResult::Available { current, latest } => {
            format!("pickforge {latest} is available (this is {current}); run 'brontes update'\n")
        }
        UpdateResult::Updated { from, to, kept } => {
            let mut out = format!("updated pickforge {from} to {to}\n");
            for file in kept {
                out.push_str(&format!("the previous binary is {file}\n"));
            }
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tempfile::TempDir;

    struct FakeFetcher {
        responses: HashMap<String, Vec<u8>>,
    }

    impl Fetcher for FakeFetcher {
        fn fetch(
            &self,
            url: &str,
            max_bytes: usize,
            _timeout: Duration,
        ) -> Result<Vec<u8>, UpdateError> {
            let body = self
                .responses
                .get(url)
                .ok_or_else(|| UpdateError::Message(format!("unexpected URL: {url}")))?;
            if body.len() > max_bytes {
                return Err(UpdateError::Message(format!(
                    "{url} is larger than {max_bytes} bytes"
                )));
            }
            Ok(body.clone())
        }
    }

    #[test]
    fn is_newer_follows_stable_semver_rules() {
        assert!(is_newer("0.8.0", "0.7.1"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("0.7.1", "0.7.1-alpha.1"));
        assert!(!is_newer("0.7.1", "0.7.1"));
        assert!(!is_newer("0.7.0", "0.7.1"));
        assert!(!is_newer("0.8.0-rc.1", "0.7.1"));
        assert!(!is_newer("not-a-version", "0.7.1"));
    }

    #[test]
    fn parse_manifest_rejects_bad_version_and_sha256() {
        let bad_ver = br#"{"version":"0.8.0-rc.1","assets":{}}"#;
        assert!(parse_manifest(bad_ver).is_err());

        let bad_sha = br#"{"version":"0.8.0","assets":{"a":{"size":1,"sha256":"abc"}}}"#;
        assert!(parse_manifest(bad_sha).is_err());

        let ok = br#"{"version":"0.8.0","assets":{"pickforge-linux-x86_64":{"size":10,"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}}"#;
        let parsed = parse_manifest(ok).unwrap();
        assert_eq!(parsed.version, "0.8.0");
    }

    #[test]
    fn ignores_unrelated_lab_commands_and_requires_a_bundle_marker() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("lib/brontes");
        let exe = root.join("bin/brontes");
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::write(root.join("bin/brontes-lab"), b"unrelated").unwrap();
        assert_eq!(bundle_root(&exe), None);
        fs::write(
            root.join("brontes-bundle.json"),
            br#"{"format":1,"name":"brontes-bundle","target":"linux-x86_64"}"#,
        )
        .unwrap();
        assert_eq!(bundle_root(&exe), Some(root.as_path()));
    }

    #[cfg(unix)]
    #[test]
    fn single_uninstall_requires_the_installer_alias_and_keeps_unknown_backups() {
        let temp = TempDir::new().unwrap();
        let bin = temp.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let exe = bin.join("brontes");
        let alias = bin.join("pickforge");
        fs::write(&exe, b"installed").unwrap();
        fs::write(bin.join("brontes.prev"), b"unrelated").unwrap();
        assert!(uninstall_single(&exe, false).is_err());
        std::os::unix::fs::symlink("brontes", &alias).unwrap();
        let expected = vec![alias, exe.clone()];
        assert_eq!(uninstall_single(&exe, true).unwrap(), expected);
        assert!(exe.exists());
        assert_eq!(uninstall_single(&exe, false).unwrap(), expected);
        assert!(!exe.exists());
        assert_eq!(fs::read(bin.join("brontes.prev")).unwrap(), b"unrelated");
    }

    #[test]
    #[cfg(unix)]
    fn single_update_keeps_unmarked_backup_and_recovers_after_interruption() {
        let temp = TempDir::new().unwrap();
        let bin = temp.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let target = bin.join("brontes");
        fs::write(&target, b"old-binary").unwrap();
        std::os::unix::fs::symlink("brontes", bin.join("pickforge")).unwrap();
        let legacy = bin.join("brontes.prev");
        fs::write(&legacy, b"unmarked").unwrap();
        let prev = bin.join(format!("{BACKUP_PREFIX}{}", sha256_hex(b"old-binary")));
        fs::hard_link(&target, &prev).unwrap();
        let cfg = StandaloneUpdateConfig {
            current_version: "0.8.0",
            target_exe: &target,
            os: "linux",
            arch: "x86_64",
            public_key: TEST_PUBLIC_KEY,
            check_only: false,
        };
        run_standalone_update(&signed_fetcher(TEST_BINARY.to_vec()), &cfg).unwrap();
        assert_eq!(fs::read(&prev).unwrap(), b"old-binary");
        assert_eq!(fs::read(&target).unwrap(), TEST_BINARY);
        uninstall_single(&target, false).unwrap();
        assert!(!prev.exists());
        assert_eq!(fs::read(legacy).unwrap(), b"unmarked");
        assert_eq!(fs::read_dir(bin).unwrap().count(), 1);
    }

    #[test]
    fn curl_fetcher_rejects_plain_http() {
        let fetcher = CurlFetcher::new("0.7.1");
        let err = fetcher
            .fetch(
                "http://example.com/update.json",
                1024,
                Duration::from_secs(1),
            )
            .unwrap_err();
        assert!(err.to_string().contains("non-HTTPS"));
    }

    #[test]
    fn verify_minisign_rejects_invalid_key_and_signature() {
        assert!(verify_minisign(b"hello", "bad", UPDATE_PUBLIC_KEY).is_err());
        assert!(verify_minisign(b"hello", "bad", "not-a-key").is_err());
    }

    const TEST_PUBLIC_KEY: &str = "RWQBAgMEBQYHCGa7R3XzJtRTBW5NJeZm4Pe+PtKWnFpWHC5SidoJEIe4";
    const TEST_MANIFEST: &[u8] = br#"{"version":"0.9.0","assets":{"pickforge-linux-x86_64":{"size":31,"sha256":"5952312b69ca2b402bb537688d21cb7b4a84e9d8a1f341beab4e9f7a67bbedff"}}}"#;
    const TEST_SIG: &str = "untrusted comment: test fixture signature\nRUQBAgMEBQYHCD6u1z6HyMrHFt2OeI8koQfpW959mBeGldvYOpeh83qXZWaqJG8rV6/Uor1rcnkTzfOODxkdiKkWHuoAa0PWjAo=\ntrusted comment: timestamp:1700000000\tfile:update.json\nhjocLv166ASCF7c0Q/ViSBT20475JkTbhPAKNit9TCZjGMxFmyQWcEwaRNrEbKnq3BmNb8SmMjQfwBrCMd35CQ==\n";
    const TEST_BINARY: &[u8] = b"#!/bin/sh\necho \"brontes 0.9.0\"\n";

    fn signed_fetcher(asset_bytes: Vec<u8>) -> FakeFetcher {
        let mut responses = HashMap::new();
        responses.insert(manifest_url(), TEST_MANIFEST.to_vec());
        responses.insert(
            download_url("0.9.0", "update.json.minisig"),
            TEST_SIG.as_bytes().to_vec(),
        );
        responses.insert(download_url("0.9.0", "pickforge-linux-x86_64"), asset_bytes);
        FakeFetcher { responses }
    }

    #[test]
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    fn single_notice_requires_a_signed_release_and_limits_even_failed_lookups() {
        let temp = TempDir::new().unwrap();
        let fetch = signed_fetcher(vec![]);
        let check = |now, key| single_notice(temp.path(), now, "0.7.1", &fetch, key);
        assert_eq!(check(1, UPDATE_PUBLIC_KEY), None);
        assert_eq!(check(2, TEST_PUBLIC_KEY), None);
        assert_eq!(check(86401, TEST_PUBLIC_KEY).as_deref(), Some("0.9.0"));
        assert_eq!(check(86402, TEST_PUBLIC_KEY), None);
    }

    #[test]
    fn verify_minisign_accepts_valid_prehashed_signature_and_rejects_tamper() {
        verify_minisign(TEST_MANIFEST, TEST_SIG, TEST_PUBLIC_KEY).unwrap();
        let mut tampered = TEST_MANIFEST.to_vec();
        tampered[0] = b' ';
        assert!(verify_minisign(&tampered, TEST_SIG, TEST_PUBLIC_KEY).is_err());
    }

    #[test]
    fn standalone_update_check_only_reports_current_and_available_without_writing() {
        let temp = TempDir::new().unwrap();
        let target = temp.path().join("pickforge");
        fs::write(&target, b"old-binary").unwrap();
        let fetcher = signed_fetcher(TEST_BINARY.to_vec());

        let available = run_standalone_update(
            &fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: true,
            },
        )
        .unwrap();
        assert_eq!(
            available,
            UpdateResult::Available {
                current: "0.7.1".into(),
                latest: "0.9.0".into(),
            }
        );
        assert_eq!(fs::read(&target).unwrap(), b"old-binary");

        let current = run_standalone_update(
            &fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.9.0",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: true,
            },
        )
        .unwrap();
        assert_eq!(
            current,
            UpdateResult::Current {
                version: "0.9.0".into(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn standalone_update_verifies_hash_and_replaces_binary_keeping_prev() {
        let temp = TempDir::new().unwrap();
        let target = temp.path().join("pickforge");
        fs::write(&target, b"old-binary").unwrap();
        let legacy = temp.path().join("pickforge.prev");
        fs::write(&legacy, b"unmarked").unwrap();

        let bad_fetcher = signed_fetcher(b"#!/bin/sh\necho \"corrupted!!!\"\n".to_vec());
        let err = run_standalone_update(
            &bad_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("does not match update.json"));
        assert_eq!(fs::read(&target).unwrap(), b"old-binary");

        let ok_fetcher = signed_fetcher(TEST_BINARY.to_vec());
        let result = run_standalone_update(
            &ok_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap();
        let prev = temp
            .path()
            .join(format!("{BACKUP_PREFIX}{}", sha256_hex(b"old-binary")));
        assert_eq!(fs::read(&legacy).unwrap(), b"unmarked");
        assert_eq!(
            result,
            UpdateResult::Updated {
                from: "0.7.1".into(),
                to: "0.9.0".into(),
                kept: vec![prev.to_string_lossy().to_string()],
            }
        );
        assert_eq!(fs::read(&target).unwrap(), TEST_BINARY);
        assert_eq!(fs::read(&prev).unwrap(), b"old-binary");

        // Simulating a second overlapping updater that started on 0.7.1: under
        // the lock it sees 0.9.0 already on disk and preserves `.prev`.
        let second = run_standalone_update(
            &ok_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap();
        assert_eq!(
            second,
            UpdateResult::Current {
                version: "0.9.0".into(),
            }
        );
        assert_eq!(fs::read(&prev).unwrap(), b"old-binary");
    }

    #[test]
    fn acquire_lock_blocks_concurrent_holder_and_recovers_after_drop() {
        let temp = TempDir::new().unwrap();
        let guard = acquire_lock(temp.path()).unwrap();
        let err = acquire_lock(temp.path())
            .err()
            .expect("lock should be held");
        assert!(err
            .to_string()
            .contains("another pickforge update is running"));
        drop(guard);
        assert!(acquire_lock(temp.path()).is_ok());
        #[cfg(unix)]
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
        #[cfg(not(unix))]
        assert!(temp.path().join(".pickforge-update.lock").is_file());
    }

    #[test]
    fn fake_fetcher_rejects_unverified_manifest_signature() {
        let manifest_bytes = br#"{"version":"0.8.0","assets":{}}"#.to_vec();
        let mut responses = HashMap::new();
        responses.insert(manifest_url(), manifest_bytes);
        responses.insert(
            download_url("0.8.0", "update.json.minisig"),
            b"untrusted comment: fake\nnot-a-sig\ntrusted comment: fake\nnot-global\n".to_vec(),
        );
        let fetcher = FakeFetcher { responses };
        let err = latest_release(&fetcher, UPDATE_PUBLIC_KEY).unwrap_err();
        assert!(err.to_string().contains("minisign"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn version_probes_retry_on_etxtbsy_until_writer_closes() {
        let temp = TempDir::new().unwrap();
        let script = temp.path().join("brontes");
        write_executable(&script, TEST_BINARY).unwrap();

        let hold_writer = |path: &Path| {
            let writer = OpenOptions::new().write(true).open(path).unwrap();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                drop(writer);
            })
        };

        let staged_holder = hold_writer(&script);
        probe_staged_version(&script, "0.9.0").unwrap();
        staged_holder.join().unwrap();

        let installed_holder = hold_writer(&script);
        assert_eq!(probe_installed_version(&script).as_deref(), Some("0.9.0"));
        installed_holder.join().unwrap();
    }
}
