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

pub fn bounds(x: i32, y: i32, m: Metrics) -> Rect {
    let pad = m.round(9.0) as i32;
    Rect::new(x - pad, y - pad, m.round(112.0), m.round(56.0))
}

pub fn draw(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    rect: Rect,
    image: Rect,
    agent_age: Option<Duration>,
) {
    if rect.intersect(&canvas.clip).is_empty() {
        return;
    }
    let scale = m.scale as f32;
    let x = (rect.x + m.round(8.0) as i32) as f32;
    let y = (rect.y + m.round(8.0) as i32) as f32;
    let area = Rect::new(rect.x, rect.y, m.round(40.0), m.round(44.0));
    let (fill, outline) = if agent_age.is_none() {
        (palette::MARBLE, palette::SURFACE)
    } else {
        (palette::SURFACE, palette::MARBLE)
    };
    let dist = |u: f32, v: f32| distance((u - x) / scale, (v - y) / scale);
    canvas.shade(area, palette::SURFACE, 92, |u, v| {
        (1.0 - dist(u, v - 4.0 * scale).max(0.0) / 9.0)
            .max(0.0)
            .powi(2)
    });
    canvas.shade(area, outline, 255, |u, v| 0.5 - dist(u, v) * scale);
    canvas.shade(area, fill, 255, |u, v| 0.5 - (dist(u, v) + 2.1) * scale);
    if let Some(age) = agent_age.filter(|age| *age < HOLD + FADE) {
        let opacity = 1.0 - age.saturating_sub(HOLD).as_secs_f32() / FADE.as_secs_f32();
        // Damage spans full rows. Flip the label near the right edge of
        // the PiP and omit it where even a full row cannot fit the badge.
        let mut bx = (x + m.px(15.0)) as i32;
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

pub fn ripple(canvas: &mut Canvas, ring: crate::pulse::Ring) {
    let center = (ring.center.0 as f32, ring.center.1 as f32);
    let radius = ring.radius as f32;
    let stroke = ring.width as f32;
    canvas.ring(center, radius, stroke, palette::EMBER, ring.alpha);
    canvas.ring(
        center,
        radius - stroke,
        stroke * 0.5,
        palette::MARBLE,
        ring.alpha / 2,
    );
    canvas.ring(
        center,
        radius - stroke,
        stroke * 2.0,
        palette::EMBER,
        ring.alpha / 8,
    );
}
