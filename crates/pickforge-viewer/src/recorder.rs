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
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;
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

/// Frames the writer can be behind before the capture skips images.
const BACKLOG: usize = 10;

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
    /// The latest press or release, which the next glide waits for.
    clicked: f64,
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
            let free = (last.seen().max(self.clicked) + LINGER).min(t);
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
    screen: Rect,
    path: Path,
    marks: VecDeque<(f64, Mark)>,
    sprite: Sprite,
    shape: Option<Shape>,
    pressed: Option<f64>,
    release: bool,
}

impl Overlay {
    fn new(epoch: Instant, screen: Rect) -> Self {
        Self {
            epoch,
            screen,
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
    fn advance(&mut self, from: f64, t: f64) {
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
        self.sprite.advance(self.screen, self.instant(t));
    }

    fn place(&mut self, at: f64) {
        match (self.path.at(at), self.shape) {
            (Some((x, y)), Some(shape)) => {
                let now = self.instant(at);
                // The bow must not leave the screen.
                let hot = (
                    x.clamp(0.0, f64::from(self.screen.w)),
                    y.clamp(0.0, f64::from(self.screen.h)),
                );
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

/// What the capture tells the writer, in the order it happened.
enum Message {
    /// The pointer was seen at a point, and if a button was down on the way.
    Moved(Point, f64, bool),
    Mark(f64, Mark),
    /// One frame. `None` repeats the last image.
    Frame(Option<Patch>),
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

    /// Takes the waiting X events and returns the pointer's part.
    fn drain(&mut self, epoch: Instant) -> Result<Vec<Message>, CaptureError> {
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
        let t = epoch.elapsed().as_secs_f64();
        let mut seen = Vec::new();
        if std::mem::take(&mut self.moved) || !clicks.is_empty() {
            let (x, y) = self.capture.pointer()?.0;
            seen.push(Message::Moved((x.into(), y.into()), t, held));
        }
        if std::mem::take(&mut self.shape) {
            if let Some((image, _)) = self.capture.cursor()? {
                let clear = image.pixels.iter().all(|p| p >> 24 == 0);
                let shape = mark::read(&image.pixels, image.width as usize).unwrap_or_default();
                seen.push(Message::Mark(t, Mark::Shape((!clear).then_some(shape))));
            }
        }
        seen.extend(clicks.into_iter().map(|m| Message::Mark(t, m)));
        Ok(seen)
    }

    /// The area that changed since the last call. `late` leaves it for later.
    fn patch(&mut self, late: bool) -> Result<Option<Patch>, CaptureError> {
        if late {
            return Ok(None);
        }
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
    overlay: Overlay,
    /// The screen as of the last written frame, without the cursor.
    shown: Frame,
    waiting: VecDeque<Option<Patch>>,
    written: u64,
    bytes: Vec<u8>,
}

impl<W: Write> Film<W> {
    fn new(out: W, fps: u32, epoch: Instant, (w, h): (u32, u32)) -> Self {
        Self {
            out,
            fps: fps.into(),
            overlay: Overlay::new(epoch, Rect::new(0, 0, w, h)),
            shown: Frame::new(w, h),
            waiting: VecDeque::new(),
            written: 0,
            bytes: vec![0; (w * h * 4) as usize],
        }
    }

    /// Writes until the capture ends, then what still waits.
    fn run(mut self, messages: Receiver<Message>, queued: &AtomicUsize) -> io::Result<()> {
        let lead = (LEAD.as_secs_f64() * self.fps).ceil() as usize;
        for message in messages {
            match message {
                Message::Moved(to, t, held) => self.overlay.path.moved(to, t, held),
                Message::Mark(t, mark) => {
                    if !matches!(mark, Mark::Shape(_)) {
                        self.overlay.path.clicked = t;
                    }
                    self.overlay.marks.push_back((t, mark));
                }
                Message::Frame(patch) => {
                    queued.fetch_sub(1, Ordering::SeqCst);
                    self.waiting.push_back(patch);
                }
            }
            // The first frame goes out at once, so a broken encoder fails early.
            while self.waiting.len() > lead || (self.written == 0 && !self.waiting.is_empty()) {
                self.write_next()?;
            }
        }
        while !self.waiting.is_empty() {
            self.write_next()?;
        }
        Ok(())
    }

    fn write_next(&mut self) -> io::Result<()> {
        if let Some(Some(patch)) = self.waiting.pop_front() {
            paste(&mut self.shown, &patch);
        }
        let t = self.written as f64 / self.fps;
        self.overlay.advance((t - 1.0 / self.fps).max(0.0), t);
        let (w, h) = (self.shown.width, self.shown.height);
        let area = self.overlay.sprite.drawn();
        let under = (area, copy(&self.shown, area));
        let mut canvas = Canvas::new(&mut self.shown.pixels, w, h, self.overlay.screen);
        self.overlay.sprite.draw(&mut canvas);
        for (bytes, pixel) in self
            .bytes
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(&self.shown.pixels)
        {
            *bytes = pixel.to_le_bytes();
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

/// Captures until a signal, the end of the display or the end of the encoder.
/// Dropping `out` then lets the writer finish.
fn capture(
    source: &mut Source,
    encoder: &mut Child,
    out: &Sender<Message>,
    queued: &AtomicUsize,
    (fps, epoch): (f64, Instant),
) {
    let mut filmed: u64 = 0;
    let frame = |patch| {
        queued.fetch_add(1, Ordering::SeqCst);
        out.send(Message::Frame(patch)).is_ok()
    };
    while !STOP.load(Ordering::SeqCst) && matches!(encoder.try_wait(), Ok(None)) {
        match source.drain(epoch) {
            Ok(seen) => {
                if seen.into_iter().any(|m| out.send(m).is_err()) {
                    return;
                }
            }
            Err(CaptureError::Closed(_)) => return,
            Err(_) => {}
        }
        let due = filmed as f64 / fps;
        let now = epoch.elapsed().as_secs_f64();
        if now < due {
            source.capture.wait(Duration::from_secs_f64(due - now));
            continue;
        }
        source.moved |= !source.events;
        // Video time is wall time, so a late frame repeats the last image.
        for _ in 0..((now - due) * fps) as u64 {
            frame(None);
            filmed += 1;
        }
        // While the encoder lags, the damage adds up instead of the images.
        let patch = match source.patch(queued.load(Ordering::SeqCst) > BACKLOG) {
            Ok(patch) => patch,
            Err(CaptureError::Closed(_)) => return,
            // A resized screen refuses the old area. Keep the last image.
            Err(_) => None,
        };
        if !frame(patch) {
            return;
        }
        filmed += 1;
    }
}

fn film(source: &mut Source, encoder: &mut Child, fps: u32) -> io::Result<()> {
    let size = source.capture.size();
    let epoch = Instant::now();
    let input = encoder.stdin.take().expect("the encoder input is a pipe");
    let film = Film::new(input, fps, epoch, size);
    let queued = AtomicUsize::new(0);
    let (out, messages) = channel();
    thread::scope(|scope| {
        let writer = scope.spawn(|| film.run(messages, &queued));
        capture(source, encoder, &out, &queued, (fps.into(), epoch));
        drop(out);
        writer.join().expect("the writer does not panic")
    })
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
    fn a_glide_waits_for_a_click_without_a_move() {
        let mut path = path(&[((0.0, 0.0), 0.0)]);
        path.clicked = 2.0;
        path.moved((800.0, 0.0), 2.2, false);
        assert_eq!(path.at(2.0 + LINGER), Some((0.0, 0.0)));
        assert_eq!(path.at(2.2), Some((800.0, 0.0)));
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
