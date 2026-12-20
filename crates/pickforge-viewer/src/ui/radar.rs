//! Radar from pickforge_brand 60a2bb40, with the default colors. The square
//! is compact idle. The strip samples attention at gesture i/30, phase zero.
use super::{blend, Canvas, Rect};
use std::{io::Cursor, sync::LazyLock};

pub const LAST: u64 = 30;
pub const INTERVAL: std::time::Duration = std::time::Duration::from_micros(1_820_000 / LAST);
static BADGE: LazyLock<Vec<u8>> = LazyLock::new(|| decode(include_bytes!("radar.png"), 96, 96));
static ATTENTION: LazyLock<Vec<u8>> = LazyLock::new(|| {
    decode(
        include_bytes!("attention.png"),
        240,
        200 * (LAST as u32 + 1),
    )
});

fn decode(bytes: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut reader = png::Decoder::new(Cursor::new(bytes))
        .read_info()
        .expect("embedded Radar PNG");
    let mut pixels = vec![0; (width * height * 4) as usize];
    let info = reader.next_frame(&mut pixels).expect("Radar pixels");
    assert_eq!(
        (info.width, info.height, info.color_type, info.bit_depth),
        (width, height, png::ColorType::Rgba, png::BitDepth::Eight)
    );
    // Filter premultiplied colors to avoid dark fringes on transparent edges.
    for pixel in pixels.as_chunks_mut::<4>().0 {
        let alpha = pixel[3] as u16;
        for c in &mut pixel[..3] {
            *c = ((*c as u16 * alpha + 127) / 255) as u8;
        }
    }
    pixels
}

pub(super) fn badge(canvas: &mut Canvas, rect: Rect) {
    draw(canvas, rect, &BADGE, 96, 96);
}

pub(super) fn attention(canvas: &mut Canvas, rect: Rect, step: u64) {
    let offset = step.min(LAST) as usize * 240 * 200 * 4;
    draw(canvas, rect, &ATTENTION[offset..], 240, 200);
}

/// Map a destination pixel center to its two source neighbors and weight.
fn axis(pixel: i32, size: u32, source: usize) -> (usize, usize, f32) {
    let at =
        ((pixel as f32 + 0.5) * source as f32 / size as f32 - 0.5).clamp(0.0, (source - 1) as f32);
    let lo = at as usize;
    (lo, (lo + 1).min(source - 1), at.fract())
}

fn bilinear(
    (x0, x1, dx): (usize, usize, f32),
    (y0, y1, dy): (usize, usize, f32),
    read: impl Fn(usize, usize) -> f32,
) -> f32 {
    let row = |y| read(x0, y) * (1.0 - dx) + read(x1, y) * dx;
    row(y0) * (1.0 - dy) + row(y1) * dy
}

fn draw(canvas: &mut Canvas, rect: Rect, pixels: &[u8], w: usize, h: usize) {
    let clip = canvas.clipped(rect);
    for y in clip.y..clip.bottom() {
        let sy = axis(y - rect.y, rect.h, h);
        for x in clip.x..clip.right() {
            let sx = axis(x - rect.x, rect.w, w);
            let channel = |k: usize| bilinear(sx, sy, |i, j| pixels[(j * w + i) * 4 + k] as f32);
            let alpha = channel(3);
            if alpha < 0.5 {
                continue;
            }
            let color = |k| (channel(k) * 255.0 / alpha).round() as u32;
            let rgb = color(0) << 16 | color(1) << 8 | color(2);
            let dst = &mut canvas.buf[(y as u32 * canvas.width + x as u32) as usize];
            *dst = blend(*dst, rgb, alpha.round() as u32);
        }
    }
}
