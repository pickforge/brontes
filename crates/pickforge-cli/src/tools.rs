//! Executable discovery. Tools are only located on `PATH`, never executed, and
//! never passed through a shell.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::env::Environment;

/// The signed Linux bundle includes a private launcher and its runtime.
/// Other installations can use an existing Next.js MCP server on PATH.
pub fn bundled_nextjs() -> Option<String> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let root = crate::update::bundle_root(&exe)?;
    let launcher = root.join("bin/brontes-nextjs-mcp");
    if !launcher.symlink_metadata().ok()?.is_file()
        || !root.join("runtime/node").is_file()
        || !root
            .join("app/node_modules/next-devtools-mcp/dist/index.js")
            .is_file()
    {
        return None;
    }
    launcher.to_str().map(str::to_owned)
}

pub const NEXTJS_SETUP: &str = "Add next-devtools-mcp 0.4.2 to your project's development dependencies and put its node_modules/.bin on PATH for Brontes and your agent.";

/// Minimum Node.js version required by `next-devtools-mcp` (v20.19.0+).
pub const NEXTJS_MIN_NODE_VERSION: (u64, u64, u64) = (20, 19, 0);
pub const NEXTJS_MIN_NODE_VERSION_STR: &str = "20.19.0";
const NODE_VERSION_TIMEOUT: Duration = Duration::from_secs(3);

/// Outcome of checking the discovered `node` executable's version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeVersionCheck {
    Supported(String),
    Unsupported {
        found: String,
        minimum: &'static str,
    },
    Unreadable(String),
}

fn parse_node_version_triple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let core = stripped.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn read_child_node_version_with_timeout(
    node_path: &Path,
    timeout: Duration,
) -> Result<String, String> {
    let mut child = Command::new(node_path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take();
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(stdout) = stdout {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let res = stdout
                .take(256)
                .read_to_end(&mut buf)
                .map(|_| buf)
                .map_err(|error| error.to_string());
            let _ = tx.send(res);
        });
    } else {
        let _ = tx.send(Ok(Vec::new()));
    }
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timed out waiting for `node --version`".to_owned());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.to_string());
            }
        }
    };
    if !status.success() {
        return Err(format!("`node --version` exited with {status}"));
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let buf = rx
        .recv_timeout(remaining)
        .map_err(|_| "timed out waiting for `node --version`".to_owned())??;
    String::from_utf8(buf)
        .map(|s| s.trim().to_owned())
        .map_err(|error| error.to_string())
}

fn read_child_node_version(node_path: &Path) -> Result<String, String> {
    read_child_node_version_with_timeout(node_path, NODE_VERSION_TIMEOUT)
}

/// Verify that `node_path` reports a Node.js version at least `minimum`.
pub fn check_node_version(node_path: &Path, minimum: (u64, u64, u64)) -> NodeVersionCheck {
    let raw = match read_child_node_version(node_path) {
        Ok(version) => version,
        Err(reason) => return NodeVersionCheck::Unreadable(reason),
    };
    let Some(parsed) = parse_node_version_triple(&raw) else {
        return NodeVersionCheck::Unreadable(format!(
            "unexpected `node --version` output: {raw:?}"
        ));
    };
    if parsed >= minimum {
        NodeVersionCheck::Supported(raw)
    } else {
        NodeVersionCheck::Unsupported {
            found: raw,
            minimum: NEXTJS_MIN_NODE_VERSION_STR,
        }
    }
}

/// Locate `name` on the supplied `PATH`. Returns `None` when `PATH` is unset,
/// empty, or holds no match.
#[cfg(not(windows))]
pub fn find_on_path(env: &Environment, name: &str) -> Option<PathBuf> {
    let path = env.path()?;
    if path.is_empty() {
        return None;
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    which::which_in(name, Some(path), cwd).ok()
}

#[cfg(windows)]
pub fn find_on_path(env: &Environment, name: &str) -> Option<PathBuf> {
    let path = env.path()?;
    if path.is_empty() {
        return None;
    }
    let extensions = env
        .var("PATHEXT")
        .and_then(|value| value.to_str())
        .unwrap_or(".COM;.EXE;.BAT;.CMD");
    let extensions: Vec<&str> = extensions
        .split(';')
        .filter(|extension| extension.starts_with('.') && extension.len() > 1)
        .collect();
    let cwd = std::env::current_dir().ok();

    for directory in std::env::split_paths(path) {
        if directory.as_os_str().is_empty() {
            continue;
        }
        let directory = if directory.is_absolute() {
            directory
        } else if let Some(cwd) = &cwd {
            cwd.join(directory)
        } else {
            continue;
        };
        for extension in &extensions {
            let candidate = directory.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::read_child_node_version_with_timeout;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    #[test]
    fn node_version_probe_enforces_timeout_when_grandchild_holds_stdout_open() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join("node");
        std::fs::write(&shim, "#!/bin/sh\nprintf 'v22.0.0\\n'\nsleep 5 &\nexit 0\n").unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = Instant::now();
        let err = read_child_node_version_with_timeout(&shim, Duration::from_millis(250))
            .expect_err("stdout held open past deadline must time out");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "probe blocked past timeout: {:?}",
            started.elapsed()
        );
    }
}
