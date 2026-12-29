//! The living Brontes cursor in the viewer window: where it glides, what it
//! damages and how it lands on the canvas. `pickforge_cursor` owns its look
//! and motion.
use super::{palette, Canvas, Metrics, Rect, Text};
use pickforge_cursor::{shape, Button, Cursor, Material, Options, Painter, Shape, Step};
use std::time::{Duration, Instant};

pub const HOLD: Duration = Duration::from_millis(320);
pub const FADE: Duration = Duration::from_millis(280);
/// How long a click or a tap stays pressed.
pub const PRESS: Duration = Duration::from_millis(90);
/// The redraw interval while the cursor moves.
pub const FRAME: Duration = Duration::from_millis(8);
/// The longest a click ring lasts.
pub const RING: Duration = Duration::from_millis((pickforge_cursor::RING * 1000.0) as u64);

/// A single viewer-only transition in session pixels. Small deltas (notably
/// continuous drag samples) follow the real pointer directly.
pub struct Glide {
    from: (f64, f64),
    started: Instant,
    duration: Duration,
}

impl Glide {
    pub fn new(from: (f64, f64), to: (i32, i32), now: Instant) -> Option<Self> {
        let distance = (to.0 as f64 - from.0).hypot(to.1 as f64 - from.1);
        (distance >= 24.0).then(|| Self {
            from,
            started: now,
            duration: Duration::from_millis((distance * 0.42).clamp(120.0, 200.0) as u64),
        })
    }

    pub fn end(&self) -> Instant {
        self.started + self.duration
    }

    pub fn position(&self, to: (i32, i32), now: Instant) -> (f64, f64) {
        let elapsed = now.saturating_duration_since(self.started);
        let x = (elapsed.as_secs_f64() / self.duration.as_secs_f64()).min(1.0);
        // Solve x(t) for the brand curve cubic-bezier(.16, 1, .3, 1).
        let mut t = x;
        for _ in 0..4 {
            let error = ((0.58 * t - 0.06) * t + 0.48) * t - x;
            t -= error / ((1.74 * t - 0.12) * t + 0.48);
        }
        let progress = 1.0 - (1.0 - t).powi(3);
        (
            self.from.0 + (to.0 as f64 - self.from.0) * progress,
            self.from.1 + (to.1 as f64 - self.from.1) * progress,
        )
    }
}

/// How far the painted image reaches from the hotspot, a point of the trail
/// and a click, in logical pixels. The engine fades effects out before the
/// image ends.
const HEAD: (f64, f64) = (-24.0, 44.0);
const TRAIL: (f64, f64) = (-16.0, 32.0);
const CLICK: (f64, f64) = (-56.0, 56.0);
/// The trail ends this far behind the tip, where the image edge fades it out.
/// A wider image would cost more than a frame on a long flick.
const TRAIL_REACH: f64 = 140.0;

/// One engine cursor and the last image it painted. Positions come in window
/// pixels; the engine works in logical ones.
pub struct Sprite {
    cursor: Cursor,
    painter: Painter,
    pixels: Vec<u32>,
    /// The painted window area. Empty when nothing shows.
    area: Rect,
    /// The part of `area` inside the image.
    drawn: Rect,
    image: Rect,
    scale: f64,
    /// Recent positions and their times, which the trail follows.
    path: Vec<(f64, f64, f64)>,
    /// Running clicks: position and start.
    clicks: Vec<(f64, f64, f64)>,
    epoch: Instant,
    placed: bool,
    stale: bool,
}

impl Sprite {
    pub fn new() -> Self {
        let mut cursor = Cursor::new(Options::default());
        cursor.reset_hidden();
        Self {
            cursor,
            painter: Painter::default(),
            pixels: Vec::new(),
            area: Rect::default(),
            drawn: Rect::default(),
            image: Rect::default(),
            scale: 1.0,
            path: Vec::new(),
            clicks: Vec::new(),
            epoch: Instant::now(),
            placed: false,
            stale: false,
        }
    }

    fn time(&self, now: Instant) -> f64 {
        now.saturating_duration_since(self.epoch).as_secs_f64()
    }

    /// The window rows and columns the last image covers.
    pub fn drawn(&self) -> Rect {
        self.drawn
    }

    pub fn shape(&self) -> Shape {
        self.cursor.shape()
    }

    pub fn material(&self) -> Material {
        self.cursor.options.material
    }

    /// Forgets the position, which a new layout made stale.
    pub fn unplace(&mut self) {
        self.placed = false;
    }

    pub fn has_clicks(&self) -> bool {
        !self.clicks.is_empty()
    }

    /// The hotspot in window pixels, once the cursor was placed.
    pub fn hot(&self) -> Option<(f64, f64)> {
        let (x, y) = self.cursor.position();
        self.placed.then_some((x * self.scale, y * self.scale))
    }

    pub fn style(&mut self, material: Material, reduced_motion: bool) {
        self.stale |= self.cursor.options.material != material;
        self.cursor.options.material = material;
        self.cursor.options.reduced_motion = reduced_motion;
    }

    /// Shows `shape` with its hotspot at `hot`, fading in if it was gone.
    /// `warp` jumps there without a trail.
    pub fn place(&mut self, hot: (f64, f64), scale: f64, shape: Shape, warp: bool, now: Instant) {
        let t = self.time(now);
        let (x, y) = (hot.0 / scale, hot.1 / scale);
        let gone = self.cursor.is_hidden();
        if gone {
            self.cursor.snap_shape(shape);
        } else if self.cursor.shape() != shape {
            self.cursor.set_shape(shape);
        }
        self.stale |= gone || self.cursor.position() != (x, y) || self.scale != scale;
        if warp || gone || !self.placed || self.scale != scale {
            self.path.clear();
            self.cursor.warp_to(x, y);
        }
        self.scale = scale;
        self.placed = true;
        self.cursor.move_to(x, y, t);
        self.path.push((t, x, y));
        self.cursor.show();
    }

    /// Fades out where it is.
    pub fn hide(&mut self) {
        self.cursor.hide();
    }

    /// Takes the cursor and its clicks off the screen at once.
    pub fn clear(&mut self) {
        // A new engine cursor, so no press or heat outlives the interruption.
        let (x, y) = self.cursor.position();
        self.cursor = Cursor::new(self.cursor.options);
        self.cursor.warp_to(x, y);
        self.cursor.reset_hidden();
        // Its first image is this empty one.
        let _ = self.cursor.advance(0.0);
        self.path.clear();
        self.clicks.clear();
        self.area = Rect::default();
        self.drawn = Rect::default();
    }

    /// Presses at the hotspot and starts a click ring there.
    pub fn press(&mut self, now: Instant) {
        let t = self.time(now);
        self.cursor.press(Button::Main, t);
        let (x, y) = self.cursor.position();
        self.clicks.push((x, y, t));
    }

    pub fn release(&mut self) {
        self.cursor.release();
    }

    /// Only the ring, at a window point away from the cursor.
    pub fn ring(&mut self, at: (f64, f64), scale: f64, now: Instant) {
        let t = self.time(now);
        self.scale = scale;
        let (x, y) = (at.0 / scale, at.1 / scale);
        self.cursor.ring(Button::Main, (x, y), t);
        self.clicks.push((x, y, t));
    }

    /// Moves the engine to `now` and paints what changed. The flag says that
    /// the window rows of the old and new `drawn` area need a redraw.
    pub fn advance(&mut self, image: Rect, now: Instant) -> (Step, bool) {
        let t = self.time(now);
        let step = self.cursor.advance(t);
        self.clicks.retain(|c| t - c.2 < pickforge_cursor::RING);
        // Keep one position older than the trail, where the trail ends.
        let old = self
            .path
            .partition_point(|p| p.0 < t - pickforge_cursor::SHUTTER);
        self.path.drain(..old.saturating_sub(1));
        let changed = step == Step::Paint || self.stale || image != self.image;
        if changed {
            self.stale = false;
            self.image = image;
            self.paint();
        }
        (step, changed)
    }

    fn paint(&mut self) {
        let mut bounds: Option<(f64, f64, f64, f64)> = None;
        let mut add = |x: f64, y: f64, (from, to): (f64, f64)| {
            let b = bounds.get_or_insert((x + from, y + from, x + to, y + to));
            *b = (
                b.0.min(x + from),
                b.1.min(y + from),
                b.2.max(x + to),
                b.3.max(y + to),
            );
        };
        let (x, y) = self.cursor.position();
        if !self.cursor.is_hidden() {
            add(x, y, HEAD);
            for p in &self.path {
                let near = |at: f64, tip: f64| at.clamp(tip - TRAIL_REACH, tip + TRAIL_REACH);
                add(near(p.1, x), near(p.2, y), TRAIL);
            }
        }
        for c in &self.clicks {
            add(c.0, c.1, CLICK);
        }
        let Some((x0, y0, x1, y1)) = bounds else {
            self.area = Rect::default();
            self.drawn = Rect::default();
            return;
        };
        let s = self.scale;
        let (x0, y0) = ((x0 * s).floor(), (y0 * s).floor());
        let (w, h) = (
            ((x1 * s).ceil() - x0) as usize,
            ((y1 * s).ceil() - y0) as usize,
        );
        self.area = Rect::new(x0 as i32, y0 as i32, w as u32, h as u32);
        self.drawn = self.area.intersect(&self.image);
        self.pixels.resize(w * h, 0);
        self.painter.paint(
            &self.cursor,
            &mut self.pixels,
            (w, h),
            ((x * s - x0) as f32, (y * s - y0) as f32),
            s as f32,
        );
    }

    /// Puts the last image over the canvas. Its pixels are premultiplied.
    pub fn draw(&self, canvas: &mut Canvas) {
        let visible = self.drawn.intersect(&canvas.clip);
        for y in visible.y..visible.bottom() {
            let row = ((y - self.area.y) as u32 * self.area.w) as usize;
            for x in visible.x..visible.right() {
                let source = self.pixels[row + (x - self.area.x) as usize];
                let keep = 255 - (source >> 24);
                if keep < 255 {
                    let i = (y as u32 * canvas.width + x as u32) as usize;
                    let under = canvas.buf[i];
                    let mix = |shift: u32| {
                        let d = (((under >> shift) & 0xff) * keep + 127) / 255;
                        (((source >> shift) & 0xff) + d).min(255) << shift
                    };
                    canvas.buf[i] = mix(16) | mix(8) | mix(0);
                }
            }
        }
    }
}

/// The cursor outline as an icon `size` pixels tall around `center`.
pub fn icon(canvas: &mut Canvas, center: (f32, f32), (size, stroke): (f32, f32), color: u32) {
    // With the nib, the engine's kite spans -1..20 by -1..21 units.
    let s = size / 22.0;
    let (x, y) = (center.0 - 9.5 * s, center.1 - 10.0 * s);
    let area = Rect::new(
        (x - s).floor() as i32 - 1,
        (y - s).floor() as i32 - 1,
        (21.0 * s).ceil() as u32 + 3,
        (22.0 * s).ceil() as u32 + 3,
    );
    canvas.shade(area, color, 255, |u, v| {
        let d = shape::body(shape::Body::Kite, (u - x) / s, (v - y) / s) * s;
        stroke / 2.0 + 0.5 - (d + stroke / 2.0).abs()
    });
}

/// The "Brontes" badge beside the agent's cursor at `hot`, `age` after its
/// last move.
pub fn label(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    (hot, image): ((f64, f64), Rect),
    (age, shape): (Duration, Shape),
) {
    if age >= HOLD + FADE {
        return;
    }
    let opacity = 1.0 - age.saturating_sub(HOLD).as_secs_f32() / FADE.as_secs_f32();
    // The badge keeps its place from the kite's origin for every shape,
    // moved right to keep a seal at the kite's tail clear.
    let scale = m.scale as f32;
    let (x, y) = (hot.0 as f32 - scale, hot.1 as f32 - scale);
    let seal = if shape.seal().is_some() { 13.0 } else { 0.0 };
    // Damage spans full rows. Flip the label near the right edge of
    // the PiP and omit it where even a full row cannot fit the badge.
    let mut bx = (x + m.px(15.0 + seal)) as i32;
    let by = (y + m.px(18.0)) as i32;
    let width = m.round(BADGE_WIDTH) as i32;
    if bx + width > image.right() {
        bx = (x - m.px(8.0)) as i32 - width;
    }
    if bx >= image.x && by + m.round(BADGE_HEIGHT) as i32 <= image.bottom() {
        badge(canvas, text, m, bx, by, opacity);
    }
}

const BADGE_WIDTH: f64 = 77.0;
const BADGE_HEIGHT: f64 = 24.0;

fn badge(canvas: &mut Canvas, text: &mut Text, m: Metrics, x: i32, y: i32, opacity: f32) {
    let w = m.round(BADGE_WIDTH);
    let h = m.round(BADGE_HEIGHT);
    let area = Rect::new(x, y, w, h);
    let r = h as f32 / 2.0;
    let visible = area.intersect(&canvas.clip);
    if visible.is_empty() {
        return;
    }
    let mut pixels = vec![0; (w * h) as usize];
    let mut badge = Canvas::new(&mut pixels, w, h, Rect::new(0, 0, w, h));
    let rect = badge.clip;
    badge.fill(rect, palette::SURFACE_2);
    badge.rounded_outline(rect, r, m.px(1.0), palette::WHITE, palette::HAIRLINE_STRONG);
    badge.ring((m.px(12.0), r), m.px(2.5), m.px(3.0), palette::EMBER, 255);
    text.draw(
        &mut badge,
        "Brontes",
        m.px(21.0),
        r,
        m.px(12.0),
        palette::TEXT,
    );
    for py in visible.y..visible.bottom() {
        for px in visible.x..visible.right() {
            let coverage = (0.5
                - super::rounded_distance(area, r, px as f32 + 0.5, py as f32 + 0.5))
            .clamp(0.0, 1.0);
            let i = (py as u32 * canvas.width + px as u32) as usize;
            let source = pixels[((py - y) as u32 * w + (px - x) as u32) as usize];
            canvas.buf[i] = super::blend(
                canvas.buf[i],
                source,
                (255.0 * opacity * coverage).round() as u32,
            );
        }
    }
}
