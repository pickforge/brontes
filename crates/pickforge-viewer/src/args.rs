//! Command-line parsing and validation. Invalid arguments exit with code 2.

use std::ffi::OsString;
use std::fmt;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Largest session or window side the X protocol can address.
pub const MAX_SIDE: u32 = 32767;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// The host moves and resizes the window through the compositor.
    Host,
    /// The viewer resizes itself and reports the result.
    SelfPlaced,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub display: u32,
    pub xvfb_pid: u32,
    pub xvfb_start_ticks: u64,
    pub width: u32,
    pub height: u32,
    pub class: String,
    pub thumbnail_width: u32,
    pub placement: Placement,
    /// Session id and project name for the title and the thumbnail.
    pub label: Option<String>,
    /// The activity title that the agent set for the session.
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonConfig {
    pub display: u32,
    pub xvfb_pid: u32,
    pub xvfb_start_ticks: u64,
    pub socket: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordConfig {
    pub display: u32,
    pub xvfb_pid: u32,
    pub xvfb_start_ticks: u64,
    pub fps: u32,
    /// ffmpeg arguments after the input, up to the output path.
    pub encoder: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Invocation {
    Version,
    ProtocolVersion,
    SelfTest,
    Help,
    Run(Config),
    Daemon(DaemonConfig),
    Record(RecordConfig),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArgError(pub String);

impl fmt::Display for ArgError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub const USAGE: &str = "usage: pickforge-viewer --display :N --xvfb-pid P --xvfb-start-ticks T \
--width W --height H --class NAME [--thumbnail-width 384] [--placement host|self] \
[--label TEXT] [--title TEXT]
       pickforge-viewer --daemon --display :N --xvfb-pid P --xvfb-start-ticks T --socket PATH
       pickforge-viewer --record --display :N --xvfb-pid P --xvfb-start-ticks T --fps N -- FFMPEG_OUTPUT_ARGS
       pickforge-viewer --version
       pickforge-viewer --protocol-version
       pickforge-viewer --self-test";

const DEFAULT_THUMBNAIL_WIDTH: u32 = 384;

/// Longest `--label` in characters.
pub const MAX_LABEL_CHARS: usize = 256;

/// Longest `--title` and `setTitle` title in characters.
pub const MAX_TITLE_CHARS: usize = 80;

fn err(message: impl Into<String>) -> ArgError {
    ArgError(message.into())
}

/// Parses the arguments after the program name.
pub fn parse<I>(args: I) -> Result<Invocation, ArgError>
where
    I: IntoIterator<Item = OsString>,
{
    let mut items = Vec::new();
    for arg in args {
        items.push(
            arg.into_string()
                .map_err(|_| err("arguments must be valid UTF-8"))?,
        );
    }
    if items.len() == 1 {
        match items[0].as_str() {
            "--version" => return Ok(Invocation::Version),
            "--protocol-version" => return Ok(Invocation::ProtocolVersion),
            "--self-test" => return Ok(Invocation::SelfTest),
            "--help" | "-h" => return Ok(Invocation::Help),
            _ => {}
        }
    }

    match items.first().map(String::as_str) {
        Some("--daemon") => parse_daemon(&items[1..]).map(Invocation::Daemon),
        Some("--record") => parse_record(&items[1..]).map(Invocation::Record),
        _ => parse_viewer(items).map(Invocation::Run),
    }
}

fn parse_viewer(items: Vec<String>) -> Result<Config, ArgError> {
    let mut display = None;
    let mut pid = None;
    let mut ticks = None;
    let mut width = None;
    let mut height = None;
    let mut class = None;
    let mut thumbnail = None;
    let mut placement = None;
    let mut label = None;
    let mut title = None;

    let mut iter = items.into_iter();
    while let Some(arg) = iter.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name.to_string(), Some(value.into())),
            _ => (arg, None),
        };
        let slot: &mut Option<String> = match name.as_str() {
            "--display" => &mut display,
            "--xvfb-pid" => &mut pid,
            "--xvfb-start-ticks" => &mut ticks,
            "--width" => &mut width,
            "--height" => &mut height,
            "--class" => &mut class,
            "--thumbnail-width" => &mut thumbnail,
            "--placement" => &mut placement,
            "--label" => &mut label,
            "--title" => &mut title,
            "--version" | "--protocol-version" | "--self-test" | "--help" => {
                return Err(err(format!("{name} must be the only argument")))
            }
            _ => return Err(err(format!("unknown argument: {name}"))),
        };
        if slot.is_some() {
            return Err(err(format!("{name} given twice")));
        }
        let value = match inline {
            Some(value) => value,
            None => iter
                .next()
                .ok_or_else(|| err(format!("{name} needs a value")))?,
        };
        *slot = Some(value);
    }

    let required =
        |value: Option<String>, name: &str| value.ok_or_else(|| err(format!("missing {name}")));
    Ok(Config {
        display: parse_display(&required(display, "--display")?)?,
        xvfb_pid: parse_number(
            &required(pid, "--xvfb-pid")?,
            "--xvfb-pid",
            1,
            i32::MAX as u64,
        )? as u32,
        xvfb_start_ticks: parse_number(
            &required(ticks, "--xvfb-start-ticks")?,
            "--xvfb-start-ticks",
            0,
            u64::MAX,
        )?,
        width: parse_number(&required(width, "--width")?, "--width", 1, MAX_SIDE as u64)? as u32,
        height: parse_number(
            &required(height, "--height")?,
            "--height",
            1,
            MAX_SIDE as u64,
        )? as u32,
        class: parse_class(&required(class, "--class")?)?,
        thumbnail_width: match thumbnail {
            Some(value) => parse_number(&value, "--thumbnail-width", 64, 4096)? as u32,
            None => DEFAULT_THUMBNAIL_WIDTH,
        },
        placement: parse_placement(placement.as_deref())?,
        label: label.as_deref().map(parse_label).transpose()?,
        title: title.as_deref().and_then(parse_title),
    })
}

/// Reads `--name value` or `--name=value` for each of `names`, all required.
fn parse_flags<const N: usize>(
    items: &[String],
    names: [&str; N],
    mode: &str,
) -> Result<[String; N], ArgError> {
    let mut slots = [const { None::<String> }; N];
    let mut iter = items.iter().cloned();
    while let Some(arg) = iter.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name.to_string(), Some(value.into())),
            _ => (arg, None),
        };
        let slot = names
            .iter()
            .position(|known| *known == name)
            .ok_or_else(|| err(format!("unknown {mode} argument: {name}")))?;
        if slots[slot].is_some() {
            return Err(err(format!("{name} given twice")));
        }
        let value = match inline {
            Some(value) => value,
            None => iter
                .next()
                .ok_or_else(|| err(format!("{name} needs a value")))?,
        };
        slots[slot] = Some(value);
    }
    if let Some(missing) = slots.iter().position(Option::is_none) {
        return Err(err(format!("missing {}", names[missing])));
    }
    Ok(slots.map(Option::unwrap_or_default))
}

fn parse_xvfb(pid: &str, ticks: &str) -> Result<(u32, u64), ArgError> {
    Ok((
        parse_number(pid, "--xvfb-pid", 1, i32::MAX as u64)? as u32,
        parse_number(ticks, "--xvfb-start-ticks", 0, u64::MAX)?,
    ))
}

fn parse_daemon(items: &[String]) -> Result<DaemonConfig, ArgError> {
    let names = ["--display", "--xvfb-pid", "--xvfb-start-ticks", "--socket"];
    let [display, pid, ticks, socket] = parse_flags(items, names, "daemon")?;
    if !socket.starts_with('/') || socket.contains('\0') || socket.ends_with('/') {
        return Err(err("--socket must be an absolute file path"));
    }
    let (xvfb_pid, xvfb_start_ticks) = parse_xvfb(&pid, &ticks)?;
    Ok(DaemonConfig {
        display: parse_display(&display)?,
        xvfb_pid,
        xvfb_start_ticks,
        socket,
    })
}

fn parse_record(items: &[String]) -> Result<RecordConfig, ArgError> {
    let split = items
        .iter()
        .position(|item| item == "--")
        .filter(|at| at + 1 < items.len())
        .ok_or_else(|| err("--record needs the ffmpeg output arguments after --"))?;
    let names = ["--display", "--xvfb-pid", "--xvfb-start-ticks", "--fps"];
    let [display, pid, ticks, fps] = parse_flags(&items[..split], names, "record")?;
    let (xvfb_pid, xvfb_start_ticks) = parse_xvfb(&pid, &ticks)?;
    Ok(RecordConfig {
        display: parse_display(&display)?,
        xvfb_pid,
        xvfb_start_ticks,
        fps: parse_number(&fps, "--fps", 1, 60)? as u32,
        encoder: items[split + 1..].to_vec(),
    })
}

fn parse_number(value: &str, name: &str, min: u64, max: u64) -> Result<u64, ArgError> {
    let invalid = || err(format!("{name} must be a whole number from {min} to {max}"));
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    let number: u64 = value.parse().map_err(|_| invalid())?;
    if number < min || number > max {
        return Err(invalid());
    }
    Ok(number)
}

/// Accepts only the local form `:N`.
fn parse_display(value: &str) -> Result<u32, ArgError> {
    let digits = value
        .strip_prefix(':')
        .filter(|d| !d.is_empty() && d.len() <= 5 && d.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| err("--display must look like :N"))?;
    let number: u32 = digits
        .parse()
        .map_err(|_| err("--display must look like :N"))?;
    if number > 65535 {
        return Err(err("--display must look like :N"));
    }
    Ok(number)
}

fn parse_class(value: &str) -> Result<String, ArgError> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.');
    if !valid {
        return Err(err(
            "--class must be 1 to 128 characters of letters, digits, '.', '_' or '-'",
        ));
    }
    Ok(value.to_string())
}

fn parse_placement(value: Option<&str>) -> Result<Placement, ArgError> {
    match value {
        None | Some("self") => Ok(Placement::SelfPlaced),
        Some("host") => Ok(Placement::Host),
        Some(other) => Err(err(format!(
            "--placement must be host or self, not {other:?}"
        ))),
    }
}

/// The label without control, format or bidi characters, which can hide or
/// reorder the visible text. The host strips them too.
fn parse_label(value: &str) -> Result<String, ArgError> {
    let label: String = value
        .chars()
        .filter(|&c| !c.is_control() && !is_format(c))
        .take(MAX_LABEL_CHARS)
        .collect();
    if label.trim().is_empty() {
        return Err(err("--label needs visible text"));
    }
    Ok(label)
}

/// The title cleaned like the label and cut to [`MAX_TITLE_CHARS`]. A
/// title without visible text means no title.
fn parse_title(value: &str) -> Option<String> {
    let title: String = value
        .chars()
        .filter(|&c| !c.is_control() && !is_format(c))
        .take(MAX_TITLE_CHARS)
        .collect();
    (!title.trim().is_empty()).then_some(title)
}

/// Unicode format characters (category Cf), bidi controls and the line
/// and paragraph separators. They can hide or reorder the visible text.
pub(crate) fn is_format(c: char) -> bool {
    matches!(
        c,
        '\u{00ad}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061c}'
            | '\u{06dd}'
            | '\u{070f}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08e2}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206f}'
            | '\u{feff}'
            | '\u{fff9}'..='\u{fffb}'
            | '\u{110bd}'
            | '\u{110cd}'
            | '\u{13430}'..='\u{1343f}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0001}'
            | '\u{e0020}'..='\u{e007f}'
    )
}

/// The window title: `<title> · <label> · Pickforge viewer`, without the
/// absent parts. The session's own text comes first, so a short title keeps
/// it.
pub fn window_title(title: Option<&str>, label: Option<&str>) -> String {
    let mut parts: Vec<&str> = title.into_iter().chain(label).collect();
    parts.push("Pickforge viewer");
    parts.join(" \u{b7} ")
}

/// The display number in a `DISPLAY` value such as `:0`, `:1.0` or
/// `unix:2`. The host part is ignored, so a match is refused even for a
/// remote form; that errs on the safe side.
pub fn display_number(value: &str) -> Option<u32> {
    let (_, rest) = value.rsplit_once(':')?;
    let digits = rest.split('.').next()?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// True when the session display is the viewer's own window display.
pub fn is_own_display(own: Option<&str>, session: u32) -> bool {
    own.and_then(display_number) == Some(session)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run<S: AsRef<str>>(args: &[S]) -> Result<Invocation, ArgError> {
        parse(args.iter().map(|s| OsString::from(s.as_ref())))
    }

    const BASE: &[&str] = &[
        "--display",
        ":12345",
        "--xvfb-pid",
        "4242",
        "--xvfb-start-ticks",
        "987654",
        "--width",
        "1280",
        "--height",
        "800",
        "--class",
        "pickforge-viewer-abc123",
    ];

    fn with(extra: &[&str]) -> Vec<String> {
        BASE.iter().chain(extra).map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_and_cleans_the_label() {
        let parsed = |label: &str| match run(&with(&["--label", label])) {
            Ok(Invocation::Run(config)) => Ok(config.label.unwrap()),
            Ok(other) => panic!("{other:?}"),
            Err(e) => Err(e),
        };
        assert_eq!(
            parsed("desk-1a2b3c \u{b7} my-app").unwrap(),
            "desk-1a2b3c \u{b7} my-app"
        );
        assert_eq!(
            parsed("desk-1 \u{b7} Ação 日本").unwrap(),
            "desk-1 \u{b7} Ação 日本"
        );
        let longest = "é".repeat(MAX_LABEL_CHARS);
        assert_eq!(parsed(&longest).unwrap(), longest);
        for bad in [String::new(), "   ".into(), "\u{202e}\u{200b}".into()] {
            assert!(parsed(&bad).is_err(), "{bad:?}");
        }
        for (raw, clean) in [
            ("a\nb", "ab"),
            ("a\tb", "ab"),
            ("a\u{1b}[31mb", "a[31mb"),
            ("a\u{7f}b", "ab"),
            ("a\u{202e}b", "ab"),
            ("a\u{2066}b", "ab"),
            ("a\u{200b}b", "ab"),
            ("a\u{feff}b", "ab"),
            ("a\u{2028}b", "ab"),
            ("a\u{e0041}b", "ab"),
        ] {
            assert_eq!(parsed(raw).unwrap(), clean, "{raw:?}");
        }
        assert_eq!(
            parsed(&"é".repeat(MAX_LABEL_CHARS + 1)).unwrap(),
            "é".repeat(MAX_LABEL_CHARS)
        );
        assert!(
            run(&with(&["--label", "a", "--label", "b"])).is_err(),
            "duplicate label"
        );
        assert!(run(&with(&["--label"])).is_err(), "missing value");
        let Invocation::Run(config) = run(BASE).unwrap() else {
            panic!("expected run");
        };
        assert_eq!(config.label, None);
    }

    #[test]
    fn parses_and_cleans_the_title() {
        let parsed = |title: &str| match run(&with(&["--title", title])) {
            Ok(Invocation::Run(config)) => config.title,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            parsed("Pickforge GitHub issues").as_deref(),
            Some("Pickforge GitHub issues")
        );
        assert_eq!(parsed("Análise 日本").as_deref(), Some("Análise 日本"));
        for (raw, clean) in [
            ("a\nb", "ab"),
            ("a\u{1b}[31mb", "a[31mb"),
            ("a\u{202e}b", "ab"),
            ("a\u{2066}b", "ab"),
            ("a\u{200b}b", "ab"),
            ("a\u{2028}b", "ab"),
        ] {
            assert_eq!(parsed(raw).as_deref(), Some(clean), "{raw:?}");
        }
        let longest = "é".repeat(MAX_TITLE_CHARS);
        assert_eq!(parsed(&longest), Some(longest.clone()));
        assert_eq!(
            parsed(&"é".repeat(MAX_TITLE_CHARS + 1)),
            Some(longest),
            "cut like --label"
        );
        for empty in ["", "   ", "\u{202e}\u{200b}", "\n"] {
            assert_eq!(parsed(empty), None, "{empty:?}");
        }
        assert!(
            run(&with(&["--title", "a", "--title", "b"])).is_err(),
            "duplicate title"
        );
        assert!(run(&with(&["--title"])).is_err(), "missing value");
        let Invocation::Run(config) = run(&with(&["--title=Checkout flow"])).unwrap() else {
            panic!("expected run");
        };
        assert_eq!(config.title.as_deref(), Some("Checkout flow"));
    }

    #[test]
    fn rejects_bad_values() {
        let cases: [&[&str]; 3] = [&[], &["--display", ":1"], &["--bogus"]];
        for case in cases {
            assert!(run(case).is_err(), "{case:?}");
        }
        let replace = |flag: &str, value: &str| {
            let mut args = with(&[]);
            let at = args.iter().position(|a| a == flag).unwrap();
            args[at + 1] = value.to_string();
            run(&args)
        };
        for (flag, value) in [
            ("--display", "1"),
            ("--display", ":"),
            ("--display", ":1.0"),
            ("--display", "host:1"),
            ("--display", ":99999"),
            ("--display", ":-1"),
            ("--xvfb-pid", "0"),
            ("--xvfb-pid", "-5"),
            ("--xvfb-pid", "+5"),
            ("--xvfb-start-ticks", "abc"),
            ("--width", "0"),
            ("--width", "40000"),
            ("--height", ""),
            ("--class", ""),
            ("--class", "bad class"),
            ("--class", "a/b"),
        ] {
            assert!(replace(flag, value).is_err(), "{flag} {value}");
        }
        assert!(run(&with(&["--placement", "both"])).is_err());
        assert!(run(&with(&["--thumbnail-width", "10"])).is_err());
        assert!(run(&with(&["--width", "10"])).is_err(), "duplicate flag");
        assert!(run(&with(&["--placement"])).is_err(), "missing value");
    }

    #[test]
    fn own_display_detection() {
        assert_eq!(display_number(":0"), Some(0));
        assert_eq!(display_number(":12.0"), Some(12));
        assert_eq!(display_number("unix:7"), Some(7));
        assert_eq!(display_number("localhost:3.1"), Some(3));
        assert_eq!(display_number("wayland-0"), None);
        assert_eq!(display_number(":x"), None);
        assert!(is_own_display(Some(":5"), 5));
        assert!(is_own_display(Some(":5.0"), 5));
        assert!(!is_own_display(Some(":5"), 6));
        assert!(!is_own_display(None, 5));
        assert!(!is_own_display(Some(""), 0));
    }

    #[test]
    fn parses_daemon_arguments() {
        let parsed = run(&[
            "--daemon",
            "--display",
            ":205",
            "--xvfb-pid",
            "1234",
            "--xvfb-start-ticks",
            "56789",
            "--socket",
            "/tmp/test/x11-daemon.sock",
        ])
        .unwrap();
        assert_eq!(
            parsed,
            Invocation::Daemon(DaemonConfig {
                display: 205,
                xvfb_pid: 1234,
                xvfb_start_ticks: 56789,
                socket: "/tmp/test/x11-daemon.sock".into(),
            })
        );
        assert!(run(&["--daemon", "--display", ":205"]).is_err());
        assert!(run(&[
            "--daemon",
            "--display",
            ":205",
            "--xvfb-pid",
            "12",
            "--xvfb-start-ticks",
            "34",
            "--socket",
            "relative.sock",
        ])
        .is_err());
    }

    #[test]
    fn parses_record_arguments() {
        let flags = [
            "--record",
            "--display",
            ":205",
            "--xvfb-pid",
            "12",
            "--xvfb-start-ticks",
            "34",
            "--fps",
            "30",
        ];
        let with = |rest: &[&str]| run(&[&flags[..], rest].concat());
        assert_eq!(
            with(&["--", "-t", "5", "/tmp/a.mp4"]).unwrap(),
            Invocation::Record(RecordConfig {
                display: 205,
                xvfb_pid: 12,
                xvfb_start_ticks: 34,
                fps: 30,
                encoder: vec!["-t".into(), "5".into(), "/tmp/a.mp4".into()],
            })
        );
        assert!(with(&[]).is_err(), "no output");
        assert!(with(&["--"]).is_err(), "empty output");
        assert!(with(&["--fps", "30", "--", "a"]).is_err(), "duplicate");
        assert!(run(&["--record", "--display", ":205", "--", "a"]).is_err());
    }
}
