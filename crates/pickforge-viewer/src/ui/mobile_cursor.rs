//! Viewer-only Brontes mobile touch cursor (#657).
//!
//! Phones have no desktop pointer; this renders touch intent and gesture
//! feedback strictly inside the native PiP viewer (never on the device
//! display, so captured frames and visual checks stay unpolluted).

use super::cursor::{Glide, Sprite, PRESS};
use super::{palette, Canvas, Metrics, Rect, Text};
use pickforge_cursor::{Material, Shape};
use std::f32::consts::{FRAC_PI_2, TAU};
use std::time::{Duration, Instant};

/// Nominal touch fingertip seal diameter in logical pixels (~44 dp reference
/// scaled cleanly to PiP viewport space).
pub const SEAL_DIAMETER: f64 = 24.0;
/// Maximum chip characters shown beside a target highlight.
const MAX_CHIP_CHARS: usize = 44;

/// A viewer-only mobile gesture overlay rendered over an Android frame.
#[derive(Debug, Clone, PartialEq)]
pub enum MobileGesture {
    /// Pre-tap intent: cursor + semantic bounds outline + source chip.
    Intent {
        center: (f32, f32),
        bounds: Option<Rect>,
        chip: Option<String>,
        agent: bool,
    },
    /// Completed or active tap: the cursor presses and rings.
    Tap { center: (f32, f32), agent: bool },
    /// Long press with clockwise radial progress ring (`0.0..=1.0`).
    LongPress {
        center: (f32, f32),
        progress: f32,
        agent: bool,
    },
    /// Swipe or fling along the actual path (`from -> to`).
    Swipe {
        from: (f32, f32),
        to: (f32, f32),
        progress: f32,
        agent: bool,
    },
    /// Two-finger pinch or rotate with two linked fingertip seals.
    Pinch {
        first: (f32, f32),
        second: (f32, f32),
        agent: bool,
    },
    /// Active text field focus halo.
    Focus { bounds: Rect, agent: bool },
}

impl MobileGesture {
    /// Where the cursor's tip is `along` the gesture. A pinch and a focus
    /// halo have no cursor.
    fn tip(&self, along: f32) -> Option<((f32, f32), bool)> {
        match *self {
            Self::Intent { center, agent, .. }
            | Self::Tap { center, agent }
            | Self::LongPress { center, agent, .. } => Some((center, agent)),
            Self::Swipe {
                from, to, agent, ..
            } => Some((
                (
                    from.0 + (to.0 - from.0) * along,
                    from.1 + (to.1 - from.1) * along,
                ),
                agent,
            )),
            Self::Pinch { .. } | Self::Focus { .. } => None,
        }
    }
}

/// The cursor that acts out touch gestures. It glides from where the last one
/// ended, presses while it touches, then fades out.
pub struct Touch {
    pub sprite: Sprite,
    glide: Option<Glide>,
    /// When the tip reaches the gesture, also as a part of its duration.
    arrive: (Instant, f32),
    pressed: Option<Instant>,
}

impl Touch {
    pub fn new() -> Self {
        Self {
            sprite: Sprite::new(),
            glide: None,
            arrive: (Instant::now(), 0.0),
            pressed: None,
        }
    }

    pub fn start(
        &mut self,
        gesture: &MobileGesture,
        duration: Duration,
        now: Instant,
        reduced_motion: bool,
    ) {
        self.sprite.release();
        self.pressed = None;
        let Some((to, _)) = gesture.tip(0.0) else {
            self.glide = None;
            self.sprite.hide();
            return;
        };
        self.glide = self
            .sprite
            .hot()
            .filter(|_| !reduced_motion)
            .and_then(|from| Glide::new(from, (to.0.round() as i32, to.1.round() as i32), now));
        // A short gesture keeps most of its time for itself.
        let at = self
            .glide
            .as_ref()
            .map_or(now, |g| g.end().min(now + duration / 4));
        let part = at.duration_since(now).as_secs_f32() / duration.as_secs_f32().max(0.001);
        self.arrive = (at, part);
    }

    /// Acts out `gesture` at `progress` from 0 to 1.
    pub fn drive(
        &mut self,
        gesture: &MobileGesture,
        progress: f32,
        scale: f64,
        now: Instant,
        reduced_motion: bool,
    ) {
        let along = if reduced_motion {
            1.0
        } else {
            ((progress - self.arrive.1) / (1.0 - self.arrive.1)).clamp(0.0, 1.0)
        };
        let Some((tip, agent)) = gesture.tip(along) else {
            return;
        };
        if now >= self.arrive.0 || progress >= 1.0 {
            self.glide = None;
        }
        let to = (tip.0.round() as i32, tip.1.round() as i32);
        let hot = self
            .glide
            .as_ref()
            .map_or((tip.0 as f64, tip.1 as f64), |g| g.position(to, now));
        let material = if agent {
            Material::Obsidian
        } else {
            Material::Marble
        };
        self.sprite.style(material, reduced_motion);
        self.sprite.place(hot, scale, Shape::Arrow, false, now);
        let touches = !matches!(gesture, MobileGesture::Intent { .. });
        if touches && self.glide.is_none() {
            match self.pressed {
                None => {
                    self.sprite.press(now);
                    self.pressed = Some(now);
                }
                Some(at) if matches!(gesture, MobileGesture::Tap { .. }) && now >= at + PRESS => {
                    self.sprite.release();
                }
                Some(_) => {}
            }
        }
    }

    /// The image moved: the next gesture starts at its own point.
    pub fn forget(&mut self) {
        self.glide = None;
        self.sprite.unplace();
    }

    /// The gesture ended: the finger leaves and the cursor fades out.
    pub fn lift(&mut self) {
        self.glide = None;
        self.sprite.release();
        self.sprite.hide();
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct MobileLook {
    pub reduced_motion: bool,
}

fn accent_pair(agent: bool) -> (u32, u32) {
    if agent {
        (palette::EMBER, palette::MARBLE)
    } else {
        (palette::MARBLE, palette::SURFACE)
    }
}

fn draw_fingertip_seal(
    canvas: &mut Canvas,
    center: (f32, f32),
    radius: f32,
    m: Metrics,
    agent: bool,
    alpha: u8,
) {
    let (core, rim) = accent_pair(agent);
    let fill_alpha = (alpha as u32 * 56 / 255) as u8;
    canvas.dot(center, radius, core, fill_alpha);
    canvas.ring(center, radius, m.px(2.0), rim, alpha);
    canvas.ring(
        center,
        (radius - m.px(2.0)).max(1.0),
        m.px(1.5),
        core,
        alpha,
    );
    canvas.dot(center, m.px(2.4), rim, alpha);
}

fn draw_target_chip(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    anchor: Rect,
    image: Rect,
    chip: &str,
) {
    let label: String = chip.chars().take(MAX_CHIP_CHARS).collect();
    if label.is_empty() {
        return;
    }
    let height = m.round(22.0);
    let est_width = m.round((label.chars().count() as f64 * 6.8 + 20.0).clamp(64.0, 280.0));
    let mut x = anchor.x;
    if x + est_width as i32 > image.right() {
        x = (image.right() - est_width as i32).max(image.x);
    }
    let mut y = anchor.y - height as i32 - m.round(6.0) as i32;
    if y < image.y {
        y = (anchor.bottom() + m.round(6.0) as i32).min(image.bottom() - height as i32);
    }
    let pill = Rect::new(x, y, est_width, height);
    let radius = height as f32 / 2.0;
    canvas.rounded(pill, radius, palette::SURFACE_2, 236);
    canvas.rounded_outline(
        pill,
        radius,
        m.px(1.0),
        palette::EMBER,
        palette::HAIRLINE_STRONG.max(140),
    );
    text.draw(
        canvas,
        &label,
        pill.x as f32 + m.px(10.0),
        pill.y as f32 + height as f32 / 2.0,
        m.px(11.0),
        palette::TEXT,
    );
}

fn draw_segment(
    canvas: &mut Canvas,
    a: (f32, f32),
    b: (f32, f32),
    width: f32,
    color: u32,
    alpha: u8,
) {
    let min_x = a.0.min(b.0) - width - 2.0;
    let min_y = a.1.min(b.1) - width - 2.0;
    let max_x = a.0.max(b.0) + width + 2.0;
    let max_y = a.1.max(b.1) + width + 2.0;
    let area = Rect::new(
        min_x.floor() as i32,
        min_y.floor() as i32,
        (max_x - min_x).ceil().max(1.0) as u32,
        (max_y - min_y).ceil().max(1.0) as u32,
    );
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len_sq = dx * dx + dy * dy;
    let half = width / 2.0;
    canvas.shade(area, color, alpha, |px, py| {
        let t = if len_sq <= f32::EPSILON {
            0.0
        } else {
            (((px - a.0) * dx + (py - a.1) * dy) / len_sq).clamp(0.0, 1.0)
        };
        let dist = (px - (a.0 + t * dx)).hypot(py - (a.1 + t * dy));
        0.5 + half - dist
    });
}

struct ArcSpec {
    center: (f32, f32),
    radius: f32,
    stroke: f32,
    progress: f32,
}

fn draw_progress_arc(canvas: &mut Canvas, spec: ArcSpec, color: u32, alpha: u8) {
    let sweep = spec.progress.clamp(0.0, 1.0) * TAU;
    if sweep <= 0.01 {
        return;
    }
    let reach = spec.radius + spec.stroke + 2.0;
    let area = Rect::new(
        (spec.center.0 - reach).floor() as i32,
        (spec.center.1 - reach).floor() as i32,
        (reach * 2.0).ceil() as u32,
        (reach * 2.0).ceil() as u32,
    );
    let start = -FRAC_PI_2;
    let half = spec.stroke / 2.0;
    canvas.shade(area, color, alpha, |px, py| {
        let angle = ((py - spec.center.1).atan2(px - spec.center.0) - start).rem_euclid(TAU);
        if angle > sweep {
            return 0.0;
        }
        let d = ((px - spec.center.0).hypot(py - spec.center.1) - spec.radius).abs();
        0.5 + half - d
    });
}

struct IntentSpec<'a> {
    center: (f32, f32),
    bounds: Option<Rect>,
    chip: Option<&'a str>,
    agent: bool,
}

fn draw_intent(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    image: Rect,
    spec: IntentSpec<'_>,
) {
    let (core, _) = accent_pair(spec.agent);
    if let Some(target) = spec.bounds {
        let clipped = target.intersect(&image);
        if !clipped.is_empty() {
            canvas.rounded_outline(clipped, m.px(6.0), m.px(1.5), core, 210);
            if let Some(label) = spec.chip {
                draw_target_chip(canvas, text, m, clipped, image, label);
            }
        }
    } else if let Some(label) = spec.chip {
        let half = m.px(12.0).round() as i32;
        let size = m.px(24.0).round().max(1.0) as u32;
        let anchor = Rect::new(
            spec.center.0 as i32 - half,
            spec.center.1 as i32 - half,
            size,
            size,
        );
        draw_target_chip(canvas, text, m, anchor, image, label);
    }
}

/// Convert a device pixel coordinate into viewer canvas coordinates inside `image`.
pub fn map_device_point(
    point: (f32, f32),
    device_size: (u32, u32),
    image: Rect,
) -> Option<(f32, f32)> {
    if device_size.0 == 0 || device_size.1 == 0 || image.is_empty() {
        return None;
    }
    let sx = image.w as f32 / device_size.0 as f32;
    let sy = image.h as f32 / device_size.1 as f32;
    Some((image.x as f32 + point.0 * sx, image.y as f32 + point.1 * sy))
}

/// Convert a device pixel bounding box `(x, y, w, h)` into viewer canvas coordinates.
pub fn map_device_rect(
    bounds: (u32, u32, u32, u32),
    device_size: (u32, u32),
    image: Rect,
) -> Option<Rect> {
    let (x0, y0) = map_device_point((bounds.0 as f32, bounds.1 as f32), device_size, image)?;
    let (x1, y1) = map_device_point(
        ((bounds.0 + bounds.2) as f32, (bounds.1 + bounds.3) as f32),
        device_size,
        image,
    )?;
    let w = (x1 - x0).round().max(1.0) as u32;
    let h = (y1 - y0).round().max(1.0) as u32;
    Some(Rect::new(x0.round() as i32, y0.round() as i32, w, h))
}

/// Render a viewer-side Brontes mobile cursor gesture into `canvas`.
pub fn draw(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    image: Rect,
    gesture: &MobileGesture,
    look: MobileLook,
) {
    if image.intersect(&canvas.clip).is_empty() {
        return;
    }
    let base_radius = m.px(SEAL_DIAMETER / 2.0);
    match gesture {
        MobileGesture::Intent {
            center,
            bounds,
            chip,
            agent,
        } => draw_intent(
            canvas,
            text,
            m,
            image,
            IntentSpec {
                center: *center,
                bounds: *bounds,
                chip: chip.as_deref(),
                agent: *agent,
            },
        ),
        // The cursor alone shows a tap.
        MobileGesture::Tap { .. } => {}
        MobileGesture::LongPress {
            center,
            progress,
            agent,
        } => {
            let (core, _) = accent_pair(*agent);
            draw_progress_arc(
                canvas,
                ArcSpec {
                    center: *center,
                    radius: base_radius + m.px(4.5),
                    stroke: m.px(2.6),
                    progress: *progress,
                },
                core,
                250,
            );
        }
        // The cursor's trail shows a swipe. Without motion, a line does.
        MobileGesture::Swipe {
            from, to, agent, ..
        } => {
            if look.reduced_motion {
                let (core, _) = accent_pair(*agent);
                draw_segment(canvas, *from, *to, m.px(4.0), core, 150);
            }
        }
        MobileGesture::Pinch {
            first,
            second,
            agent,
        } => {
            let (_, rim) = accent_pair(*agent);
            draw_segment(canvas, *first, *second, m.px(1.5), rim, 165);
            draw_fingertip_seal(canvas, *first, base_radius * 0.85, m, *agent, 235);
            draw_fingertip_seal(canvas, *second, base_radius * 0.85, m, *agent, 235);
        }
        MobileGesture::Focus { bounds, agent } => {
            let (core, _) = accent_pair(*agent);
            let clipped = bounds.intersect(&image);
            if !clipped.is_empty() {
                canvas.rounded_outline(clipped, m.px(8.0), m.px(2.0), core, 220);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIZE: (u32, u32) = (240, 360);

    fn render(touch: &mut Touch, gesture: &MobileGesture, reduced_motion: bool) -> Vec<u32> {
        let image = Rect::new(0, 0, SIZE.0, SIZE.1);
        let m = Metrics { scale: 1.0 };
        let mut buf = vec![palette::SURFACE; (SIZE.0 * SIZE.1) as usize];
        let mut canvas = Canvas::new(&mut buf, SIZE.0, SIZE.1, image);
        draw(
            &mut canvas,
            &mut Text::new(),
            m,
            image,
            gesture,
            MobileLook { reduced_motion },
        );
        touch.sprite.draw(&mut canvas);
        buf
    }

    fn tap(center: (f32, f32), agent: bool) -> MobileGesture {
        MobileGesture::Tap { center, agent }
    }

    /// Starts `gesture` at `now` and runs it for `ms` of its 400.
    fn run(touch: &mut Touch, gesture: &MobileGesture, now: Instant, ms: u64) -> Instant {
        touch.start(gesture, Duration::from_millis(400), now, false);
        let mut at = now;
        for step in 0..=ms / 8 {
            at = now + Duration::from_millis(step * 8);
            touch.drive(gesture, (step * 8) as f32 / 400.0, 1.0, at, false);
            touch.sprite.advance(Rect::new(0, 0, SIZE.0, SIZE.1), at);
        }
        at
    }

    #[test]
    fn renders_distinct_agent_and_human_taps() {
        let now = Instant::now();
        let [agent, human] = [true, false].map(|agent| {
            let gesture = tap((100.0, 160.0), agent);
            let mut touch = Touch::new();
            run(&mut touch, &gesture, now, 200);
            render(&mut touch, &gesture, false)
        });
        assert!(agent.iter().any(|&p| p != palette::SURFACE));
        assert!(human.iter().any(|&p| p != palette::SURFACE));
        assert_ne!(agent, human);
    }

    #[test]
    fn the_next_gesture_glides_from_the_last_point() {
        let mut touch = Touch::new();
        let now = Instant::now();
        let end = run(&mut touch, &tap((40.0, 40.0), true), now, 200);
        touch.lift();
        let next = tap((200.0, 300.0), true);
        touch.start(&next, Duration::from_millis(400), end, false);
        touch.drive(&next, 0.05, 1.0, end + Duration::from_millis(20), false);
        let (x, y) = touch.sprite.hot().unwrap();
        assert!(x > 40.0 && x < 200.0 && y > 40.0 && y < 300.0, "{x} {y}");
        touch.drive(&next, 0.5, 1.0, end + Duration::from_millis(200), false);
        assert_eq!(touch.sprite.hot(), Some((200.0, 300.0)));
    }

    #[test]
    fn renders_intent_chip_long_press_swipe_pinch_and_reduced_motion() {
        let gestures = [
            MobileGesture::Intent {
                center: (120.0, 180.0),
                bounds: Some(Rect::new(80, 160, 80, 40)),
                chip: Some("Salvar · lib/home/save_button.dart:42".into()),
                agent: true,
            },
            MobileGesture::LongPress {
                center: (120.0, 180.0),
                progress: 0.65,
                agent: true,
            },
            MobileGesture::Swipe {
                from: (40.0, 260.0),
                to: (200.0, 100.0),
                progress: 0.7,
                agent: true,
            },
            MobileGesture::Pinch {
                first: (80.0, 160.0),
                second: (160.0, 200.0),
                agent: true,
            },
            MobileGesture::Focus {
                bounds: Rect::new(24, 90, 192, 44),
                agent: true,
            },
        ];
        for gesture in gestures {
            let buf = render(&mut Touch::new(), &gesture, true);
            assert!(buf.iter().any(|&p| p != palette::SURFACE));
        }
    }
}
