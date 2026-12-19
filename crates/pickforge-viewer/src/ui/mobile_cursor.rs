//! Viewer-only Brontes mobile touch cursor (#657).
//!
//! Phones have no desktop pointer; this renders touch intent and gesture
//! feedback strictly inside the native PiP viewer (never on the device
//! display, so captured frames and visual checks stay unpolluted).

use super::{palette, Canvas, Metrics, Rect, Text};
use std::f32::consts::{FRAC_PI_2, TAU};

/// Nominal touch fingertip seal diameter in logical pixels (~44 dp reference
/// scaled cleanly to PiP viewport space).
pub const SEAL_DIAMETER: f64 = 24.0;
/// Tap press compression factor during the first 60 ms.
const TAP_COMPRESS_SCALE: f32 = 0.92;
/// Maximum chip characters shown beside a target highlight.
const MAX_CHIP_CHARS: usize = 44;

/// A viewer-only mobile gesture overlay rendered over an Android frame.
#[derive(Debug, Clone, PartialEq)]
pub enum MobileGesture {
    /// Pre-tap intent: fingertip seal + semantic bounds outline + source chip.
    Intent {
        center: (f32, f32),
        bounds: Option<Rect>,
        chip: Option<String>,
        agent: bool,
    },
    /// Completed or active tap with compression (0..0.15) and expanding ripple.
    Tap {
        center: (f32, f32),
        /// Normalized lifecycle progress `0.0..=1.0`.
        progress: f32,
        agent: bool,
    },
    /// Long press with clockwise radial progress ring (`0.0..=1.0`).
    LongPress {
        center: (f32, f32),
        progress: f32,
        agent: bool,
    },
    /// Swipe or fling along the actual path (`from -> to`), showing a tapered trail.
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
    let base_radius = m.px(SEAL_DIAMETER / 2.0);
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
    draw_fingertip_seal(canvas, spec.center, base_radius, m, spec.agent, 235);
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

fn draw_tap(
    canvas: &mut Canvas,
    m: Metrics,
    center: (f32, f32),
    progress: f32,
    agent: bool,
    reduced_motion: bool,
) {
    if progress >= 1.0 {
        return;
    }
    let p = progress.clamp(0.0, 1.0);
    let (core, _) = accent_pair(agent);
    let base_radius = m.px(SEAL_DIAMETER / 2.0);
    let alpha = ((1.0 - p) * 255.0).round() as u8;
    if reduced_motion {
        draw_fingertip_seal(canvas, center, base_radius, m, agent, alpha.max(90));
        return;
    }
    let scale = if p < 0.15 { TAP_COMPRESS_SCALE } else { 1.0 };
    draw_fingertip_seal(canvas, center, base_radius * scale, m, agent, alpha);
    let eased = 1.0 - (1.0 - p).powi(3);
    let ripple_radius = base_radius * (1.0 + eased);
    canvas.ring(center, ripple_radius, m.px(2.0), core, alpha);
}

struct SwipeSpec {
    from: (f32, f32),
    to: (f32, f32),
    progress: f32,
    agent: bool,
}

fn draw_swipe(canvas: &mut Canvas, m: Metrics, spec: SwipeSpec, reduced_motion: bool) {
    let p = spec.progress.clamp(0.0, 1.0);
    let (core, _) = accent_pair(spec.agent);
    let base_radius = m.px(SEAL_DIAMETER / 2.0);
    let cur = if reduced_motion {
        spec.to
    } else {
        (
            spec.from.0 + (spec.to.0 - spec.from.0) * p,
            spec.from.1 + (spec.to.1 - spec.from.1) * p,
        )
    };
    draw_segment(canvas, spec.from, cur, m.px(4.0), core, 150);
    draw_fingertip_seal(canvas, cur, base_radius * 0.9, m, spec.agent, 235);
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
        MobileGesture::Tap {
            center,
            progress,
            agent,
        } => draw_tap(canvas, m, *center, *progress, *agent, look.reduced_motion),
        MobileGesture::LongPress {
            center,
            progress,
            agent,
        } => {
            let (core, _) = accent_pair(*agent);
            draw_fingertip_seal(
                canvas,
                *center,
                base_radius * TAP_COMPRESS_SCALE,
                m,
                *agent,
                240,
            );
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
        MobileGesture::Swipe {
            from,
            to,
            progress,
            agent,
        } => draw_swipe(
            canvas,
            m,
            SwipeSpec {
                from: *from,
                to: *to,
                progress: *progress,
                agent: *agent,
            },
            look.reduced_motion,
        ),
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

    fn blank_canvas(w: u32, h: u32) -> Vec<u32> {
        vec![palette::SURFACE; (w * h) as usize]
    }

    #[test]
    fn renders_distinct_agent_ember_and_human_marble_taps() {
        let image = Rect::new(0, 0, 200, 320);
        let m = Metrics { scale: 1.0 };
        let mut text = Text::new();

        let mut agent_buf = blank_canvas(200, 320);
        {
            let mut canvas = Canvas::new(&mut agent_buf, 200, 320, image);
            draw(
                &mut canvas,
                &mut text,
                m,
                image,
                &MobileGesture::Tap {
                    center: (100.0, 160.0),
                    progress: 0.35,
                    agent: true,
                },
                MobileLook::default(),
            );
        }

        let mut human_buf = blank_canvas(200, 320);
        {
            let mut canvas = Canvas::new(&mut human_buf, 200, 320, image);
            draw(
                &mut canvas,
                &mut text,
                m,
                image,
                &MobileGesture::Tap {
                    center: (100.0, 160.0),
                    progress: 0.35,
                    agent: false,
                },
                MobileLook::default(),
            );
        }

        assert!(agent_buf.iter().any(|&p| p != palette::SURFACE));
        assert!(human_buf.iter().any(|&p| p != palette::SURFACE));
        assert_ne!(agent_buf, human_buf);
    }

    #[test]
    fn renders_intent_chip_long_press_swipe_pinch_and_reduced_motion() {
        let image = Rect::new(0, 0, 240, 360);
        let m = Metrics { scale: 1.0 };
        let mut text = Text::new();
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
            let mut buf = blank_canvas(240, 360);
            let mut canvas = Canvas::new(&mut buf, 240, 360, image);
            draw(
                &mut canvas,
                &mut text,
                m,
                image,
                &gesture,
                MobileLook {
                    reduced_motion: true,
                },
            );
            assert!(buf.iter().any(|&p| p != palette::SURFACE));
        }
    }
}
