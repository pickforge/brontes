//! Geometry in logical pixels, independent of the session's X cursor theme.
use super::{palette, Canvas, Metrics, Rect, Text};
use std::time::{Duration, Instant};

pub const HOLD: Duration = Duration::from_millis(320);
pub const FADE: Duration = Duration::from_millis(280);

/// A single viewer-only transition in session pixels. Small deltas (notably
/// continuous drag samples) follow the real pointer directly.
pub struct Glide {
    from: (f64, f64),
    started: Instant,
    duration: Duration,
    pub next_frame: Instant,
}

impl Glide {
    pub fn new(from: (f64, f64), to: (i32, i32), now: Instant) -> Option<Self> {
        let distance = (to.0 as f64 - from.0).hypot(to.1 as f64 - from.1);
        (distance >= 24.0).then(|| Self {
            from,
            started: now,
            duration: Duration::from_millis((distance * 0.42).clamp(120.0, 200.0) as u64),
            next_frame: now + crate::pulse::FRAME,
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

// The distance to the inset kite, dilated with a round 3 px nib.
// Match the root cursor in desktop-linux.
fn distance(x: f32, y: f32) -> f32 {
    let mut d = f32::INFINITY;
    let mut inside = false;
    let mut a = (6.0, 19.0);
    for b in [(3.0, 3.0), (18.0, 11.0), (10.0, 13.0), (6.0, 19.0)] {
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let (u, v) = (x - a.0, y - a.1);
        let t = ((u * dx + v * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        d = d.min((u - t * dx).hypot(v - t * dy));
        if (a.1 > y) != (b.1 > y) && u < v * dx / dy {
            inside = !inside;
        }
        a = b;
    }
    (if inside { -d } else { d }) - 3.0
}

/// The cursor outline as an icon `size` pixels tall around `center`.
pub fn icon(canvas: &mut Canvas, center: (f32, f32), (size, stroke): (f32, f32), color: u32) {
    // With the nib, the kite spans 0..21 by 0..22 units.
    let s = size / 22.0;
    let (x, y) = (center.0 - 10.5 * s, center.1 - 11.0 * s);
    let area = Rect::new(
        x.floor() as i32 - 1,
        y.floor() as i32 - 1,
        (21.0 * s).ceil() as u32 + 3,
        (22.0 * s).ceil() as u32 + 3,
    );
    canvas.shade(area, color, 255, |u, v| {
        let d = distance((u - x) / s, (v - y) / s) * s;
        stroke / 2.0 + 0.5 - (d + stroke / 2.0).abs()
    });
}

/// The cursor state the session shows. The Brontes cursor theme marks each
/// image with its shape; any other image is an arrow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Shape {
    #[default]
    Arrow,
    Text,
    Link,
    Pressed,
    Busy,
    Grab,
    Grabbing,
    Blocked,
    Crosshair,
}

impl Shape {
    /// Read the mark that packages/desktop-linux/src/cursor-theme.ts writes.
    pub fn of(pixels: &[u32], width: u32) -> Shape {
        let at = |x: u32| pixels.get((width + x) as usize).copied();
        if width < 3 || at(1) != Some(0x0300_0000) {
            return Shape::Arrow;
        }
        match at(2).map(|p| (p & 0x00ff_ffff, p >> 24)) {
            Some((0, 2)) => Shape::Text,
            Some((0, 3)) => Shape::Link,
            Some((0, 4)) => Shape::Busy,
            Some((0, 5)) => Shape::Grab,
            Some((0, 6)) => Shape::Grabbing,
            Some((0, 7)) => Shape::Blocked,
            Some((0, 8)) => Shape::Crosshair,
            _ => Shape::Arrow,
        }
    }

    /// A shape with its own form has a centered hotspot.
    fn centered(self) -> bool {
        matches!(self, Shape::Text | Shape::Crosshair)
    }

    /// The arrow with a seal at its tail.
    fn sealed(self) -> bool {
        !self.centered() && self != Shape::Arrow
    }
}

#[derive(Clone, Copy)]
enum Prim {
    Line(f32, f32, f32, f32),
    /// Center, radius, start angle and clockwise sweep.
    Arc(f32, f32, f32, f32, f32),
}

const TURN: f32 = std::f32::consts::TAU;

fn ring(cx: f32, cy: f32, r: f32) -> Prim {
    Prim::Arc(cx, cy, r, 0.0, TURN)
}

fn dot(x: f32, y: f32) -> Prim {
    Prim::Line(x, y, x, y)
}

/// The kite, then one stroked mark. Match the theme in desktop-linux.
fn mark(shape: Shape, spin: f32) -> Option<(f32, Vec<Prim>)> {
    let (cx, cy) = (20.5, 21.5);
    Some(match shape {
        Shape::Arrow => return None,
        Shape::Text => (
            1.6,
            vec![
                Prim::Line(12.0, 4.0, 12.0, 20.0),
                Prim::Line(9.4, 4.0, 14.6, 4.0),
                Prim::Line(9.4, 20.0, 14.6, 20.0),
            ],
        ),
        Shape::Crosshair => (
            1.4,
            vec![
                Prim::Line(12.0, 2.5, 12.0, 9.0),
                Prim::Line(12.0, 15.0, 12.0, 21.5),
                Prim::Line(2.5, 12.0, 9.0, 12.0),
                Prim::Line(15.0, 12.0, 21.5, 12.0),
            ],
        ),
        Shape::Link => (1.4, vec![ring(cx, cy, 2.4)]),
        Shape::Pressed => (4.4, vec![dot(cx, cy)]),
        Shape::Busy => (
            1.4,
            vec![Prim::Arc(cx, cy, 3.0, spin - TURN / 4.0, TURN * 0.75)],
        ),
        Shape::Grab => (
            1.8,
            vec![
                dot(19.0, 20.0),
                dot(22.0, 20.0),
                dot(19.0, 23.0),
                dot(22.0, 23.0),
            ],
        ),
        Shape::Grabbing => (
            1.5,
            vec![
                dot(19.6, 20.6),
                dot(21.4, 20.6),
                dot(19.6, 22.4),
                dot(21.4, 22.4),
            ],
        ),
        Shape::Blocked => (
            1.4,
            vec![ring(cx, cy, 3.0), Prim::Line(18.4, 19.4, 22.6, 23.6)],
        ),
    })
}

fn prim_distance(prim: Prim, x: f32, y: f32) -> f32 {
    match prim {
        Prim::Line(x1, y1, x2, y2) => {
            let (dx, dy) = (x2 - x1, y2 - y1);
            let len = dx * dx + dy * dy;
            let t = if len == 0.0 {
                0.0
            } else {
                (((x - x1) * dx + (y - y1) * dy) / len).clamp(0.0, 1.0)
            };
            (x - x1 - t * dx).hypot(y - y1 - t * dy)
        }
        Prim::Arc(cx, cy, r, start, sweep) => {
            let offset = ((y - cy).atan2(x - cx) - start).rem_euclid(TURN);
            if offset <= sweep {
                return ((x - cx).hypot(y - cy) - r).abs();
            }
            let end = start + sweep;
            (x - cx - r * start.cos())
                .hypot(y - cy - r * start.sin())
                .min((x - cx - r * end.cos()).hypot(y - cy - r * end.sin()))
        }
    }
}

/// Distance to the mark's outer edge, with the same rim as the kite.
fn mark_distance((width, prims): &(f32, Vec<Prim>), x: f32, y: f32) -> f32 {
    prims
        .iter()
        .map(|p| prim_distance(*p, x, y))
        .fold(f32::INFINITY, f32::min)
        - width / 2.0
        - 2.1
}

pub fn bounds(x: i32, y: i32, m: Metrics) -> Rect {
    let pad = m.round(PAD) as i32;
    Rect::new(x - pad, y - pad, m.round(137.0), m.round(68.0))
}

/// Room above and left of the hotspot for a centered shape and its shadow.
const PAD: f64 = 21.0;

/// What the overlay shows: the agent badge age, the shape, and the busy turn
/// in radians.
pub struct Look {
    pub agent_age: Option<Duration>,
    pub shape: Shape,
    pub spin: f32,
}

pub fn draw(canvas: &mut Canvas, text: &mut Text, m: Metrics, rect: Rect, image: Rect, look: Look) {
    if rect.intersect(&canvas.clip).is_empty() {
        return;
    }
    let scale = m.scale as f32;
    let hot = (rect.x as f32 + m.px(PAD), rect.y as f32 + m.px(PAD));
    let colors = if look.agent_age.is_none() {
        (palette::MARBLE, palette::SURFACE)
    } else {
        (palette::SURFACE, palette::MARBLE)
    };
    let area = Rect::new(rect.x, rect.y, m.round(72.0), m.round(76.0));
    paint(canvas, area, hot, scale, &look, colors);
    if let Some(age) = look.agent_age.filter(|age| *age < HOLD + FADE) {
        let opacity = 1.0 - age.saturating_sub(HOLD).as_secs_f32() / FADE.as_secs_f32();
        // The badge keeps its place from the kite's origin for every shape,
        // moved right to keep a seal at the kite's tail clear.
        let (x, y) = (hot.0 - scale, hot.1 - scale);
        let seal = if look.shape.sealed() { 13.0 } else { 0.0 };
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
}

/// The shadow, then the kite and the mark, each with a rim and a core.
fn paint(
    canvas: &mut Canvas,
    area: Rect,
    hot: (f32, f32),
    scale: f32,
    look: &Look,
    (fill, outline): (u32, u32),
) {
    let kite = !look.shape.centered();
    let (ox, oy) = if kite {
        (hot.0 - scale, hot.1 - scale)
    } else {
        (hot.0 - 12.0 * scale, hot.1 - 12.0 * scale)
    };
    let mark = mark(look.shape, look.spin);
    let kite_d = |u: f32, v: f32| {
        if kite {
            distance((u - ox) / scale, (v - oy) / scale)
        } else {
            f32::INFINITY
        }
    };
    let mark_d = |u: f32, v: f32| {
        mark.as_ref().map_or(f32::INFINITY, |mk| {
            mark_distance(mk, (u - ox) / scale, (v - oy) / scale)
        })
    };
    canvas.shade(area, palette::SURFACE, 92, |u, v| {
        let d = kite_d(u, v - 4.0 * scale).min(mark_d(u, v - 4.0 * scale));
        (1.0 - d.max(0.0) / 9.0).max(0.0).powi(2)
    });
    for d in [&kite_d as &dyn Fn(f32, f32) -> f32, &mark_d] {
        canvas.shade(area, outline, 255, |u, v| 0.5 - d(u, v) * scale);
        canvas.shade(area, fill, 255, |u, v| 0.5 - (d(u, v) + 2.1) * scale);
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

/// An ember ring with a glow and a soft edge that widens as it fades.
pub fn ripple(canvas: &mut Canvas, ring: crate::pulse::Ring) {
    let (cx, cy) = (ring.center.0 as f32, ring.center.1 as f32);
    let radius = ring.radius as f32;
    let half = ring.width as f32 / 2.0;
    let blur = ring.blur as f32;
    let glow = ring.glow as f32;
    let reach = radius + half + blur + glow + 1.0;
    let area = Rect::new(
        (cx - reach).floor() as i32,
        (cy - reach).floor() as i32,
        (2.0 * reach).ceil() as u32 + 1,
        (2.0 * reach).ceil() as u32 + 1,
    );
    let edge = |px: f32, py: f32| ((px - cx).hypot(py - cy) - radius).abs() - half;
    canvas.shade(area, palette::EMBER, ring.alpha / 8, |px, py| {
        (1.0 - (px - cx).hypot(py - cy) / radius.max(1.0)).max(0.0)
    });
    // The glow spreads outward only, so the clicked point stays visible.
    canvas.shade(area, palette::EMBER, ring.alpha / 2, |px, py| {
        if (px - cx).hypot(py - cy) < radius - half {
            return 0.0;
        }
        (1.0 - edge(px, py).max(0.0) / (glow + blur))
            .max(0.0)
            .powi(2)
    });
    canvas.shade(area, palette::EMBER, ring.alpha, |px, py| {
        0.5 - edge(px, py) / (1.0 + blur)
    });
}
