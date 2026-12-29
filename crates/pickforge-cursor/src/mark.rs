//! Clients draw the theme image themselves and do not say which shape it is.
//! A few nearly clear pixels in the image carry the answer.

use crate::shape::Shape;

const MARK: u32 = 0x0300_0000;
/// The first eight shapes use one pixel, as they did before there were more.
const LONG: u32 = 9;

/// Writes the mark into the second row of a theme image.
pub fn write(pixels: &mut [u32], width: usize, shape: Shape) {
    let id = shape as u32;
    let row = &mut pixels[width..];
    row[1] = MARK;
    if id < 8 {
        row[2] = (id + 1) << 24;
    } else {
        row[2] = LONG << 24;
        row[3] = (id % 8 + 1) << 24;
        row[4] = (id / 8 + 1) << 24;
    }
}

/// The shape of a theme image, or `None` for any other image.
pub fn read(pixels: &[u32], width: usize) -> Option<Shape> {
    let at = |x: usize| {
        pixels
            .get(width + x)
            .copied()
            .filter(|p| p & 0x00ff_ffff == 0)
            .map(|p| p >> 24)
    };
    if width < 8 || at(1) != Some(MARK >> 24) {
        return None;
    }
    let id = match at(2)? {
        n @ 1..=8 => n - 1,
        LONG => {
            let (low, high) = (at(3)?, at(4)?);
            if !(1..=8).contains(&low) || high < 2 {
                return None;
            }
            low - 1 + (high - 1) * 8
        }
        _ => return None,
    };
    Shape::from_id(u8::try_from(id).ok()?)
}
