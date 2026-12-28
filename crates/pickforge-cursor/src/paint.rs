//! Paints a [`Cursor`] as premultiplied ARGB. Every edge comes from a
//! distance, so blur, morphs and any scale cost the same.

use crate::motion::{Button, Cursor, Material, RING, SHUTTER};
use crate::shape::{self, Body, Seal, RIM, SEAL};
use pickforge_ui_tokens::Colors;
use std::f32::consts::{FRAC_PI_2, TAU};
use std::sync::OnceLock;

type Rgb = [f32; 3];

const fn rgb(hex: u32) -> Rgb {
    [
        ((hex >> 16) & 0xff) as f32 / 255.0,
        ((hex >> 8) & 0xff) as f32 / 255.0,
        (hex & 0xff) as f32 / 255.0,
    ]
}
const OBSIDIAN: Rgb = rgb(Colors::BRAND_BLACK.as_u32());
const GROUND: Rgb = rgb(Colors::GROUND.as_u32());
const MARBLE: Rgb = rgb(Colors::MARBLE.as_u32());
const SAND: Rgb = rgb(Colors::MUTED.as_u32());
const INK: Rgb = rgb(Colors::INK.as_u32());
const EMBER: Rgb = rgb(Colors::EMBER.as_u32());

const SHADOW: f32 = 0.36;
const SHADOW_REACH: f32 = 9.0;
const SHADOW_DROP: f32 = 4.0;

/// The distance fields, sampled four times per unit.
const FROM: f32 = -24.0;
const CELLS: usize = 256;
const PER_UNIT: f32 = 4.0;

fn field(body: Body) -> &'static [f32] {
    static FIELDS: [OnceLock<Vec<f32>>; Body::COUNT] = [const { OnceLock::new() }; Body::COUNT];
    FIELDS[body as usize].get_or_init(|| {
        let at = |i: usize| FROM + i as f32 / PER_UNIT;
        (0..CELLS * CELLS)
            .map(|i| shape::body(body, at(i % CELLS), at(i / CELLS)))
            .collect()
    })
}

const BODIES: [Body; Body::COUNT] = [
    Body::Kite,
    Body::Text,
    Body::VerticalText,
    Body::Crosshair,
    Body::Cell,
    Body::ResizeEw,
    Body::ResizeNs,
    Body::ResizeNwse,
    Body::ResizeNesw,
    Body::ColResize,
    Body::RowResize,
    Body::Move,
];
const SEALS: [Seal; Seal::COUNT] = [
    Seal::Ring,
    Seal::Dot,
    Seal::Busy,
    Seal::Dots,
    Seal::DotsClosed,
    Seal::Blocked,
    Seal::Plus,
    Seal::Alias,
    Seal::Help,
    Seal::Menu,
    Seal::ZoomIn,
    Seal::ZoomOut,
];

#[inline]
fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

#[inline]
fn smooth(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// How much of a pixel lies inside an edge `d` pixels away, blurred by `soft`.
#[inline]
fn cover(d: f32, soft: f32) -> f32 {
    let t = (0.5 - d / (1.0 + soft)).clamp(0.0, 1.0);
    if soft < 0.05 {
        t
    } else {
        t * t * (3.0 - 2.0 * t)
    }
}

/// The blended silhouettes on screen now.
struct Bodies<'a> {
    parts: [(&'a [f32], f32); Body::COUNT],
    count: usize,
}

impl Bodies<'_> {
    fn of(cursor: &Cursor) -> Bodies<'static> {
        let total: f32 = cursor.bodies.iter().map(|s| s.value.max(0.0)).sum();
        let mut parts: [(&[f32], f32); Body::COUNT] = [(&[], 0.0); Body::COUNT];
        let mut count = 0;
        for (body, spring) in BODIES.iter().zip(&cursor.bodies) {
            if spring.value > 0.0 {
                parts[count] = (field(*body), spring.value / total);
                count += 1;
            }
        }
        Bodies { parts, count }
    }

    #[inline]
    fn at(&self, x: f32, y: f32) -> f32 {
        let last = CELLS as f32 - 1.001;
        let (gx, gy) = ((x - FROM) * PER_UNIT, (y - FROM) * PER_UNIT);
        let (cx, cy) = (gx.clamp(0.0, last), gy.clamp(0.0, last));
        let (ix, iy) = (cx as usize, cy as usize);
        let (fx, fy) = (cx - ix as f32, cy - iy as f32);
        let i = iy * CELLS + ix;
        let mut d = 0.0;
        for (field, weight) in &self.parts[..self.count] {
            let top = field[i] + (field[i + 1] - field[i]) * fx;
            let bottom = field[i + CELLS] + (field[i + CELLS + 1] - field[i + CELLS]) * fx;
            d += weight * (top + (bottom - top) * fy);
        }
        // Past the field only the distance to it matters.
        d + ((gx - cx).abs() + (gy - cy).abs()) / PER_UNIT
    }
}

struct Colors2 {
    rim: Rgb,
    rim_lit: Rgb,
    rim_dim: Rgb,
    core: Rgb,
    core_lit: Rgb,
    core_dim: Rgb,
}

fn colors(material: Material) -> Colors2 {
    match material {
        Material::Obsidian => Colors2 {
            rim: MARBLE,
            rim_lit: INK,
            rim_dim: mix(MARBLE, SAND, 0.7),
            core: OBSIDIAN,
            core_lit: mix(GROUND, SAND, 0.10),
            core_dim: OBSIDIAN,
        },
        Material::Marble => Colors2 {
            rim: OBSIDIAN,
            rim_lit: GROUND,
            rim_dim: OBSIDIAN,
            core: MARBLE,
            core_lit: INK,
            core_dim: mix(MARBLE, SAND, 0.8),
        },
    }
}

/// Scratch memory that callers keep between frames.
#[derive(Default)]
pub struct Painter {
    buf: Vec<[f32; 4]>,
    /// The strongest light and dark of the trail at each pixel.
    beam: Vec<[f32; 2]>,
}

struct Canvas<'a, const N: usize = 4> {
    buf: &'a mut [[f32; N]],
    w: usize,
    h: usize,
}

impl<const N: usize> Canvas<'_, N> {
    /// Calls `shade` for each pixel within `x0..x1` by `y0..y1`.
    #[inline]
    fn each(
        &mut self,
        (x0, y0, x1, y1): (f32, f32, f32, f32),
        mut shade: impl FnMut(f32, f32, &mut [f32; N]),
    ) {
        let cut = |v: f32, max: usize| v.clamp(0.0, max as f32) as usize;
        let (xa, xb) = (cut(x0.floor(), self.w), cut(x1.ceil(), self.w));
        for y in cut(y0.floor(), self.h)..cut(y1.ceil(), self.h) {
            let row = &mut self.buf[y * self.w..][..self.w];
            for (x, pixel) in row.iter_mut().enumerate().take(xb).skip(xa) {
                shade(x as f32 + 0.5, y as f32 + 0.5, pixel);
            }
        }
    }
}

#[inline]
fn over(pixel: &mut [f32; 4], color: Rgb, alpha: f32) {
    let keep = 1.0 - alpha;
    for (c, value) in pixel.iter_mut().zip([color[0], color[1], color[2], 1.0]) {
        *c = value * alpha + *c * keep;
    }
}

impl Painter {
    /// Paints `cursor` with its hotspot at `hot` in a `w` by `h` image.
    /// `scale` is the number of pixels per logical pixel. Effects fade out
    /// before the image ends.
    pub fn paint(
        &mut self,
        cursor: &Cursor,
        out: &mut [u32],
        (w, h): (usize, usize),
        hot: (f32, f32),
        scale: f32,
    ) {
        assert!(out.len() >= w * h, "the image is too small");
        self.buf.clear();
        self.buf.resize(w * h, [0.0; 4]);
        let mut canvas = Canvas {
            buf: &mut self.buf,
            w,
            h,
        };
        let edge = 14.0 * scale;
        let vignette = |x: f32, y: f32| smooth(x.min(y).min(w as f32 - x).min(h as f32 - y) / edge);
        rings(cursor, &mut canvas, hot, scale, vignette);
        if cursor.shown.value > 0.0 {
            let bodies = Bodies::of(cursor);
            let pose = Pose::of(cursor, scale);
            trail(
                cursor,
                &pose,
                &mut canvas,
                &mut self.beam,
                hot,
                scale,
                vignette,
            );
            head(cursor, &bodies, &pose, &mut canvas, hot, scale);
        }
        for (pixel, out) in self.buf.iter().zip(out.iter_mut()) {
            *out = if pixel[3] <= 0.0 {
                0
            } else {
                let byte = |v: f32| (v * 255.0 + 0.5) as u32;
                byte(pixel[3]) << 24 | byte(pixel[0]) << 16 | byte(pixel[1]) << 8 | byte(pixel[2])
            };
        }
    }
}

/// From screen offsets to shape units.
struct Pose {
    sin: f32,
    cos: f32,
    /// Units per pixel.
    inverse: f32,
}

impl Pose {
    fn of(cursor: &Cursor, scale: f32) -> Pose {
        let kite = cursor.bodies[Body::Kite as usize].value.clamp(0.0, 1.0);
        let shown = cursor.shown.value;
        let zoom = cursor.options.size
            * cursor.zoom.value
            * (1.0 - 0.13 * cursor.press.value)
            * (0.72 + 0.28 * shown);
        let (sin, cos) = (cursor.lean.value * kite).sin_cos();
        Pose {
            sin,
            cos,
            inverse: 1.0 / (scale * zoom).max(0.01),
        }
    }

    #[inline]
    fn unit(&self, dx: f32, dy: f32) -> (f32, f32) {
        (
            (dx * self.cos + dy * self.sin) * self.inverse,
            (dy * self.cos - dx * self.sin) * self.inverse,
        )
    }
}

/// One soft beam along the path. A wide dark layer and a thin marble one show
/// it on light and dark screens.
fn trail(
    cursor: &Cursor,
    pose: &Pose,
    canvas: &mut Canvas,
    beam: &mut Vec<[f32; 2]>,
    hot: (f32, f32),
    scale: f32,
    vignette: impl Fn(f32, f32) -> f32,
) {
    let strength = cursor.trail_strength();
    if strength <= 0.0 {
        return;
    }
    const PARTS: usize = 10;
    let unit = 1.0 / pose.inverse;
    // The beam leaves the middle of the kite, or the hotspot of a centered shape.
    let kite = cursor.bodies[Body::Kite as usize].value.clamp(0.0, 1.0);
    let (mx, my) = (7.0 * kite * unit, 8.0 * kite * unit);
    let mut points = [(0.0f32, 0.0f32); PARTS + 1];
    let mut area = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
    for (i, point) in points.iter_mut().enumerate() {
        let past = cursor.past(cursor.now - SHUTTER * i as f64 / PARTS as f64);
        *point = (
            hot.0 + mx + (past.0 - cursor.pos.0) as f32 * scale,
            hot.1 + my + (past.1 - cursor.pos.1) as f32 * scale,
        );
        area = (
            area.0.min(point.0),
            area.1.min(point.1),
            area.2.max(point.0),
            area.3.max(point.1),
        );
    }
    let wide = 8.5 * unit;
    let around = |a: (f32, f32), b: (f32, f32)| {
        (
            a.0.min(b.0) - wide,
            a.1.min(b.1) - wide,
            a.0.max(b.0) + wide,
            a.1.max(b.1) + wide,
        )
    };
    let (w, h) = (canvas.w, canvas.h);
    beam.clear();
    beam.resize(w * h, [0.0; 2]);
    let mut mask = Canvas { buf: beam, w, h };
    for (i, pair) in points.windows(2).enumerate() {
        let (a, b) = (pair[0], pair[1]);
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let len = dx * dx + dy * dy;
        let per = if len < 1e-6 { 0.0 } else { 1.0 / len };
        mask.each(around(a, b), |x, y, [light, dark]| {
            let t = (((x - a.0) * dx + (y - a.1) * dy) * per).clamp(0.0, 1.0);
            let (ex, ey) = (x - a.0 - t * dx, y - a.1 - t * dy);
            let left = 1.0 - (i as f32 + t) / PARTS as f32;
            let near = (ex * ex + ey * ey) / (wide * wide * (0.25 + 0.75 * left));
            if near < 1.0 {
                let fall = (1.0 - near) * (1.0 - near);
                *dark = dark.max(fall * left * left);
                *light = light.max(fall * fall * fall * left * left);
            }
        });
    }
    canvas.each(around((area.0, area.1), (area.2, area.3)), |x, y, pixel| {
        let [light, dark] = beam[y as usize * w + x as usize];
        if dark > 0.004 {
            let fade = strength * vignette(x, y);
            over(pixel, OBSIDIAN, 0.26 * dark * fade);
            over(pixel, MARBLE, 0.50 * light * fade);
        }
    });
}

fn head(
    cursor: &Cursor,
    bodies: &Bodies,
    pose: &Pose,
    canvas: &mut Canvas,
    hot: (f32, f32),
    scale: f32,
) {
    let shown = cursor.shown.value.clamp(0.0, 1.0);
    let unit = 1.0 / pose.inverse;
    let look = colors(cursor.options.material);
    let heat = cursor.heat.value.clamp(0.0, 1.0);
    let heart = mix(EMBER, INK, 0.45);

    // A morph is softest halfway.
    let lead = cursor
        .bodies
        .iter()
        .map(|s| s.value)
        .fold(0.0, f32::max)
        .min(1.0);
    let soft = (5.0 * (1.0 - shown) + 15.0 * lead * (1.0 - lead)) * scale;

    let seal = Seals::of(cursor);
    let drop = SHADOW_DROP
        * scale
        * (1.0 - 0.45 * cursor.press.value.clamp(0.0, 1.2))
        * cursor.zoom.value.sqrt();
    let reach = SHADOW_REACH;
    let (near, far) = ((13.0 + reach) * unit, (30.0 + reach) * unit);

    let limit = reach.max((1.0 + soft.max(3.0 * scale)) * pose.inverse) + drop * pose.inverse;

    let distance = |x: f32, y: f32| {
        let (u, v) = pose.unit(x - hot.0, y - hot.1);
        (u, v, bodies.at(u, v))
    };
    canvas.each(
        (hot.0 - near, hot.1 - near, hot.0 + far, hot.1 + far),
        |x, y, pixel| {
            let (u, v, d) = distance(x, y);
            let sealed = seal.as_ref().map(|s| s.at(u, v));
            // Nothing reaches this far: not the shadow, the heat or a blurred edge.
            if d.min(sealed.unwrap_or(f32::MAX)) > limit {
                return;
            }
            let (su, sv, below) = distance(x, y - drop);
            let mut shadow = (1.0 - below.max(0.0) / reach).max(0.0).powi(2);
            if let Some(s) = &seal {
                let own = (1.0 - s.at(su, sv).max(0.0) / reach).max(0.0).powi(2);
                shadow = shadow.max(own * s.alpha);
            }
            if shadow > 0.0 {
                over(pixel, OBSIDIAN, SHADOW * shadow * shown);
            }

            // Light from the tip, strongest right after the press.
            let glow = if heat > 0.0 {
                heat * (-(u * u + v * v) / 95.0).exp()
            } else {
                0.0
            };
            if glow > 0.01 {
                over(
                    pixel,
                    EMBER,
                    0.55 * glow * (1.0 - d.max(0.0) / 8.0).max(0.0).powi(2) * shown,
                );
            }

            let edge = cover(d * unit, soft);
            if edge > 0.0 {
                // The light comes from the upper left, as on the busts.
                let (gx, gy) = (bodies.at(u + 0.4, v) - d, bodies.at(u, v + 0.4) - d);
                let lit = (-(0.5 * gx + 0.866 * gy) / 0.4).clamp(-1.0, 1.0);
                let tone = |base: Rgb, light: Rgb, dark: Rgb, amount: f32| {
                    if lit > 0.0 {
                        mix(base, light, lit * amount)
                    } else {
                        mix(base, dark, -lit * amount)
                    }
                };
                let rim = mix(
                    tone(look.rim, look.rim_lit, look.rim_dim, 1.0),
                    EMBER,
                    0.5 * glow,
                );
                over(pixel, rim, edge * shown);
                let inner = d + RIM;
                let core = cover(inner * unit, soft);
                if core > 0.0 {
                    let bevel = (1.0 + inner / 3.2).clamp(0.0, 1.0);
                    let base = tone(look.core, look.core_lit, look.core_dim, bevel);
                    over(
                        pixel,
                        mix(base, mix(EMBER, heart, glow * glow), glow.powf(0.8)),
                        core * shown,
                    );
                }
            }
            if let (Some(s), Some(d)) = (&seal, sealed) {
                let soft = soft.max(3.0 * (1.0 - s.alpha) * scale);
                let edge = cover(d * unit, soft) * s.alpha * shown;
                if edge > 0.0 {
                    over(pixel, look.rim, edge);
                    over(
                        pixel,
                        look.core,
                        cover((d + RIM) * unit, soft) * s.alpha * shown,
                    );
                }
            }
        },
    );
}

/// The blended seal on screen now.
struct Seals {
    parts: [(Seal, f32); Seal::COUNT],
    count: usize,
    alpha: f32,
    grow: f32,
    turn: (f32, f32),
}

impl Seals {
    fn of(cursor: &Cursor) -> Option<Seals> {
        let total: f32 = cursor.seals.iter().map(|s| s.value.max(0.0)).sum();
        if total <= 0.004 {
            return None;
        }
        let mut parts = [(Seal::Ring, 0.0); Seal::COUNT];
        let mut count = 0;
        for (seal, spring) in SEALS.iter().zip(&cursor.seals) {
            if spring.value > 0.0 {
                parts[count] = (*seal, spring.value / total);
                count += 1;
            }
        }
        let alpha = total.min(1.0);
        Some(Seals {
            parts,
            count,
            alpha,
            grow: 0.55 + 0.45 * alpha,
            turn: turn(cursor),
        })
    }

    #[inline]
    fn at(&self, u: f32, v: f32) -> f32 {
        let (x, y) = ((u - SEAL.0) / self.grow, (v - SEAL.1) / self.grow);
        let far = x.hypot(y);
        if far > 20.0 {
            return far;
        }
        let d: f32 = self.parts[..self.count]
            .iter()
            .map(|(seal, weight)| weight * shape::seal(*seal, x, y, self.turn))
            .sum();
        d * self.grow
    }
}

/// The busy arc turns once in 1.1 s while its length breathes.
fn turn(cursor: &Cursor) -> (f32, f32) {
    if cursor.options.reduced_motion {
        return (-FRAC_PI_2, TAU * 0.75);
    }
    let turns = (cursor.now / 1.1).fract() as f32;
    let breath = ((cursor.now / 1.1).fract() as f32 * TAU).sin();
    let sweep = TAU * (0.56 + 0.20 * breath);
    (turns * TAU - FRAC_PI_2 - sweep / 2.0, sweep)
}

fn rings(
    cursor: &Cursor,
    canvas: &mut Canvas,
    hot: (f32, f32),
    scale: f32,
    vignette: impl Fn(f32, f32) -> f32,
) {
    for ring in &cursor.rings {
        let t = ((cursor.now - ring.start) / RING).clamp(0.0, 1.0) as f32;
        let center = (
            hot.0 + (ring.x - cursor.pos.0) as f32 * scale,
            hot.1 + (ring.y - cursor.pos.1) as f32 * scale,
        );
        let still = cursor.options.reduced_motion;
        let grown = if still { 0.45 } else { 1.0 - (1.0 - t).powi(3) };
        let radius = (3.0 + 20.0 * grown) * scale;
        let blur = (0.6 + if still { 2.0 } else { 7.0 * t * t }) * scale;
        let glow = 7.0 * scale;
        let half = scale;
        let fade = (1.0 - t).powf(1.4);
        let color = match ring.button {
            Button::Main => EMBER,
            Button::Other => MARBLE,
        };
        let reach = radius + half + blur + glow + 1.0;
        canvas.each(
            (
                center.0 - reach,
                center.1 - reach,
                center.0 + reach,
                center.1 + reach,
            ),
            |x, y, pixel| {
                let far = (x - center.0).hypot(y - center.1);
                let edge = (far - radius).abs() - half;
                let tint = 0.14 * (1.0 - far / radius).max(0.0);
                // The glow spreads outward only, so the clicked point stays visible.
                let halo = if far < radius - half {
                    0.0
                } else {
                    0.42 * (1.0 - edge.max(0.0) / (glow + blur)).max(0.0).powi(2)
                };
                let line = cover(edge, blur);
                let alpha = 1.0 - (1.0 - tint) * (1.0 - halo) * (1.0 - line);
                if alpha > 0.003 {
                    over(pixel, color, alpha * fade * vignette(x, y));
                }
            },
        );
    }
}
