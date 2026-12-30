//! Records the session display to a video with the living Brontes cursor.
//!
//! Agents put the pointer straight on a target, so a plain screen recording
//! shows it jump. The recorder holds every frame back for [`LEAD`], which
//! tells it where the pointer goes next, and lets the cursor leave early and
//! arrive just before the real input. The input itself is never delayed or
//! changed, and any client that moves the pointer gets the same cursor.

use crate::args::{is_own_display, RecordConfig};
use crate::capture::{Capture, CaptureError, Frame};
use crate::geometry::Rect;
use crate::ui::cursor::{Sprite, PRESS};
use crate::ui::Canvas;
use crate::{procstat, EXIT_DISPLAY, EXIT_USAGE};
use pickforge_cursor::{mark, Shape};
use std::collections::VecDeque;
use std::env;
use std::io::{self, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::Event;

/// How long a frame waits before it is written.
const LEAD: Duration = Duration::from_millis(500);
/// The cursor rests this long on the target before the real input.
const SETTLE: f64 = 0.060;
/// The shortest and longest glide, in seconds.
const GLIDE: (f64, f64) = (0.200, 0.420);
/// A click stays in place this long before the next glide leaves.
const LINGER: f64 = 0.100;
/// A shorter step follows the pointer directly, in session pixels.
const STEP: f64 = 24.0;
/// How far a glide bows out, as a part of its length and in pixels.
const BOW: (f64, f64) = (0.07, 36.0);
/// Videos are often watched scaled down, so the cursor is larger there.
const SCALE: f64 = 1.5;
/// Positions fed to the engine per frame, so the trail stays round.
const SUBSTEPS: u32 = 8;

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn stop(_signal: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

type Point = (f64, f64);

/// One move of the visible cursor. It rests on `to` afterwards.
#[derive(Debug, Clone, Copy)]
struct Leg {
    from: Point,
    to: Point,
    leave: f64,
    arrive: f64,
}

impl Leg {
    fn at(&self, t: f64) -> Point {
        if t >= self.arrive {
            return self.to;
        }
        let x = ((t - self.leave) / (self.arrive - self.leave)).clamp(0.0, 1.0);
        let s = x * x * x * (x * (x * 6.0 - 15.0) + 10.0);
        let (dx, dy) = (self.to.0 - self.from.0, self.to.1 - self.from.1);
        let bow = (4.0 * s * (1.0 - s)) * (BOW.1 / dx.hypot(dy).max(1.0)).min(BOW.0);
        // Always bow upwards, like a wrist does.
        let side = if dx < 0.0 { -1.0 } else { 1.0 };
        (
            self.from.0 + dx * s + dy * bow * side,
            self.from.1 + dy * s - dx * bow * side,
        )
    }
}

/// Where the visible cursor is, planned from where the pointer went.
#[derive(Debug, Default)]
struct Path {
    legs: VecDeque<Leg>,
}

impl Path {
    /// The pointer was seen at `to` at `t`. `held` says that a button was
    /// down on the way, so the cursor must stay on what it drags.
    fn moved(&mut self, to: Point, t: f64, held: bool) {
        let Some(&last) = self.legs.back() else {
            self.legs.push_back(Leg {
                from: to,
                to,
                leave: t,
                arrive: t,
            });
            return;
        };
        let distance = (to.0 - last.to.0).hypot(to.1 - last.to.1);
        if distance == 0.0 {
            return;
        }
        let (mut leave, mut arrive) = (t, t);
        if distance >= STEP && !held {
            // A quick follow-up gets what time there is.
            let free = (last.seen() + LINGER).min(t);
            arrive = t - SETTLE.min((t - free) * 0.2);
            leave = free.max(arrive - (distance * 0.0009).clamp(GLIDE.0, GLIDE.1));
        }
        self.legs.push_back(Leg {
            from: last.to,
            to,
            leave,
            arrive,
        });
    }

    /// Forgets what ended before `t` and returns the place at `t`.
    fn at(&mut self, t: f64) -> Option<Point> {
        while self.legs.get(1).is_some_and(|next| next.leave <= t) {
            self.legs.pop_front();
        }
        self.legs.front().map(|leg| leg.at(t))
    }
}

impl Leg {
    /// The latest moment the real pointer can have reached `to`.
    fn seen(&self) -> f64 {
        self.arrive + SETTLE
    }
}

/// Something that shows on the cursor at a moment.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Mark {
    /// `None` when the application hides the pointer.
    Shape(Option<Shape>),
    Press,
    Release,
}

/// Draws the cursor of each written frame.
struct Overlay {
    epoch: Instant,
    path: Path,
    marks: VecDeque<(f64, Mark)>,
    sprite: Sprite,
    shape: Option<Shape>,
    pressed: Option<f64>,
    release: bool,
}

impl Overlay {
    fn new() -> Self {
        Self {
            epoch: Instant::now(),
            path: Path::default(),
            marks: VecDeque::new(),
            sprite: Sprite::new(),
            shape: Some(Shape::default()),
            pressed: None,
            release: false,
        }
    }

    fn instant(&self, t: f64) -> Instant {
        self.epoch + Duration::from_secs_f64(t.max(0.0))
    }

    /// Moves the cursor from the last frame at `from` to `t`.
    fn advance(&mut self, from: f64, t: f64, image: Rect) {
        for i in 1..=SUBSTEPS {
            let at = from + (t - from) * f64::from(i) / f64::from(SUBSTEPS);
            while self.marks.front().is_some_and(|m| m.0 <= at) {
                let (_, mark) = self.marks.pop_front().unwrap();
                self.apply(mark, at);
            }
            // A synthetic click lasts no time, so it stays down long enough to see.
            if self.release && self.pressed.is_some_and(|p| at >= p + PRESS.as_secs_f64()) {
                self.sprite.release();
                (self.pressed, self.release) = (None, false);
            }
            self.place(at);
        }
        self.sprite.advance(image, self.instant(t));
    }

    fn place(&mut self, at: f64) {
        match (self.path.at(at), self.shape) {
            (Some(hot), Some(shape)) => {
                let now = self.instant(at);
                self.sprite.place(hot, SCALE, shape, false, now);
            }
            _ => self.sprite.hide(),
        }
    }

    fn apply(&mut self, mark: Mark, at: f64) {
        match mark {
            Mark::Shape(shape) => self.shape = shape,
            Mark::Press => {
                self.place(at);
                self.sprite.press(self.instant(at));
                (self.pressed, self.release) = (Some(at), false);
            }
            Mark::Release => self.release = true,
        }
    }
}

/// Follows the display and keeps what changed since the last frame.
struct Source {
    capture: Capture,
    frame: Frame,
    damage: Option<Rect>,
    /// Without XInput 2 the pointer is polled and clicks stay unknown.
    events: bool,
    moved: bool,
    shape: bool,
    held: bool,
}

/// The pixels of one area.
type Patch = (Rect, Vec<u32>);

impl Source {
    fn new(capture: Capture) -> Result<Self, CaptureError> {
        let (w, h) = capture.size();
        let events = capture.select_pointer_buttons()?;
        Ok(Self {
            capture,
            frame: Frame::new(w, h),
            damage: Some(Rect::new(0, 0, w, h)),
            events,
            moved: true,
            shape: true,
            held: false,
        })
    }

    /// Takes the waiting X events and puts the pointer's part in `overlay`.
    fn drain(&mut self, overlay: &mut Overlay) -> Result<(), CaptureError> {
        let mut clicks = Vec::new();
        let held = self.held;
        while let Some(event) = self.capture.connection().poll_for_event()? {
            match event {
                Event::DamageNotify(e) => {
                    let area = Rect::new(
                        e.area.x.into(),
                        e.area.y.into(),
                        e.area.width.into(),
                        e.area.height.into(),
                    );
                    self.damage = Some(self.damage.map_or(area, |d| d.union(&area)));
                }
                Event::XfixesCursorNotify(_) => self.shape = true,
                Event::XinputRawMotion(_) => self.moved = true,
                // Four to seven are the wheel.
                Event::XinputRawButtonPress(e) if !(4..=7).contains(&e.detail) => {
                    self.held = true;
                    clicks.push(Mark::Press);
                }
                Event::XinputRawButtonRelease(e) if !(4..=7).contains(&e.detail) => {
                    self.held = false;
                    clicks.push(Mark::Release);
                }
                _ => {}
            }
        }
        let t = overlay.epoch.elapsed().as_secs_f64();
        if std::mem::take(&mut self.moved) || !clicks.is_empty() {
            let (x, y) = self.capture.pointer()?.0;
            overlay.path.moved((x.into(), y.into()), t, held);
        }
        if std::mem::take(&mut self.shape) {
            if let Some((image, _)) = self.capture.cursor()? {
                let clear = image.pixels.iter().all(|p| p >> 24 == 0);
                let shape = mark::read(&image.pixels, image.width as usize).unwrap_or_default();
                let mark = Mark::Shape((!clear).then_some(shape));
                overlay.marks.push_back((t, mark));
            }
        }
        overlay.marks.extend(clicks.into_iter().map(|m| (t, m)));
        Ok(())
    }

    /// The area that changed since the last call.
    fn patch(&mut self) -> Result<Option<Patch>, CaptureError> {
        let full = Rect::new(0, 0, self.frame.width, self.frame.height);
        let Some(area) = self.damage.take().map(|d| d.intersect(&full)) else {
            return Ok(None);
        };
        if area.is_empty() {
            return Ok(None);
        }
        self.capture.fetch_area(area, &mut self.frame)?;
        Ok(Some((area, copy(&self.frame, area))))
    }
}

fn row(frame: &Frame, area: Rect, y: i32) -> std::ops::Range<usize> {
    let start = y as usize * frame.width as usize + area.x as usize;
    start..start + area.w as usize
}

fn copy(frame: &Frame, area: Rect) -> Vec<u32> {
    let mut pixels = Vec::with_capacity((area.w * area.h) as usize);
    for y in area.y..area.bottom() {
        pixels.extend_from_slice(&frame.pixels[row(frame, area, y)]);
    }
    pixels
}

fn paste(frame: &mut Frame, (area, pixels): &Patch) {
    for (y, source) in (area.y..area.bottom()).zip(pixels.chunks_exact(area.w as usize)) {
        let range = row(frame, *area, y);
        frame.pixels[range].copy_from_slice(source);
    }
}

/// Holds the frames back and writes them with the cursor.
struct Film<W: Write> {
    out: W,
    fps: f64,
    /// The screen as of the last written frame, without the cursor.
    shown: Frame,
    waiting: VecDeque<Option<Patch>>,
    written: u64,
    bytes: Vec<u8>,
}

impl<W: Write> Film<W> {
    fn write_next(&mut self, overlay: &mut Overlay) -> io::Result<()> {
        let Some(patch) = self.waiting.pop_front() else {
            return Ok(());
        };
        if let Some(patch) = &patch {
            paste(&mut self.shown, patch);
        }
        let t = self.written as f64 / self.fps;
        let (w, h) = (self.shown.width, self.shown.height);
        let image = Rect::new(0, 0, w, h);
        overlay.advance((t - 1.0 / self.fps).max(0.0), t, image);
        let area = overlay.sprite.drawn();
        let under = (area, copy(&self.shown, area));
        overlay
            .sprite
            .draw(&mut Canvas::new(&mut self.shown.pixels, w, h, image));
        for (bytes, pixel) in self.bytes.chunks_exact_mut(4).zip(&self.shown.pixels) {
            bytes.copy_from_slice(&pixel.to_le_bytes());
        }
        if !area.is_empty() {
            paste(&mut self.shown, &under);
        }
        self.written += 1;
        self.out.write_all(&self.bytes)
    }
}

fn spawn_encoder(config: &RecordConfig, (w, h): (u32, u32)) -> io::Result<Child> {
    Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error"])
        .args(["-f", "rawvideo", "-pixel_format", "bgr0"])
        .args(["-video_size", &format!("{w}x{h}")])
        .args(["-framerate", &config.fps.to_string(), "-i", "pipe:0"])
        .args(&config.encoder)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
}

/// Films until a signal, the end of the display or the end of the encoder.
/// The queued frames are written in each case the encoder still takes them.
fn film(source: &mut Source, encoder: &mut Child, fps: u32) -> io::Result<()> {
    let (w, h) = source.capture.size();
    let mut overlay = Overlay::new();
    let mut film = Film {
        out: encoder.stdin.take().expect("the encoder input is a pipe"),
        fps: fps.into(),
        shown: Frame::new(w, h),
        waiting: VecDeque::new(),
        written: 0,
        bytes: vec![0; (w * h * 4) as usize],
    };
    let lead = (LEAD.as_secs_f64() * film.fps).ceil() as usize;
    let mut filmed: u64 = 0;
    while !STOP.load(Ordering::SeqCst) && encoder.try_wait()?.is_none() {
        let seen = source.drain(&mut overlay);
        let due = filmed as f64 / film.fps;
        let now = overlay.epoch.elapsed().as_secs_f64();
        if matches!(seen, Err(CaptureError::Closed(_))) {
            break;
        }
        if now < due {
            source.capture.wait(Duration::from_secs_f64(due - now));
            continue;
        }
        source.moved |= !source.events;
        // Video time is wall time, so a late frame repeats the last image.
        for _ in 0..((now - due) * film.fps) as u64 {
            film.waiting.push_back(None);
            filmed += 1;
        }
        match source.patch() {
            Ok(patch) => film.waiting.push_back(patch),
            Err(CaptureError::Closed(_)) => break,
            // A resized screen refuses the old area. Keep the last image.
            Err(_) => film.waiting.push_back(None),
        }
        filmed += 1;
        while film.waiting.len() > lead && !STOP.load(Ordering::SeqCst) {
            film.write_next(&mut overlay)?;
        }
    }
    while !film.waiting.is_empty() {
        film.write_next(&mut overlay)?;
    }
    Ok(())
}

pub fn run(config: RecordConfig) -> i32 {
    if is_own_display(env::var("DISPLAY").ok().as_deref(), config.display) {
        eprintln!("pickforge-viewer: refusing to record the host display");
        return EXIT_USAGE;
    }
    if procstat::read_start_ticks(config.xvfb_pid) != Some(config.xvfb_start_ticks) {
        eprintln!("pickforge-viewer: Xvfb identity does not match");
        return EXIT_DISPLAY;
    }
    let handler = stop as *const () as libc::sighandler_t;
    unsafe {
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
    let mut source = match Capture::connect(config.display).and_then(Source::new) {
        Ok(source) => source,
        Err(e) => {
            eprintln!("pickforge-viewer: {e}");
            return EXIT_DISPLAY;
        }
    };
    let mut encoder = match spawn_encoder(&config, source.capture.size()) {
        Ok(encoder) => encoder,
        Err(e) => {
            eprintln!("pickforge-viewer: cannot start ffmpeg: {e}");
            return 1;
        }
    };
    match film(&mut source, &mut encoder, config.fps) {
        Ok(()) => {}
        // The encoder closes its input when it reaches a cap.
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => {}
        Err(e) => eprintln!("pickforge-viewer: recording failed: {e}"),
    }
    match encoder.wait() {
        Ok(status) => status.code().unwrap_or(1),
        Err(_) => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(moves: &[(Point, f64)]) -> Path {
        let mut path = Path::default();
        for &(to, t) in moves {
            path.moved(to, t, false);
        }
        path
    }

    #[test]
    fn a_jump_becomes_a_glide_that_arrives_before_the_input() {
        let mut path = path(&[((100.0, 100.0), 0.0), ((900.0, 500.0), 2.0)]);
        assert_eq!(path.at(1.4), Some((100.0, 100.0)));
        let mut last = 100.0;
        for i in 1..12 {
            let (x, _) = path.at(1.52 + f64::from(i) * 0.033).unwrap();
            assert!(x > last && x - last < 200.0, "step {i}: {last} to {x}");
            last = x;
        }
        assert_eq!(path.at(1.95), Some((900.0, 500.0)));
        const { assert!(GLIDE.1 + SETTLE < 0.5) };
    }

    #[test]
    fn quick_moves_and_drags_stay_on_the_pointer() {
        let mut quick = path(&[
            ((0.0, 0.0), 0.0),
            ((300.0, 0.0), 1.0),
            ((600.0, 0.0), 1.016),
        ]);
        assert_eq!(quick.at(1.0), Some((300.0, 0.0)));
        assert_eq!(quick.at(1.016), Some((600.0, 0.0)));
        let mut drag = path(&[((0.0, 0.0), 0.0)]);
        drag.moved((300.0, 0.0), 1.0, true);
        assert_eq!(drag.at(0.99), Some((0.0, 0.0)));
        assert_eq!(drag.at(1.0), Some((300.0, 0.0)));
    }
}
