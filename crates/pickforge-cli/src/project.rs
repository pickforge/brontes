//! Project identity and framework detection.

use std::fmt;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};
use thiserror::Error;

const PROJECT_ID_HASH_LENGTH: usize = 16;
const PROJECT_ID_SLUG_LENGTH: usize = 40;
const PUBSPEC_MAX_BYTES: usize = 4 * 1024 * 1024;
const PUBSPEC_PARSE_STACK_BYTES: usize = 8 * 1024 * 1024;

/// Absolute path with `.`/`..` removed, without touching the filesystem.
fn lexically_absolute(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };

    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            other => resolved.push(other.as_os_str()),
        }
    }
    resolved
}

#[cfg(windows)]
pub(crate) fn normalize_windows_canonical_path(path: PathBuf) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    const VERBATIM_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const VERBATIM_UNC_PREFIX: &[u16] = &[
        b'\\' as u16,
        b'\\' as u16,
        b'?' as u16,
        b'\\' as u16,
        b'U' as u16,
        b'N' as u16,
        b'C' as u16,
        b'\\' as u16,
    ];

    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let normalized = if wide.starts_with(VERBATIM_UNC_PREFIX) {
        [vec![b'\\' as u16, b'\\' as u16], wide[8..].to_vec()].concat()
    } else if wide.starts_with(VERBATIM_PREFIX)
        && wide.get(4).is_some_and(|unit| {
            (*unit >= u16::from(b'A') && *unit <= u16::from(b'Z'))
                || (*unit >= u16::from(b'a') && *unit <= u16::from(b'z'))
        })
        && wide.get(5) == Some(&u16::from(b':'))
    {
        wide[4..].to_vec()
    } else {
        return path;
    };

    PathBuf::from(OsString::from_wide(&normalized))
}

#[cfg(not(windows))]
pub(crate) fn normalize_windows_canonical_path(path: PathBuf) -> PathBuf {
    path
}

/// Canonical form of a project path used for stable project-id derivation.
/// Resolves `.`/`..` before symlinks to match TypeScript's
/// `realpath(path.resolve(projectDir))`, then removes Windows' verbatim prefix.
/// Falls back to the lexical path when the directory does not exist.
pub fn canonical_project_path(project_dir: &Path) -> PathBuf {
    let absolute = lexically_absolute(project_dir);
    let canonical = std::fs::canonicalize(&absolute).unwrap_or(absolute);
    normalize_windows_canonical_path(canonical)
}

fn sanitize_slug(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "project" } else { slug };
    slug.chars().take(PROJECT_ID_SLUG_LENGTH).collect()
}

/// Lowercase hex of the SHA-256 digest of `bytes`.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ProjectIdentityError {
    #[error("project path is not valid UTF-8 and cannot match the TypeScript project-id contract")]
    NonUtf8Path,
}

/// Stable per-project id: a readable slug of the directory basename plus the
/// leading hex of a SHA-256 digest over the canonical path. Must stay
/// byte-identical to PickLab's TypeScript `deriveProjectId`. Paths that cannot
/// be represented by that string-based contract fail instead of colliding.
pub fn derive_project_id(canonical_path: &Path) -> Result<String, ProjectIdentityError> {
    let canonical = canonical_path
        .to_str()
        .ok_or(ProjectIdentityError::NonUtf8Path)?;
    let hash: String = sha256_hex(canonical.as_bytes())
        .chars()
        .take(PROJECT_ID_HASH_LENGTH)
        .collect();
    let basename = canonical_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    Ok(format!("{}-{hash}", sanitize_slug(basename)))
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameworkError {
    #[error("no pubspec.yaml found")]
    PubspecMissing,
    #[error("pubspec.yaml could not be read: {0}")]
    PubspecUnreadable(String),
    #[error("pubspec.yaml is not valid YAML: {0}")]
    PubspecMalformed(String),
    #[error("pubspec.yaml has no dependencies.flutter.sdk: flutter entry")]
    NotFlutter,
}

// Only strings and mappings are needed for detection. Consume every other
// value, including collection keys, so the parser still validates the whole file.
enum PubspecValue {
    Null,
    String(String),
    Sequence(Vec<Self>),
    Mapping(Vec<(Self, Self)>),
    Other,
}

impl PubspecValue {
    fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Mapping(entries) => entries
                .iter()
                .find_map(|(candidate, value)| (candidate.as_str() == Some(key)).then_some(value)),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for PubspecValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ValueVisitor;

        impl<'de> Visitor<'de> for ValueVisitor {
            type Value = PubspecValue;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a YAML value")
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(PubspecValue::Null)
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(PubspecValue::Null)
            }

            fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(PubspecValue::String(value.to_owned()))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(PubspecValue::String(value))
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut sequence: A,
            ) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = sequence.next_element::<PubspecValue>()? {
                    items.push(item);
                }
                Ok(PubspecValue::Sequence(items))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut mapping: A) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = mapping.next_entry::<PubspecValue, PubspecValue>()? {
                    entries.push(entry);
                }
                Ok(PubspecValue::Mapping(entries))
            }
        }

        deserializer.deserialize_any(ValueVisitor)
    }
}

/// Detect a Flutter project by parsing `pubspec.yaml` structurally: only a
/// `dependencies.flutter.sdk: flutter` entry counts.
pub fn detect_flutter(project_dir: &Path) -> Result<(), FrameworkError> {
    let pubspec_path = project_dir.join("pubspec.yaml");
    let file = match open_regular_nonblocking(&pubspec_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(FrameworkError::PubspecMissing)
        }
        Err(error) => return Err(FrameworkError::PubspecUnreadable(error.to_string())),
    };

    // Bound the read before allocating or parsing attacker-controlled contents.
    let mut raw = Vec::new();
    file.take((PUBSPEC_MAX_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?;
    if raw.len() > PUBSPEC_MAX_BYTES {
        return Err(FrameworkError::PubspecMalformed(format!(
            "input exceeds {PUBSPEC_MAX_BYTES} bytes"
        )));
    }
    let raw = String::from_utf8(raw)
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?;

    // Recursive Serde visitors can exhaust Windows' 1 MiB main-thread stack
    // before reaching the depth budget. Parse and drop values on a fixed stack.
    // A debug build uses about 22 KiB per nesting level, so 8 MiB covers the
    // max_depth of 64 below with about 5x headroom. Resize both together.
    std::thread::Builder::new()
        .name("pubspec-parser".to_owned())
        .stack_size(PUBSPEC_PARSE_STACK_BYTES)
        .spawn(move || parse_pubspec(&raw))
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?
        .join()
        .map_err(|_| FrameworkError::PubspecUnreadable("internal YAML parser error".to_owned()))?
}

fn parse_pubspec(raw: &str) -> Result<(), FrameworkError> {
    let options = serde_saphyr::options! {
        budget: serde_saphyr::budget! {
            max_depth: 64,
            flow_nesting_limit: 64,
            max_documents: 1,
            max_events: 100_000,
            max_nodes: 50_000,
            max_aliases: 1_000,
            max_anchors: 1_000,
            max_recorded_anchor_events: 100_000,
            max_recorded_anchor_bytes: PUBSPEC_MAX_BYTES,
            max_total_scalar_bytes: PUBSPEC_MAX_BYTES,
        },
        alias_limits: serde_saphyr::alias_limits! {
            max_total_replayed_events: 100_000,
            max_replay_stack_depth: 32,
            max_alias_expansions_per_anchor: 1_000,
        },
        duplicate_keys: serde_saphyr::DuplicateKeyPolicy::Error,
        merge_keys: serde_saphyr::MergeKeyPolicy::AsOrdinary,
        strict_booleans: true,
        reject_unsupported_tags: true,
        // Preserve scalar spelling instead of decoding a binary SDK into "flutter".
        ignore_binary_tag_for_string: true,
        reject_non_finite_typeless_float: false,
        emit_comments: false,
        with_snippet: false,
    };
    // A generic value also validates unknown fields, including recursive aliases
    // that typed structs can skip. Parse the whole stream with a one-document
    // budget so malformed content after `...` also fails. Empty YAML is not Flutter.
    let pubspecs = serde_saphyr::from_multiple_with_options::<PubspecValue>(raw, options)
        .map_err(|error| FrameworkError::PubspecMalformed(error.to_string()))?;
    let sdk = pubspecs
        .first()
        .and_then(|pubspec| pubspec.get("dependencies"))
        .and_then(|dependencies| dependencies.get("flutter"))
        .and_then(|flutter| flutter.get("sdk"))
        .and_then(PubspecValue::as_str);

    if sdk == Some("flutter") {
        Ok(())
    } else {
        Err(FrameworkError::NotFlutter)
    }
}

const GRADLE_MAX_BYTES: usize = 256 * 1024;
const PACKAGE_JSON_MAX_BYTES: usize = 1024 * 1024;
const MONOREPO_SCAN_LIMIT: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Framework {
    Flutter,
    Android,
    Nextjs,
}

impl fmt::Display for Framework {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Flutter => "flutter",
            Self::Android => "android",
            Self::Nextjs => "nextjs",
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectDetection {
    Single(Framework),
    AmbiguousRoot(Vec<Framework>),
    AmbiguousChildren(Vec<Framework>),
    None,
}

fn open_regular_nonblocking(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok(file)
}

#[derive(Debug, PartialEq, Eq)]
enum GradleToken {
    Ident(String),
    Str(String),
    Number,
    PostfixOp,
    Punct(char),
}

const MAX_GRADLE_INTERP_DEPTH: usize = 32;

fn skip_gradle_interp(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    is_kotlin: bool,
    depth: usize,
) {
    if depth >= MAX_GRADLE_INTERP_DEPTH {
        return;
    }
    let mut braces = 1usize;
    let mut prev: Option<GradleToken> = None;
    while braces > 0 {
        let Some(ch) = chars.next() else {
            break;
        };
        if ch.is_whitespace() {
            continue;
        }
        let Some(token) = next_gradle_token(ch, chars, prev.as_ref(), is_kotlin, depth + 1) else {
            continue;
        };
        if token == GradleToken::Punct('{') {
            braces += 1;
        } else if token == GradleToken::Punct('}') {
            braces -= 1;
        }
        prev = Some(token);
    }
}

fn push_gradle_triple_char(
    value: &mut String,
    ch: char,
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) {
    if !is_kotlin && ch == '\\' {
        if let Some(escaped) = chars.next() {
            value.push(escaped);
        }
    } else if quote == '"' && ch == '$' && chars.peek() == Some(&'{') {
        chars.next();
        skip_gradle_interp(chars, is_kotlin, depth);
        value.push('\0');
    } else {
        value.push(ch);
    }
}

fn read_gradle_triple_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) -> String {
    let mut value = String::new();
    let mut run = 0usize;
    while let Some(ch) = chars.next() {
        if ch == quote {
            run += 1;
            if run == 3 {
                while chars.peek() == Some(&quote) {
                    chars.next();
                    value.push(quote);
                }
                return value;
            }
            continue;
        }
        value.extend(std::iter::repeat_n(quote, run));
        run = 0;
        push_gradle_triple_char(&mut value, ch, chars, quote, is_kotlin, depth);
    }
    value
}

fn read_gradle_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) -> String {
    if chars.peek() == Some(&quote) {
        chars.next();
        if chars.peek() == Some(&quote) {
            chars.next();
            return read_gradle_triple_string(chars, quote, is_kotlin, depth);
        }
        return String::new();
    }
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(escaped) = chars.next() {
                value.push(escaped);
            }
        } else if quote == '"' && ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, is_kotlin, depth);
            value.push('\0');
        } else if ch == quote {
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn skip_gradle_block_comment(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, nested: bool) {
    let mut depth = 1usize;
    while depth > 0 {
        match chars.next() {
            Some('/') if nested && chars.peek() == Some(&'*') => {
                chars.next();
                depth += 1;
            }
            Some('*') if chars.peek() == Some(&'/') => {
                chars.next();
                depth -= 1;
            }
            None => break,
            _ => {}
        }
    }
}

fn skip_gradle_comment(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    is_kotlin: bool,
) -> bool {
    if chars.peek() == Some(&'/') {
        for c in chars.by_ref() {
            if c == '\n' {
                break;
            }
        }
        return true;
    }
    if chars.peek() == Some(&'*') {
        chars.next();
        skip_gradle_block_comment(chars, is_kotlin);
        return true;
    }
    false
}

fn read_groovy_slashy_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    depth: usize,
) -> String {
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek() == Some(&'/') {
            chars.next();
            value.push('/');
        } else if ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, false, depth);
            value.push('\0');
        } else if ch == '/' {
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn read_groovy_dollar_slashy(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    depth: usize,
) -> String {
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '$' && matches!(chars.peek(), Some('$' | '/')) {
            value.push(chars.next().unwrap());
        } else if ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, false, depth);
            value.push('\0');
        } else if ch == '/' && chars.peek() == Some(&'$') {
            chars.next();
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn can_start_groovy_slashy(prev: Option<&GradleToken>) -> bool {
    match prev {
        None => true,
        Some(GradleToken::Punct(p)) => !matches!(p, ')' | ']' | '}'),
        Some(GradleToken::Ident(name)) => {
            matches!(name.as_str(), "return" | "case" | "in" | "assert" | "throw")
        }
        Some(GradleToken::Str(_) | GradleToken::Number | GradleToken::PostfixOp) => false,
    }
}

fn skip_gradle_number(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(&next) = chars.peek() {
        if !(next.is_ascii_alphanumeric() || next == '_') {
            break;
        }
        chars.next();
    }
}

fn read_gradle_ident(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, first: char) -> String {
    let mut ident = String::from(first);
    while let Some(&next) = chars.peek() {
        if !(next.is_alphanumeric() || next == '_' || next == '$') {
            break;
        }
        ident.push(next);
        chars.next();
    }
    ident
}

fn next_gradle_token(
    ch: char,
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    prev: Option<&GradleToken>,
    is_kotlin: bool,
    depth: usize,
) -> Option<GradleToken> {
    if ch == '/' && skip_gradle_comment(chars, is_kotlin) {
        return None;
    }
    if !is_kotlin && ch == '/' && can_start_groovy_slashy(prev) {
        return Some(GradleToken::Str(read_groovy_slashy_string(chars, depth)));
    }
    if !is_kotlin && ch == '$' && chars.peek() == Some(&'/') {
        chars.next();
        return Some(GradleToken::Str(read_groovy_dollar_slashy(chars, depth)));
    }
    if matches!(ch, '"' | '\'') {
        return Some(GradleToken::Str(read_gradle_string(
            chars, ch, is_kotlin, depth,
        )));
    }
    if matches!(ch, '+' | '-') && chars.peek() == Some(&ch) {
        chars.next();
        return Some(if !can_start_groovy_slashy(prev) {
            GradleToken::PostfixOp
        } else {
            GradleToken::Punct(ch)
        });
    }
    if ch.is_ascii_digit() {
        skip_gradle_number(chars);
        return Some(GradleToken::Number);
    }
    if ch.is_alphabetic() || ch == '_' || ch == '$' {
        return Some(GradleToken::Ident(read_gradle_ident(chars, ch)));
    }
    Some(GradleToken::Punct(ch))
}

fn tokenize_gradle(text: &str, is_kotlin: bool) -> Vec<GradleToken> {
    let mut tokens = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_whitespace() {
            continue;
        }
        if let Some(token) = next_gradle_token(ch, &mut chars, tokens.last(), is_kotlin, 0) {
            tokens.push(token);
        }
    }
    tokens
}

fn is_android_plugin_id(token: &GradleToken) -> bool {
    matches!(
        token,
        GradleToken::Str(s) if s == "com.android.application" || s == "com.android.library"
    )
}

fn is_complete_plugin_arg(next: Option<&GradleToken>, in_parens: bool) -> bool {
    if in_parens {
        matches!(next, Some(GradleToken::Punct(')' | ',')))
    } else {
        matches!(
            next,
            None | Some(GradleToken::Punct(',' | ';' | '}') | GradleToken::Ident(_))
        )
    }
}

fn is_id_call_close(tokens: &[GradleToken], after_arg: usize, is_kotlin: bool) -> bool {
    matches!(tokens.get(after_arg), Some(GradleToken::Punct(')')))
        || (is_kotlin
            && matches!(
                tokens.get(after_arg..after_arg + 2),
                Some([GradleToken::Punct(','), GradleToken::Punct(')')])
            ))
}

fn is_plugin_declaration_at(tokens: &[GradleToken], i: usize, is_kotlin: bool) -> bool {
    match tokens.get(i) {
        Some(GradleToken::Ident(name)) if name == "id" => match tokens.get(i + 1) {
            Some(GradleToken::Punct('(')) => {
                tokens.get(i + 2).is_some_and(is_android_plugin_id)
                    && is_id_call_close(tokens, i + 3, is_kotlin)
            }
            Some(next) => {
                is_android_plugin_id(next) && is_complete_plugin_arg(tokens.get(i + 2), false)
            }
            None => false,
        },
        Some(GradleToken::Ident(name)) if name == "apply" => {
            matches!(
                tokens.get(i + 1..i + 5),
                Some([GradleToken::Punct('('), GradleToken::Ident(p), GradleToken::Punct('='), arg])
                    if p == "plugin"
                        && is_android_plugin_id(arg)
                        && is_complete_plugin_arg(tokens.get(i + 5), true)
            ) || matches!(
                tokens.get(i + 1..i + 4),
                Some([GradleToken::Ident(p), GradleToken::Punct(':'), arg])
                    if p == "plugin"
                        && is_android_plugin_id(arg)
                        && is_complete_plugin_arg(tokens.get(i + 4), false)
            )
        }
        _ => false,
    }
}

fn has_android_plugin_declaration(text: &str, is_kotlin: bool) -> bool {
    let tokens = tokenize_gradle(text, is_kotlin);
    (0..tokens.len()).any(|i| is_plugin_declaration_at(&tokens, i, is_kotlin))
}

fn file_contains_android_plugin(path: &Path) -> bool {
    let Ok(file) = open_regular_nonblocking(path) else {
        return false;
    };
    let mut raw = Vec::new();
    if file
        .take(GRADLE_MAX_BYTES as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        return false;
    }
    let Ok(text) = std::str::from_utf8(&raw) else {
        return false;
    };
    let is_kotlin = path.extension().and_then(|ext| ext.to_str()) == Some("kts");
    has_android_plugin_declaration(text, is_kotlin)
}

/// Cautiously detect a standalone native Android Gradle project at `project_dir`.
/// Requires a Gradle root file (`settings.gradle[.kts]` or `build.gradle[.kts]`)
/// alongside an Android manifest or Android Gradle plugin declaration at root or
/// `app/`, so a Flutter repo's `android/` subfolder never false-matches.
pub fn detect_android(project_dir: &Path) -> bool {
    let has_gradle_root = [
        "settings.gradle",
        "settings.gradle.kts",
        "build.gradle",
        "build.gradle.kts",
    ]
    .iter()
    .any(|name| project_dir.join(name).is_file());
    if !has_gradle_root {
        return false;
    }
    if project_dir
        .join("app/src/main/AndroidManifest.xml")
        .is_file()
        || project_dir.join("src/main/AndroidManifest.xml").is_file()
    {
        return true;
    }
    [
        "build.gradle",
        "build.gradle.kts",
        "app/build.gradle",
        "app/build.gradle.kts",
    ]
    .iter()
    .any(|rel| file_contains_android_plugin(&project_dir.join(rel)))
}

const NEXTJS_MIN_MAJOR: u64 = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreId {
    Numeric(u64),
    AlphaNum(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNum(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNum(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNum(a), Self::AlphaNum(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemverVersion {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<PreId>,
}

impl SemverVersion {
    const fn release(major: u64, minor: u64, patch: u64) -> Self {
        Self {
            major,
            minor,
            patch,
            pre: Vec::new(),
        }
    }

    fn pre_zero(major: u64, minor: u64, patch: u64) -> Self {
        Self {
            major,
            minor,
            patch,
            pre: vec![PreId::Numeric(0)],
        }
    }

    const fn tuple(&self) -> (u64, u64, u64) {
        (self.major, self.minor, self.patch)
    }
}

impl Ord for SemverVersion {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.tuple().cmp(&other.tuple()).then_with(|| {
            match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            }
        })
    }
}

impl PartialOrd for SemverVersion {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PartialVersion {
    major: u64,
    minor: Option<u64>,
    patch: Option<u64>,
    pre: Vec<PreId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CmpOp {
    Ge,
    Gt,
    Le,
    Lt,
    Eq,
}

#[derive(Debug, Clone)]
struct PrimitiveCmp {
    op: CmpOp,
    version: SemverVersion,
    explicit_pre: bool,
}

impl PrimitiveCmp {
    fn new(op: CmpOp, version: SemverVersion, explicit_pre: bool) -> Self {
        Self {
            op,
            version,
            explicit_pre,
        }
    }

    fn matches(&self, candidate: &SemverVersion) -> bool {
        match self.op {
            CmpOp::Ge => candidate >= &self.version,
            CmpOp::Gt => candidate > &self.version,
            CmpOp::Le => candidate <= &self.version,
            CmpOp::Lt => candidate < &self.version,
            CmpOp::Eq => candidate == &self.version,
        }
    }

    fn lower_candidate(&self) -> Option<SemverVersion> {
        match self.op {
            CmpOp::Eq | CmpOp::Ge => Some(self.version.clone()),
            CmpOp::Gt if self.version.pre.is_empty() => Some(SemverVersion::release(
                self.version.major,
                self.version.minor,
                self.version.patch.checked_add(1)?,
            )),
            CmpOp::Gt => {
                let mut pre = self.version.pre.clone();
                pre.push(PreId::Numeric(0));
                Some(SemverVersion {
                    major: self.version.major,
                    minor: self.version.minor,
                    patch: self.version.patch,
                    pre,
                })
            }
            CmpOp::Le | CmpOp::Lt => None,
        }
    }
}

fn parse_semver_num(part: &str) -> Option<u64> {
    if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
        return None;
    }
    if !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

fn is_wildcard_part(part: &str) -> bool {
    matches!(part, "x" | "X" | "*")
}

fn valid_semver_meta(meta: &str) -> bool {
    !meta.is_empty()
        && meta
            .split('.')
            .all(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn parse_prerelease_ids(raw: &str) -> Option<Vec<PreId>> {
    if raw.is_empty() {
        return None;
    }
    let mut ids = Vec::new();
    for id in raw.split('.') {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return None;
        }
        if id.bytes().all(|b| b.is_ascii_digit()) {
            ids.push(PreId::Numeric(parse_semver_num(id)?));
        } else {
            ids.push(PreId::AlphaNum(id.to_owned()));
        }
    }
    Some(ids)
}

fn strip_version_suffixes(raw: &str) -> Option<(&str, Vec<PreId>)> {
    let (without_build, build) = match raw.split_once('+') {
        Some((head, tail)) => (head, Some(tail)),
        None => (raw, None),
    };
    if let Some(meta) = build {
        if !valid_semver_meta(meta) {
            return None;
        }
    }
    match without_build.split_once('-') {
        Some((core, pre)) => Some((core, parse_prerelease_ids(pre)?)),
        None => Some((without_build, Vec::new())),
    }
}

fn parse_partial_version(raw: &str) -> Option<PartialVersion> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V', '=']);
    if trimmed.is_empty() {
        return None;
    }
    let (core, pre) = strip_version_suffixes(trimmed)?;
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let major = parse_semver_num(parts[0])?;
    let minor = match parts.get(1).copied() {
        None => None,
        Some(p) if is_wildcard_part(p) => None,
        Some(p) => Some(parse_semver_num(p)?),
    };
    let patch = match parts.get(2).copied() {
        None => None,
        Some(p) if is_wildcard_part(p) => None,
        Some(p) => {
            minor?;
            Some(parse_semver_num(p)?)
        }
    };
    if !pre.is_empty() && patch.is_none() {
        return None;
    }
    Some(PartialVersion {
        major,
        minor,
        patch,
        pre,
    })
}

fn partial_lower_version(v: &PartialVersion) -> SemverVersion {
    SemverVersion {
        major: v.major,
        minor: v.minor.unwrap_or(0),
        patch: v.patch.unwrap_or(0),
        pre: v.pre.clone(),
    }
}

fn partial_upper_exclusive(v: &PartialVersion) -> Option<SemverVersion> {
    match (v.minor, v.patch) {
        (None, _) => Some(SemverVersion::pre_zero(v.major.checked_add(1)?, 0, 0)),
        (Some(minor), None) => Some(SemverVersion::pre_zero(v.major, minor.checked_add(1)?, 0)),
        (Some(_), Some(_)) => None,
    }
}

fn caret_comparators(v: &PartialVersion) -> Option<Vec<PrimitiveCmp>> {
    let lower = partial_lower_version(v);
    let upper = if v.major > 0 {
        SemverVersion::pre_zero(v.major.checked_add(1)?, 0, 0)
    } else if let Some(minor) = v.minor.filter(|&m| m > 0) {
        SemverVersion::pre_zero(0, minor.checked_add(1)?, 0)
    } else if let Some(patch) = v.patch {
        SemverVersion::pre_zero(0, 0, patch.checked_add(1)?)
    } else {
        SemverVersion::pre_zero(0, 1, 0)
    };
    let has_pre = !lower.pre.is_empty();
    Some(vec![
        PrimitiveCmp::new(CmpOp::Ge, lower, has_pre),
        PrimitiveCmp::new(CmpOp::Lt, upper, false),
    ])
}

fn tilde_comparators(v: &PartialVersion) -> Option<Vec<PrimitiveCmp>> {
    let lower = partial_lower_version(v);
    let upper = match v.minor {
        Some(minor) => SemverVersion::pre_zero(v.major, minor.checked_add(1)?, 0),
        None => SemverVersion::pre_zero(v.major.checked_add(1)?, 0, 0),
    };
    let has_pre = !lower.pre.is_empty();
    Some(vec![
        PrimitiveCmp::new(CmpOp::Ge, lower, has_pre),
        PrimitiveCmp::new(CmpOp::Lt, upper, false),
    ])
}

fn exact_or_xrange_comparators(v: &PartialVersion) -> Vec<PrimitiveCmp> {
    let lower = partial_lower_version(v);
    if let Some(upper) = partial_upper_exclusive(v) {
        vec![
            PrimitiveCmp::new(CmpOp::Ge, lower, false),
            PrimitiveCmp::new(CmpOp::Lt, upper, false),
        ]
    } else {
        let has_pre = !lower.pre.is_empty();
        vec![PrimitiveCmp::new(CmpOp::Eq, lower, has_pre)]
    }
}

fn gt_comparators(v: &PartialVersion) -> Option<Vec<PrimitiveCmp>> {
    match (v.minor, v.patch) {
        (None, _) => Some(vec![PrimitiveCmp::new(
            CmpOp::Ge,
            SemverVersion::release(v.major.checked_add(1)?, 0, 0),
            false,
        )]),
        (Some(minor), None) => Some(vec![PrimitiveCmp::new(
            CmpOp::Ge,
            SemverVersion::release(v.major, minor.checked_add(1)?, 0),
            false,
        )]),
        (Some(_), Some(_)) => {
            let lower = partial_lower_version(v);
            let has_pre = !lower.pre.is_empty();
            Some(vec![PrimitiveCmp::new(CmpOp::Gt, lower, has_pre)])
        }
    }
}

fn lt_comparators(v: &PartialVersion) -> Vec<PrimitiveCmp> {
    if v.minor.is_none() || v.patch.is_none() {
        vec![PrimitiveCmp::new(
            CmpOp::Lt,
            SemverVersion::pre_zero(v.major, v.minor.unwrap_or(0), v.patch.unwrap_or(0)),
            false,
        )]
    } else {
        let upper = partial_lower_version(v);
        let has_pre = !upper.pre.is_empty();
        vec![PrimitiveCmp::new(CmpOp::Lt, upper, has_pre)]
    }
}

fn le_comparators(v: &PartialVersion) -> Vec<PrimitiveCmp> {
    if let Some(upper) = partial_upper_exclusive(v) {
        vec![PrimitiveCmp::new(CmpOp::Lt, upper, false)]
    } else {
        let upper = partial_lower_version(v);
        let has_pre = !upper.pre.is_empty();
        vec![PrimitiveCmp::new(CmpOp::Le, upper, has_pre)]
    }
}

fn parse_comparator(token: &str) -> Option<Vec<PrimitiveCmp>> {
    let (op, rest) = if let Some(r) = token.strip_prefix(">=") {
        (">=", r)
    } else if let Some(r) = token.strip_prefix("<=") {
        ("<=", r)
    } else if let Some(r) = token.strip_prefix('>') {
        (">", r)
    } else if let Some(r) = token.strip_prefix('<') {
        ("<", r)
    } else if let Some(r) = token.strip_prefix('^') {
        ("^", r)
    } else if let Some(r) = token.strip_prefix('~') {
        ("~", r)
    } else if let Some(r) = token.strip_prefix('=') {
        ("=", r)
    } else {
        ("", token)
    };
    let v = parse_partial_version(rest)?;
    match op {
        "^" => caret_comparators(&v),
        "~" => tilde_comparators(&v),
        ">=" => {
            let lower = partial_lower_version(&v);
            let has_pre = !lower.pre.is_empty();
            Some(vec![PrimitiveCmp::new(CmpOp::Ge, lower, has_pre)])
        }
        ">" => gt_comparators(&v),
        "<" => Some(lt_comparators(&v)),
        "<=" => Some(le_comparators(&v)),
        _ => Some(exact_or_xrange_comparators(&v)),
    }
}

fn tokenize_comparators(branch: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut iter = branch.split_whitespace().peekable();
    while let Some(part) = iter.next() {
        if matches!(part, ">=" | "<=" | ">" | "<" | "^" | "~" | "=") {
            let next = iter.next()?;
            out.push(format!("{part}{next}"));
        } else {
            out.push(part.to_owned());
        }
    }
    (!out.is_empty()).then_some(out)
}

fn is_valid_witness(candidate: &SemverVersion, cmps: &[PrimitiveCmp]) -> bool {
    if !cmps.iter().all(|cmp| cmp.matches(candidate)) {
        return false;
    }
    candidate.pre.is_empty()
        || cmps
            .iter()
            .any(|cmp| cmp.explicit_pre && cmp.version.tuple() == candidate.tuple())
}

fn comparators_guarantee_nextjs_16_plus(cmps: &[PrimitiveCmp]) -> bool {
    let Some(base_lower) = cmps.iter().filter_map(PrimitiveCmp::lower_candidate).max() else {
        return false;
    };
    let mut candidates = vec![base_lower];
    for cmp in cmps {
        if cmp.explicit_pre {
            candidates.push(SemverVersion::pre_zero(
                cmp.version.major,
                cmp.version.minor,
                cmp.version.patch,
            ));
            candidates.push(cmp.version.clone());
        }
    }
    let Some(min_valid) = candidates
        .into_iter()
        .filter(|cand| is_valid_witness(cand, cmps))
        .min()
    else {
        return false;
    };
    min_valid.major >= NEXTJS_MIN_MAJOR
}

fn hyphen_branch_is_nextjs_16_plus(left: &str, right: &str) -> bool {
    let (Some(lo), Some(hi)) = (parse_partial_version(left), parse_partial_version(right)) else {
        return false;
    };
    let lower = partial_lower_version(&lo);
    let mut cmps = vec![PrimitiveCmp::new(CmpOp::Ge, lower, !lo.pre.is_empty())];
    cmps.extend(le_comparators(&hi));
    comparators_guarantee_nextjs_16_plus(&cmps)
}

fn branch_is_nextjs_16_plus(branch: &str) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() {
        return false;
    }
    if let Some((left, right)) = trimmed.split_once(" - ") {
        if right.contains(" - ") {
            return false;
        }
        return hyphen_branch_is_nextjs_16_plus(left, right);
    }
    let Some(tokens) = tokenize_comparators(trimmed) else {
        return false;
    };
    let mut cmps = Vec::new();
    for token in &tokens {
        let Some(parsed) = parse_comparator(token) else {
            return false;
        };
        cmps.extend(parsed);
    }
    comparators_guarantee_nextjs_16_plus(&cmps)
}

/// Whether an npm semver version range for `next` strictly guarantees Next.js
/// 16 or newer across every union branch.
pub fn is_nextjs_16_or_newer(spec: &str) -> bool {
    let mut count = 0usize;
    for branch in spec.split("||") {
        count += 1;
        if !branch_is_nextjs_16_plus(branch) {
            return false;
        }
    }
    count > 0
}

fn is_selector_gt_separator(rest: &str) -> bool {
    let after = rest.trim_start();
    if after.starts_with(['v', 'V']) && after.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
        return false;
    }
    matches!(
        after.as_bytes().first().copied(),
        Some(b'a'..=b'z' | b'A'..=b'Z' | b'@' | b'*' | b'_')
    )
}

fn last_override_selector_segment(key: &str) -> &str {
    let trimmed = key.trim();
    let bytes = trimmed.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'>' && is_selector_gt_separator(&trimmed[i + 1..]) {
            start = i + 1;
        } else if b == b'/' {
            let prefix = trimmed[start..i].trim_start();
            if !prefix.starts_with('@') || prefix.contains('/') {
                start = i + 1;
            }
        }
    }
    trimmed[start..].trim()
}

fn override_key_targets_next(key: &str) -> bool {
    let target = last_override_selector_segment(key);
    target == "next" || target.starts_with("next@")
}

fn collect_json_override_next_specs(
    val: &serde_json::Value,
    specs: &mut Vec<String>,
    depth: usize,
) -> Option<()> {
    if depth > 16 {
        return None;
    }
    let Some(map) = val.as_object() else {
        return Some(());
    };
    for (key, entry) in map {
        if override_key_targets_next(key) {
            match entry {
                serde_json::Value::String(spec) => specs.push(spec.clone()),
                serde_json::Value::Object(nested) => {
                    if let Some(dot) = nested.get(".") {
                        specs.push(dot.as_str()?.to_owned());
                    }
                    collect_json_override_next_specs(entry, specs, depth + 1)?;
                }
                _ => return None,
            }
        } else if entry.is_object() {
            collect_json_override_next_specs(entry, specs, depth + 1)?;
        }
    }
    Some(())
}

fn read_package_json_next_specs(
    root: &serde_json::Map<String, serde_json::Value>,
) -> Option<Vec<String>> {
    let mut specs = Vec::new();
    for section in ["dependencies", "devDependencies"] {
        let Some(entry) = root.get(section).and_then(|deps| deps.as_object()) else {
            continue;
        };
        if let Some(next_val) = entry.get("next") {
            let spec = next_val.as_str()?;
            specs.push(spec.to_owned());
        }
    }
    if specs.is_empty() {
        return None;
    }
    // npm resolves `optionalDependencies` with precedence over `dependencies`;
    // decline auto-detection if an overriding `optionalDependencies.next` entry
    // is present and does not also guarantee Next.js 16+.
    if let Some(opt_next) = root
        .get("optionalDependencies")
        .and_then(|deps| deps.as_object())
        .and_then(|deps| deps.get("next"))
    {
        specs.push(opt_next.as_str()?.to_owned());
    }
    let override_specs = read_package_json_non_resolution_overrides(root)?;
    specs.extend(override_specs);
    Some(specs)
}

fn read_bounded_utf8_file(path: &Path, max_bytes: usize) -> Option<String> {
    let file = open_regular_nonblocking(path).ok()?;
    let mut raw = Vec::new();
    file.take((max_bytes + 1) as u64)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() > max_bytes {
        return None;
    }
    String::from_utf8(raw).ok()
}

fn merge_yaml_value<'a>(
    value: &'a PubspecValue,
    out: &mut std::collections::BTreeMap<&'a str, &'a PubspecValue>,
    depth: usize,
) -> bool {
    match value {
        PubspecValue::Mapping(merged) => {
            let Some(resolved) = resolve_yaml_mapping(merged, depth + 1) else {
                return false;
            };
            for (k, v) in resolved {
                out.entry(k).or_insert(v);
            }
            true
        }
        PubspecValue::Sequence(items) => items.iter().all(|item| {
            matches!(item, PubspecValue::Mapping(_)) && merge_yaml_value(item, out, depth)
        }),
        _ => false,
    }
}

fn resolve_yaml_mapping(
    entries: &[(PubspecValue, PubspecValue)],
    depth: usize,
) -> Option<std::collections::BTreeMap<&str, &PubspecValue>> {
    if depth > 8 {
        return None;
    }
    let mut out = std::collections::BTreeMap::new();
    for (key, value) in entries {
        if let Some(key_str) = key.as_str().filter(|k| *k != "<<") {
            out.insert(key_str, value);
        }
    }
    for (key, value) in entries {
        if key.as_str() == Some("<<") && !merge_yaml_value(value, &mut out, depth) {
            return None;
        }
    }
    Some(out)
}

const MAX_BRACE_EXPANSIONS: usize = 64;
type BraceGroup<'a> = (usize, usize, Vec<&'a str>);

fn scan_brace_group(pattern: &str, open_idx: usize) -> Result<(usize, Vec<&str>), ()> {
    let bytes = pattern.as_bytes();
    let (mut depth, mut seg_start, mut alts) = (0usize, open_idx + 1, Vec::new());
    for (i, &b) in bytes.iter().enumerate().skip(open_idx) {
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                alts.push(&pattern[seg_start..i]);
                return Ok((i, alts));
            }
        } else if b == b',' && depth == 1 {
            alts.push(&pattern[seg_start..i]);
            seg_start = i + 1;
        }
    }
    Err(())
}

fn find_brace_group(pattern: &str) -> Result<Option<BraceGroup<'_>>, ()> {
    let bytes = pattern.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'}' {
            return Err(());
        }
        if bytes[i] == b'{' {
            let (end, alts) = scan_brace_group(pattern, i)?;
            if alts.len() >= 2 {
                return Ok(Some((i, end, alts)));
            }
            let inner = &pattern[i + 1..end];
            if inner.contains("..") || inner.contains('{') {
                return Err(());
            }
            i = end + 1;
            continue;
        }
        i += 1;
    }
    Ok(None)
}

fn expand_brace_patterns(pattern: &str, depth: usize, out: &mut Vec<String>) -> Result<(), ()> {
    if out.len() >= MAX_BRACE_EXPANSIONS {
        return Err(());
    }
    let Some((start, end, alts)) = find_brace_group(pattern)? else {
        out.push(pattern.to_owned());
        return Ok(());
    };
    if depth >= 4 || out.len() + alts.len() > MAX_BRACE_EXPANSIONS {
        return Err(());
    }
    let (prefix, suffix) = (&pattern[..start], &pattern[end + 1..]);
    for alt in alts {
        expand_brace_patterns(&format!("{prefix}{alt}{suffix}"), depth + 1, out)?;
    }
    Ok(())
}

fn has_unsupported_glob_syntax(segment: &str) -> bool {
    segment.contains('\\')
        || ["@(", "!(", "+(", "?(", "*("]
            .iter()
            .any(|prefix| segment.contains(prefix))
}

fn match_char_class_atom(pat: &[char], i: usize, ch: Option<char>) -> Result<(bool, usize), ()> {
    if pat[i] == '[' && matches!(pat.get(i + 1), Some(':' | '.' | '=')) {
        return Err(());
    }
    if i + 2 < pat.len() && pat[i + 1] == '-' && pat[i + 2] != ']' {
        if pat[i] > pat[i + 2] {
            return Err(());
        }
        return Ok((ch.is_some_and(|c| pat[i] <= c && c <= pat[i + 2]), i + 3));
    }
    Ok((ch == Some(pat[i]), i + 1))
}

fn match_char_class(pat: &[char], start: usize, ch: Option<char>) -> Result<(bool, usize), ()> {
    let mut i = start + 1;
    let negated = pat.get(i).is_some_and(|&c| c == '!' || c == '^');
    if negated {
        i += 1;
    }
    let content_start = i;
    let mut matched = false;
    while i < pat.len() {
        if pat[i] == ']' && i > content_start {
            return Ok((ch.is_some() && (matched ^ negated), i + 1));
        }
        let (atom_matched, next_i) = match_char_class_atom(pat, i, ch)?;
        matched |= atom_matched;
        i = next_i;
    }
    Err(())
}

fn validate_glob_segment_chars(pat: &[char]) -> Result<(), ()> {
    let mut i = 0usize;
    while i < pat.len() {
        if pat[i] == '[' {
            let (_, next_i) = match_char_class(pat, i, None)?;
            i = next_i;
        } else {
            i += 1;
        }
    }
    Ok(())
}

fn yaml_glob_segment_matches(pattern: &str, text: &str) -> Result<bool, ()> {
    if has_unsupported_glob_syntax(pattern) {
        return Err(());
    }
    let p: Vec<char> = pattern.chars().collect();
    validate_glob_segment_chars(&p)?;
    let t: Vec<char> = text.chars().collect();
    if t.first() == Some(&'.') && p.first() != Some(&'.') {
        return Ok(false);
    }
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < t.len() {
        if let Some(next_pi) = match_single_glob_unit(&p, pi, t[ti])? {
            pi = next_pi;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return Ok(false);
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    Ok(pi == p.len())
}

fn match_single_glob_unit(p: &[char], pi: usize, ch: char) -> Result<Option<usize>, ()> {
    if pi >= p.len() {
        return Ok(None);
    }
    if p[pi] == '[' {
        let (matched, next_pi) = match_char_class(p, pi, Some(ch))?;
        return Ok(matched.then_some(next_pi));
    }
    Ok((p[pi] == '?' || p[pi] == ch).then_some(pi + 1))
}

fn match_workspace_parts(pat: &[&str], rel: &[&str]) -> Result<bool, ()> {
    match (pat.first().copied(), rel.first().copied()) {
        (None, None) => Ok(true),
        (Some("**"), _) => {
            if match_workspace_parts(&pat[1..], rel)? {
                return Ok(true);
            }
            if rel.is_empty() || rel[0].starts_with('.') {
                return Ok(false);
            }
            match_workspace_parts(pat, &rel[1..])
        }
        (Some(p), Some(r)) => {
            if !yaml_glob_segment_matches(p, r)? {
                return Ok(false);
            }
            match_workspace_parts(&pat[1..], &rel[1..])
        }
        _ => Ok(false),
    }
}

fn normalize_workspace_pattern_parts(candidate: &str) -> Result<Vec<&str>, ()> {
    let mut parts = Vec::new();
    for seg in candidate.trim().split('/') {
        if seg == ".." {
            return Err(());
        }
        if !seg.is_empty() && seg != "." {
            if has_unsupported_glob_syntax(seg) {
                return Err(());
            }
            let chars: Vec<char> = seg.chars().collect();
            validate_glob_segment_chars(&chars)?;
            parts.push(seg);
        }
    }
    Ok(parts)
}

fn workspace_pattern_matches_rel(pattern: &str, rel_parts: &[&str]) -> Result<bool, ()> {
    let mut expanded = Vec::new();
    expand_brace_patterns(pattern.trim(), 0, &mut expanded)?;
    let mut matched = false;
    for candidate in &expanded {
        let pat_parts = normalize_workspace_pattern_parts(candidate)?;
        if !pat_parts.is_empty() && match_workspace_parts(&pat_parts, rel_parts)? {
            matched = true;
        }
    }
    Ok(matched)
}

fn split_workspace_pattern(raw: &str) -> Result<(bool, &str), ()> {
    let trimmed = raw.trim();
    if trimmed.starts_with("!(") {
        return Err(());
    }
    Ok(match trimmed.strip_prefix('!') {
        Some(neg) => (true, neg),
        None => (false, trimmed),
    })
}

fn pnpm_patterns_include(patterns: &[String], rel_parts: &[&str]) -> Result<bool, ()> {
    let mut excluded = false;
    let mut included = false;
    for raw in patterns {
        let (is_neg, pattern) = split_workspace_pattern(raw)?;
        if workspace_pattern_matches_rel(pattern, rel_parts)? {
            if is_neg {
                excluded = true;
            } else {
                included = true;
            }
        }
    }
    Ok(included && !excluded)
}

fn workspace_patterns_include(
    patterns: &[String],
    rel_path: &Path,
    exclusions_override_all: bool,
) -> Result<bool, ()> {
    let rel_parts: Vec<&str> = rel_path
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();
    if rel_parts.is_empty() {
        return Ok(false);
    }
    if exclusions_override_all {
        return pnpm_patterns_include(patterns, &rel_parts);
    }
    let mut matched = false;
    for raw in patterns {
        let (is_neg, pattern) = split_workspace_pattern(raw)?;
        if workspace_pattern_matches_rel(pattern, &rel_parts)? {
            matched = !is_neg;
        }
    }
    Ok(matched)
}

fn parse_pnpm_workspace_doc(raw: &str) -> Option<PubspecValue> {
    let options = serde_saphyr::options! {
        budget: serde_saphyr::budget! {
            max_depth: 32,
            flow_nesting_limit: 32,
            max_documents: 1,
            max_events: 50_000,
            max_nodes: 25_000,
            max_aliases: 256,
            max_anchors: 256,
            max_recorded_anchor_events: 50_000,
            max_recorded_anchor_bytes: PACKAGE_JSON_MAX_BYTES,
            max_total_scalar_bytes: PACKAGE_JSON_MAX_BYTES,
        },
        alias_limits: serde_saphyr::alias_limits! {
            max_total_replayed_events: 50_000,
            max_replay_stack_depth: 16,
            max_alias_expansions_per_anchor: 256,
        },
        duplicate_keys: serde_saphyr::DuplicateKeyPolicy::Error,
        merge_keys: serde_saphyr::MergeKeyPolicy::AsOrdinary,
        strict_booleans: true,
        reject_unsupported_tags: true,
        ignore_binary_tag_for_string: true,
        reject_non_finite_typeless_float: false,
        emit_comments: false,
        with_snippet: false,
    };
    let docs = serde_saphyr::from_multiple_with_options::<PubspecValue>(raw, options).ok()?;
    match docs.into_iter().next() {
        None | Some(PubspecValue::Null) => Some(PubspecValue::Mapping(Vec::new())),
        Some(doc) => Some(doc),
    }
}

fn pnpm_workspace_packages(doc: &PubspecValue) -> Result<Option<Vec<String>>, ()> {
    let PubspecValue::Mapping(root_entries) = doc else {
        return Err(());
    };
    let resolved = resolve_yaml_mapping(root_entries, 0).ok_or(())?;
    let Some(packages_val) = resolved.get("packages").copied() else {
        return Ok(None);
    };
    if matches!(packages_val, PubspecValue::Null) {
        return Ok(None);
    }
    let PubspecValue::Sequence(items) = packages_val else {
        return Err(());
    };
    let mut patterns = Vec::with_capacity(items.len());
    for item in items {
        patterns.push(item.as_str().ok_or(())?.to_owned());
    }
    Ok(Some(patterns))
}

fn pnpm_workspace_overrides_status(doc: &PubspecValue) -> Result<(bool, bool), ()> {
    let PubspecValue::Mapping(root_entries) = doc else {
        return Err(());
    };
    let resolved = resolve_yaml_mapping(root_entries, 0).ok_or(())?;
    let Some(val) = resolved.get("overrides").copied() else {
        return Ok((true, false));
    };
    if matches!(val, PubspecValue::Null) {
        return Ok((true, false));
    }
    let PubspecValue::Mapping(entries) = val else {
        return Err(());
    };
    let overrides = resolve_yaml_mapping(entries, 0).ok_or(())?;
    if overrides.is_empty() {
        return Ok((true, false));
    }
    let allows = overrides
        .into_iter()
        .filter(|(key_str, _)| override_key_targets_next(key_str))
        .all(|(_, value)| value.as_str().is_some_and(is_nextjs_16_or_newer));
    Ok((allows, true))
}

fn package_json_workspace_patterns(
    root: &serde_json::Map<String, serde_json::Value>,
) -> Option<Vec<String>> {
    let ws = root.get("workspaces")?;
    let arr = match ws {
        serde_json::Value::Array(items) => items,
        serde_json::Value::Object(map) => map.get("packages")?.as_array()?,
        _ => return None,
    };
    let mut patterns = Vec::with_capacity(arr.len());
    for item in arr {
        patterns.push(item.as_str()?.to_owned());
    }
    Some(patterns)
}

fn declared_package_manager(root: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    let raw = root.get("packageManager")?.as_str()?.trim();
    raw.split('@').next().filter(|name| !name.is_empty())
}

fn is_pnpm_active_manager(
    dir: &Path,
    root: &serde_json::Map<String, serde_json::Value>,
    has_pnpm_workspace_file: bool,
) -> bool {
    match declared_package_manager(root) {
        Some("pnpm") => true,
        Some(_) => false,
        None => {
            if !has_pnpm_workspace_file {
                return false;
            }
            if dir.join("pnpm-lock.yaml").exists() {
                return true;
            }
            !["package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"]
                .iter()
                .any(|lock| dir.join(lock).exists())
        }
    }
}

const MAX_WORKSPACE_ANCESTOR_DEPTH: usize = 64;

fn specs_allow_nextjs_16_plus(specs: &[String]) -> bool {
    specs.iter().all(|spec| is_nextjs_16_or_newer(spec))
}

fn read_package_json_non_resolution_overrides(
    root: &serde_json::Map<String, serde_json::Value>,
) -> Option<Vec<String>> {
    let mut specs = Vec::new();
    if let Some(overrides) = root.get("overrides") {
        collect_json_override_next_specs(overrides, &mut specs, 0)?;
    }
    if let Some(pnpm_overrides) = root
        .get("pnpm")
        .and_then(|pnpm| pnpm.as_object())
        .and_then(|pnpm| pnpm.get("overrides"))
    {
        collect_json_override_next_specs(pnpm_overrides, &mut specs, 0)?;
    }
    Some(specs)
}

fn package_json_resolutions_allow_nextjs_16_plus(
    root: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    let Some(resolutions) = root.get("resolutions") else {
        return true;
    };
    let mut specs = Vec::new();
    collect_json_override_next_specs(resolutions, &mut specs, 0)
        .is_some_and(|()| specs_allow_nextjs_16_plus(&specs))
}

fn package_json_non_resolution_overrides_allow_nextjs_16_plus(
    root: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    read_package_json_non_resolution_overrides(root)
        .is_some_and(|specs| specs_allow_nextjs_16_plus(&specs))
}

enum PnpmWorkspaceStatus {
    Missing,
    InvalidOrUncertain,
    PresentExcluded,
    PresentOwned { allows_nextjs_16_plus: bool },
}

fn read_ancestor_package_json_root(
    dir: &Path,
) -> Result<Option<serde_json::Map<String, serde_json::Value>>, ()> {
    let pkg_path = dir.join("package.json");
    if std::fs::symlink_metadata(&pkg_path).is_err() {
        return Ok(None);
    }
    let text = read_bounded_utf8_file(&pkg_path, PACKAGE_JSON_MAX_BYTES).ok_or(())?;
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(serde_json::Value::Object(root)) => Ok(Some(root)),
        _ => Err(()),
    }
}

fn package_json_workspaces_own_any(
    dir: &Path,
    root: &serde_json::Map<String, serde_json::Value>,
    members: &[&Path],
) -> Result<bool, ()> {
    let Some(patterns) = package_json_workspace_patterns(root) else {
        return Ok(false);
    };
    for member in members {
        let Ok(rel_path) = member.strip_prefix(dir) else {
            continue;
        };
        if workspace_patterns_include(&patterns, rel_path, false)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn evaluate_pnpm_candidate(
    pkg_root: &Result<Option<serde_json::Map<String, serde_json::Value>>, ()>,
    pnpm_status: &PnpmWorkspaceStatus,
) -> Option<bool> {
    match pnpm_status {
        PnpmWorkspaceStatus::Missing | PnpmWorkspaceStatus::PresentExcluded => None,
        PnpmWorkspaceStatus::InvalidOrUncertain
        | PnpmWorkspaceStatus::PresentOwned {
            allows_nextjs_16_plus: false,
        } => Some(false),
        PnpmWorkspaceStatus::PresentOwned {
            allows_nextjs_16_plus: true,
        } => match pkg_root {
            Ok(Some(root)) => Some(package_json_non_resolution_overrides_allow_nextjs_16_plus(
                root,
            )),
            Ok(None) => Some(true),
            Err(()) => Some(false),
        },
    }
}

fn check_pnpm_workspace_file(dir: &Path, rel: &Path, is_root: bool) -> PnpmWorkspaceStatus {
    let candidate = dir.join("pnpm-workspace.yaml");
    if std::fs::symlink_metadata(&candidate).is_err() {
        return PnpmWorkspaceStatus::Missing;
    }
    let Some(doc) = read_bounded_utf8_file(&candidate, PACKAGE_JSON_MAX_BYTES)
        .and_then(|text| parse_pnpm_workspace_doc(&text))
    else {
        return PnpmWorkspaceStatus::InvalidOrUncertain;
    };
    let Ok(packages_opt) = pnpm_workspace_packages(&doc) else {
        return PnpmWorkspaceStatus::InvalidOrUncertain;
    };
    let owns_app = if is_root {
        true
    } else if let Some(patterns) = packages_opt {
        match workspace_patterns_include(&patterns, rel, true) {
            Ok(matched) => matched,
            Err(()) => return PnpmWorkspaceStatus::InvalidOrUncertain,
        }
    } else {
        false
    };
    if !owns_app {
        return PnpmWorkspaceStatus::PresentExcluded;
    }
    let Ok((allows_nextjs_16_plus, _)) = pnpm_workspace_overrides_status(&doc) else {
        return PnpmWorkspaceStatus::InvalidOrUncertain;
    };
    PnpmWorkspaceStatus::PresentOwned {
        allows_nextjs_16_plus,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkspaceManager {
    Yarn,
    Npm,
    Bun,
    Pnpm,
    Other,
    Unknown,
}

fn workspace_manager_kind(
    dir: &Path,
    root: &serde_json::Map<String, serde_json::Value>,
) -> WorkspaceManager {
    match declared_package_manager(root) {
        Some("yarn") => WorkspaceManager::Yarn,
        Some("npm") => WorkspaceManager::Npm,
        Some("bun") => WorkspaceManager::Bun,
        Some("pnpm") => WorkspaceManager::Pnpm,
        Some(_) => WorkspaceManager::Other,
        None => {
            if dir.join("yarn.lock").exists() {
                WorkspaceManager::Yarn
            } else if dir.join("package-lock.json").exists() {
                WorkspaceManager::Npm
            } else if dir.join("bun.lock").exists() || dir.join("bun.lockb").exists() {
                WorkspaceManager::Bun
            } else {
                WorkspaceManager::Unknown
            }
        }
    }
}

struct PkgWorkspaceState {
    overrides_allow: bool,
    resolutions_allow: bool,
    manager: WorkspaceManager,
}

struct WorkspaceScanState<'a> {
    ws_members: Vec<&'a Path>,
    outermost_pkg_ws: Option<PkgWorkspaceState>,
    self_pnpm_allows: Option<bool>,
    self_pnpm_is_confirmed: bool,
    nearest_ancestor_pnpm_allows: Option<bool>,
    nearest_ancestor_pnpm_is_confirmed: bool,
}

fn record_pkg_workspace(
    state: &mut WorkspaceScanState<'_>,
    dir: &Path,
    root: &serde_json::Map<String, serde_json::Value>,
) {
    let overrides_allow = package_json_non_resolution_overrides_allow_nextjs_16_plus(root);
    let resolutions_allow = package_json_resolutions_allow_nextjs_16_plus(root);
    let manager = workspace_manager_kind(dir, root);
    let next = match state.outermost_pkg_ws.as_ref() {
        None => PkgWorkspaceState {
            overrides_allow,
            resolutions_allow,
            manager,
        },
        Some(prev) => {
            let outer_replaces_yarn_resolutions =
                matches!(manager, WorkspaceManager::Yarn | WorkspaceManager::Unknown)
                    && matches!(
                        prev.manager,
                        WorkspaceManager::Yarn | WorkspaceManager::Unknown
                    );
            PkgWorkspaceState {
                overrides_allow: prev.overrides_allow && overrides_allow,
                resolutions_allow: if outer_replaces_yarn_resolutions {
                    resolutions_allow
                } else {
                    prev.resolutions_allow && resolutions_allow
                },
                manager,
            }
        }
    };
    state.outermost_pkg_ws = Some(next);
}

fn step_workspace_ancestor<'a>(
    state: &mut WorkspaceScanState<'a>,
    dir: &'a Path,
    project_dir: &Path,
    depth: usize,
) -> Result<(), ()> {
    let rel = project_dir
        .strip_prefix(dir)
        .unwrap_or_else(|_| Path::new(""));
    let has_pnpm_file = std::fs::symlink_metadata(dir.join("pnpm-workspace.yaml")).is_ok();
    let pkg_root = read_ancestor_package_json_root(dir);
    let declared_pm = match &pkg_root {
        Ok(Some(root)) => declared_package_manager(root),
        _ => None,
    };
    let pnpm_active_locally = match &pkg_root {
        Ok(Some(root)) => is_pnpm_active_manager(dir, root, has_pnpm_file),
        _ => has_pnpm_file,
    };
    if pnpm_active_locally {
        let pnpm_confirmed = declared_pm == Some("pnpm") || dir.join("pnpm-lock.yaml").exists();
        if depth == 0 {
            let pnpm_status = check_pnpm_workspace_file(dir, rel, true);
            state.self_pnpm_allows = evaluate_pnpm_candidate(&pkg_root, &pnpm_status);
            state.self_pnpm_is_confirmed = pnpm_confirmed;
        } else if state.nearest_ancestor_pnpm_allows.is_none() {
            let pnpm_status = check_pnpm_workspace_file(dir, rel, false);
            if let Some(allows) = evaluate_pnpm_candidate(&pkg_root, &pnpm_status) {
                state.nearest_ancestor_pnpm_allows = Some(allows);
                state.nearest_ancestor_pnpm_is_confirmed = pnpm_confirmed;
            }
        }
    }
    if depth == 0 || declared_pm == Some("pnpm") {
        return Ok(());
    }
    let root = match &pkg_root {
        Ok(Some(root)) => root,
        Ok(None) => return Ok(()),
        Err(()) => return Err(()),
    };
    if !package_json_workspaces_own_any(dir, root, &state.ws_members)? {
        return Ok(());
    }
    state.ws_members.push(dir);
    if !pnpm_active_locally {
        record_pkg_workspace(state, dir, root);
    }
    Ok(())
}

fn workspace_overrides_allow_nextjs_16_plus_with_limit(
    project_dir: &Path,
    project_root: &serde_json::Map<String, serde_json::Value>,
    max_depth: usize,
) -> bool {
    let mut state = WorkspaceScanState {
        ws_members: vec![project_dir],
        outermost_pkg_ws: None,
        self_pnpm_allows: None,
        self_pnpm_is_confirmed: false,
        nearest_ancestor_pnpm_allows: None,
        nearest_ancestor_pnpm_is_confirmed: false,
    };
    for (depth, dir) in project_dir.ancestors().enumerate() {
        if depth >= max_depth {
            return false;
        }
        if step_workspace_ancestor(&mut state, dir, project_dir, depth).is_err() {
            return false;
        }
    }
    let confirmed_pnpm_allows = (!state.nearest_ancestor_pnpm_is_confirmed
        || state.nearest_ancestor_pnpm_allows.unwrap_or(true))
        && (!state.self_pnpm_is_confirmed || state.self_pnpm_allows.unwrap_or(true));
    if let Some(ws) = state.outermost_pkg_ws {
        return ws.overrides_allow && ws.resolutions_allow && confirmed_pnpm_allows;
    }
    state.nearest_ancestor_pnpm_allows.unwrap_or(true)
        && state.self_pnpm_allows.unwrap_or(true)
        && package_json_resolutions_allow_nextjs_16_plus(project_root)
}

/// Cautiously detect a Next.js 16+ project at `project_dir` by reading
/// `package.json` (bounded, non-blocking regular file) and verifying that every
/// `next` dependency specification (including overrides/resolutions and any
/// enclosing `pnpm-workspace.yaml` overrides) guarantees Next.js 16 or newer.
pub fn detect_nextjs(project_dir: &Path) -> bool {
    let pkg_path = project_dir.join("package.json");
    let Some(text) = read_bounded_utf8_file(&pkg_path, PACKAGE_JSON_MAX_BYTES) else {
        return false;
    };
    let Ok(serde_json::Value::Object(root)) = serde_json::from_str::<serde_json::Value>(&text)
    else {
        return false;
    };
    let Some(specs) = read_package_json_next_specs(&root) else {
        return false;
    };
    if !specs_allow_nextjs_16_plus(&specs) {
        return false;
    }
    workspace_overrides_allow_nextjs_16_plus_with_limit(
        project_dir,
        &root,
        MAX_WORKSPACE_ANCESTOR_DEPTH,
    )
}

fn root_frameworks(project_dir: &Path) -> Result<Vec<Framework>, FrameworkError> {
    let mut found = Vec::new();
    match detect_flutter(project_dir) {
        Ok(()) => found.push(Framework::Flutter),
        Err(FrameworkError::PubspecMissing | FrameworkError::NotFlutter) => {}
        Err(error) => return Err(error),
    }
    if detect_android(project_dir) {
        found.push(Framework::Android);
    }
    if detect_nextjs(project_dir) {
        found.push(Framework::Nextjs);
    }
    Ok(found)
}

fn skipped_subdir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "target" | "build" | "dist" | "vendor"
        )
}

fn monorepo_child_frameworks(project_dir: &Path) -> Vec<Framework> {
    let Ok(entries) = std::fs::read_dir(project_dir) else {
        return Vec::new();
    };
    let mut children = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let text = name.to_str()?;
            if skipped_subdir(text) {
                return None;
            }
            let path = entry.path();
            path.is_dir().then_some(path)
        })
        .collect::<Vec<_>>();
    children.sort();
    let mut found = std::collections::BTreeSet::new();
    for child in children.into_iter().take(MONOREPO_SCAN_LIMIT) {
        if detect_flutter(&child).is_ok() {
            found.insert(Framework::Flutter);
        }
        if detect_android(&child) {
            found.insert(Framework::Android);
        }
        if detect_nextjs(&child) {
            found.insert(Framework::Nextjs);
        }
        if found.len() > 1 {
            break;
        }
    }
    found.into_iter().collect()
}

/// Cautiously detect a single framework at `project_dir`, or report ambiguity
/// when multiple frameworks exist at the root or across immediate monorepo
/// subdirectories. Never auto-promotes a single nested subdirectory (for
/// example, a React Native project's `android/` folder stays `None`).
pub fn detect_project_framework(project_dir: &Path) -> Result<ProjectDetection, FrameworkError> {
    let root = root_frameworks(project_dir)?;
    match root.len() {
        1 => Ok(ProjectDetection::Single(root[0])),
        2.. => Ok(ProjectDetection::AmbiguousRoot(root)),
        0 => {
            let nested = monorepo_child_frameworks(project_dir);
            if nested.len() > 1 {
                Ok(ProjectDetection::AmbiguousChildren(nested))
            } else {
                Ok(ProjectDetection::None)
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::normalize_windows_canonical_path;
    use std::path::PathBuf;

    #[test]
    fn windows_verbatim_prefix_normalization_covers_disk_unc_and_other_namespaces() {
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\C:\app")),
            PathBuf::from(r"C:\app")
        );
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\UNC\server\share\app")),
            PathBuf::from(r"\\server\share\app")
        );
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\Volume{0}\app")),
            PathBuf::from(r"\\?\Volume{0}\app")
        );
    }
}

#[cfg(test)]
mod nextjs_override_tests {
    use super::{detect_nextjs, override_key_targets_next};

    #[test]
    fn override_selector_handles_semver_ranges_and_scoped_paths() {
        for key in [
            "next",
            "next@>=16",
            "next@>15 <17",
            "next@>v15",
            "foo>next@>=16",
            "foo@>=1.0.0>next@>=16",
            "@scope/foo/next",
            "**/next",
        ] {
            assert!(override_key_targets_next(key), "expected match for {key}");
        }
        for key in ["@org/next", "next>react", "next@>=16>react", "next-auth"] {
            assert!(
                !override_key_targets_next(key),
                "unexpected match for {key}"
            );
        }
    }

    #[test]
    fn workspace_root_package_json_and_range_overrides_decline_nextjs_detection() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("apps/web");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            app.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // An unrelated parent manifest without workspaces must not suppress detection.
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"legacy","overrides":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // A real pnpm workspace root's package.json pnpm.overrides does apply to owned apps.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - apps/*\n",
        )
        .unwrap();
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"ws","pnpm":{"overrides":{"next@>=16":"15.5.0"}}}"#,
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // YAML merge keys in pnpm-workspace.yaml overrides must be honored with proper precedence.
        std::fs::remove_file(root.path().join("package.json")).unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - apps/*\nversions: &pins\n  'next@>=16': '15.5.0'\noverrides:\n  <<: *pins\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Explicit key wins over merged pin; first sequence item wins over second.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - '{apps,examples}/*'\nold: &old\n  next: '15.5.0'\nnew: &new\n  next: '16.5.1'\noverrides:\n  <<: [*new, *old]\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // Explicit key before merge wins for packages and overrides.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "fallback: &fb\n  packages: ['examples/*']\npackages: ['apps/*']\n<<: *fb\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Brace glob applies root pin to apps/web.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - '{apps,examples}/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // pnpm exclusion listed before inclusion excludes apps/web.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - '!apps/web'\n  - 'apps/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // Omitted packages field in pnpm-workspace.yaml is root-only (does not own apps/web).
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "onlyBuiltDependencies: []\n",
        )
        .unwrap();
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"ws","pnpm":{"overrides":{"next":"15.5.0"}}}"#,
        )
        .unwrap();
        assert!(detect_nextjs(&app));
    }

    #[test]
    fn pnpm_workspace_globs_exclusions_comments_and_override_precedence() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("apps/web");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            app.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();

        // Normalized interior `.` inclusion and character class match apps/web.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/./web'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/[ws]eb'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Normalized interior `.` exclusion excludes apps/web.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\n  - '!apps/./web'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // Brace match past the 64-alternative bound fails closed (declines auto-detection).
        let mut alts: Vec<String> = (0..64).map(|i| format!("pkg{i}")).collect();
        alts.push("web".to_owned());
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            format!(
                "packages:\n  - 'apps/{{{}}}'\noverrides:\n  next: '15.5.0'\n",
                alts.join(",")
            ),
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Unsupported extglob syntax (including leading `!(...)`) and nested singleton braces fail closed.
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/@(web|admin)'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - '!(legacy)/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/{x{web,admin}}'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Wildcard exclusions must not match dot-directories unless explicitly dotted.
        let dot_app = root.path().join("apps/.web");
        std::fs::create_dir_all(&dot_app).unwrap();
        std::fs::write(
            dot_app.join("package.json"),
            r#"{"name":"dot-web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/.web'\n  - '!apps/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&dot_app));

        let dot_nested = root.path().join("apps/.cache/web");
        std::fs::create_dir_all(&dot_nested).unwrap();
        std::fs::write(
            dot_nested.join("package.json"),
            r#"{"name":"dot-nested","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/.cache/web'\n  - '!apps/**/web'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&dot_nested));
    }

    #[test]
    fn pnpm_workspace_exclusions_comments_and_override_precedence() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("apps/web");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            app.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();

        // Stale package.json workspaces must not restore an app excluded or omitted by pnpm.
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"ws","packageManager":"pnpm@10.34.7","workspaces":["apps/*"],"pnpm":{"overrides":{"next":"15.5.0"}}}"#,
        )
        .unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\n  - '!apps/web'\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "onlyBuiltDependencies: []\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        // Comment-only pnpm-workspace.yaml is valid and root-only (detects both root and unrelated child).
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "# comment-only workspace file\n",
        )
        .unwrap();
        assert!(detect_nextjs(&app));

        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"root-next","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        assert!(detect_nextjs(root.path()));

        // Malformed YAML or invalid packages still fail closed.
        std::fs::write(root.path().join("pnpm-workspace.yaml"), "packages: [\n").unwrap();
        assert!(!detect_nextjs(root.path()));
        assert!(!detect_nextjs(&app));
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages: 'apps/*'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));

        // Conflicting package.json pnpm.overrides (15.5.0) vs pnpm-workspace.yaml overrides (16.5.1)
        // leaves the installed version uncertain (pnpm 10 reapplies manifest overrides), so decline.
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"ws","dependencies":{"next":"16.5.1"},"pnpm":{"overrides":{"next":"15.5.0"}}}"#,
        )
        .unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\noverrides:\n  next: '16.5.1'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));
        assert!(!detect_nextjs(root.path()));

        // Declared Yarn workspace honors resolutions even with stale pnpm-workspace.yaml on root or member.
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"ws","packageManager":"yarn@4.9.2","workspaces":["apps/*"],"dependencies":{"next":"16.5.1"},"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\noverrides:\n  react: '19.0.0'\n",
        )
        .unwrap();
        std::fs::write(
            app.join("pnpm-workspace.yaml"),
            "onlyBuiltDependencies: []\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&app));
        assert!(!detect_nextjs(root.path()));
    }

    #[test]
    fn nested_yarn_workspace_layouts_and_resolutions() {
        // Nested Yarn workspace (root -> groups/shop -> groups/shop/apps/web) applies root resolutions.
        let nested_root = tempfile::tempdir().unwrap();
        let nested_group = nested_root.path().join("groups/shop");
        let nested_web = nested_group.join("apps/web");
        std::fs::create_dir_all(&nested_web).unwrap();
        std::fs::write(
            nested_root.path().join("package.json"),
            r#"{"name":"root","packageManager":"yarn@4.9.2","workspaces":["groups/*"],"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            nested_group.join("package.json"),
            r#"{"name":"shop","workspaces":["apps/*"]}"#,
        )
        .unwrap();
        std::fs::write(
            nested_web.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        assert!(!detect_nextjs(&nested_web));

        // Case 1 (#594): stale pnpm-workspace.yaml in an intermediate Yarn workspace must not stop
        // the ancestor walk before reaching the Yarn root that pins Next.js 15.
        std::fs::write(
            nested_group.join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&nested_web));
        std::fs::remove_file(nested_group.join("pnpm-workspace.yaml")).unwrap();

        // Case 2 (#594): deep ancestor layouts past eight levels still reach the owning root glob,
        // and hitting the ancestor depth limit declines auto-detection instead of assuming safe.
        let deep_root = tempfile::tempdir().unwrap();
        let deep_web = deep_root.path().join("projects/a/b/c/d/e/f/g/h/web");
        std::fs::create_dir_all(&deep_web).unwrap();
        std::fs::write(
            deep_root.path().join("package.json"),
            r#"{"name":"deep-root","packageManager":"yarn@4.9.2","workspaces":["projects/**/web"],"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            deep_web.join("package.json"),
            r#"{"name":"deep-web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        assert!(!detect_nextjs(&deep_web));
        std::fs::write(
            deep_root.path().join("package.json"),
            r#"{"name":"deep-root","packageManager":"yarn@4.9.2","workspaces":["projects/**/web"]}"#,
        )
        .unwrap();
        assert!(detect_nextjs(&deep_web));
        let deep_pkg: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"name":"deep-web","dependencies":{"next":"16.5.1"}}"#)
                .unwrap();
        assert!(!super::workspace_overrides_allow_nextjs_16_plus_with_limit(
            &deep_web, &deep_pkg, 4
        ));

        // Case 3 (#594): resolutions in an intermediate Yarn member manifest are ignored by Yarn,
        // so only the owning Yarn root's resolutions affect Next.js 16+ detection.
        std::fs::write(
            nested_root.path().join("package.json"),
            r#"{"name":"root","packageManager":"yarn@4.9.2","workspaces":["groups/*"]}"#,
        )
        .unwrap();
        std::fs::write(
            nested_group.join("package.json"),
            r#"{"name":"shop","workspaces":["apps/*"],"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        assert!(detect_nextjs(&nested_web));
    }

    #[test]
    fn workspace_manager_precedence_and_corrupt_ancestor_fail_closed() {
        // Stale pnpm-workspace.yaml on the app itself must not hide an enclosing pnpm root pin.
        let pnpm_root = tempfile::tempdir().unwrap();
        let pnpm_app = pnpm_root.path().join("apps/web");
        std::fs::create_dir_all(&pnpm_app).unwrap();
        std::fs::write(
            pnpm_root.path().join("package.json"),
            r#"{"name":"ws","packageManager":"pnpm@10.34.7"}"#,
        )
        .unwrap();
        std::fs::write(
            pnpm_root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        std::fs::write(
            pnpm_app.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        std::fs::write(
            pnpm_app.join("pnpm-workspace.yaml"),
            "onlyBuiltDependencies: []\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&pnpm_app));

        // An outer npm workspace must not erase an inner Yarn workspace's Next.js 15 resolution.
        let mixed_root = tempfile::tempdir().unwrap();
        let yarn_group = mixed_root.path().join("groups/shop");
        let mixed_web = yarn_group.join("apps/web");
        std::fs::create_dir_all(&mixed_web).unwrap();
        std::fs::write(
            mixed_root.path().join("package.json"),
            r#"{"name":"outer","packageManager":"npm@10.9.0","workspaces":["groups/*"]}"#,
        )
        .unwrap();
        std::fs::write(
            yarn_group.join("package.json"),
            r#"{"name":"shop","packageManager":"yarn@4.9.2","workspaces":["apps/*"],"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            mixed_web.join("package.json"),
            r#"{"name":"web","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        assert!(!detect_nextjs(&mixed_web));

        // A corrupt ancestor package.json fails closed instead of silently breaking the walk.
        std::fs::write(yarn_group.join("package.json"), "{broken json").unwrap();
        assert!(!detect_nextjs(&mixed_web));

        // A declared pnpm root must not ignore an inner Yarn workspace's Next.js 15 resolution.
        std::fs::write(
            mixed_root.path().join("package.json"),
            r#"{"name":"outer","packageManager":"pnpm@10.34.7"}"#,
        )
        .unwrap();
        std::fs::write(
            mixed_root.path().join("pnpm-workspace.yaml"),
            "packages:\n  - 'groups/**/apps/*'\n",
        )
        .unwrap();
        std::fs::write(
            yarn_group.join("package.json"),
            r#"{"name":"shop","packageManager":"yarn@4.9.2","workspaces":["apps/*"],"resolutions":{"next":"15.5.0"}}"#,
        )
        .unwrap();
        assert!(!detect_nextjs(&mixed_web));

        // An outer npm workspace must not discard a veto from an inner pnpm root backed by pnpm-lock.yaml.
        std::fs::remove_file(mixed_root.path().join("pnpm-workspace.yaml")).unwrap();
        std::fs::write(
            mixed_root.path().join("package.json"),
            r#"{"name":"outer","packageManager":"npm@10.9.0","workspaces":["groups/*"]}"#,
        )
        .unwrap();
        std::fs::write(
            yarn_group.join("package.json"),
            r#"{"name":"shop","workspaces":["apps/*"]}"#,
        )
        .unwrap();
        std::fs::write(
            yarn_group.join("pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\n",
        )
        .unwrap();
        std::fs::write(
            yarn_group.join("pnpm-workspace.yaml"),
            "packages:\n  - 'apps/*'\noverrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&mixed_web));

        // An outer npm workspace must not discard a veto from a self-declared pnpm app.
        std::fs::remove_file(yarn_group.join("pnpm-lock.yaml")).unwrap();
        std::fs::remove_file(yarn_group.join("pnpm-workspace.yaml")).unwrap();
        std::fs::write(
            mixed_web.join("package.json"),
            r#"{"name":"web","packageManager":"pnpm@10.34.7","dependencies":{"next":"16.5.1"}}"#,
        )
        .unwrap();
        std::fs::write(
            mixed_web.join("pnpm-workspace.yaml"),
            "overrides:\n  next: '15.5.0'\n",
        )
        .unwrap();
        assert!(!detect_nextjs(&mixed_web));
    }
}
