//! The C API for the Hyprland plugin. See `include/brontes_cursor.h`.
//! A panic never crosses into the compositor: the call does nothing instead.

use crate::{mark, Button, Cursor, Material, Options, Painter, Shape, Step};
use std::panic::{catch_unwind, AssertUnwindSafe};

pub struct Handle {
    cursor: Cursor,
    painter: Painter,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    /// 1 is 24 logical pixels.
    pub size: f32,
    pub trail: f32,
    pub shake: bool,
    pub marble: bool,
    pub reduced_motion: bool,
}

impl From<Config> for Options {
    fn from(c: Config) -> Self {
        let sane = |v: f32, low: f32, high: f32| {
            if v.is_finite() {
                v.clamp(low, high)
            } else {
                1.0
            }
        };
        Options {
            material: if c.marble {
                Material::Marble
            } else {
                Material::Obsidian
            },
            size: sane(c.size, 0.5, 4.0),
            trail: sane(c.trail, 0.0, 1.5),
            shake: c.shake,
            reduced_motion: c.reduced_motion,
        }
    }
}

fn with<T>(handle: *mut Handle, or: T, body: impl FnOnce(&mut Handle) -> T) -> T {
    // SAFETY: the caller passes a live handle from `brontes_cursor_new` and
    // uses it from one thread.
    let Some(handle) = (unsafe { handle.as_mut() }) else {
        return or;
    };
    catch_unwind(AssertUnwindSafe(|| body(handle))).unwrap_or(or)
}

#[no_mangle]
pub extern "C" fn brontes_cursor_new(config: Config) -> *mut Handle {
    catch_unwind(|| {
        Box::into_raw(Box::new(Handle {
            cursor: Cursor::new(config.into()),
            painter: Painter::default(),
        }))
    })
    .unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// `handle` comes from `brontes_cursor_new` and is not used afterwards.
#[no_mangle]
pub unsafe extern "C" fn brontes_cursor_free(handle: *mut Handle) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle) });
    }
}

#[no_mangle]
pub extern "C" fn brontes_cursor_configure(handle: *mut Handle, config: Config) {
    with(handle, (), |h| h.cursor.options = config.into());
}

/// The shape of a theme image, or -1 for any other image.
///
/// # Safety
/// `pixels` points to `len` readable ARGB values.
#[no_mangle]
pub unsafe extern "C" fn brontes_cursor_read_mark(
    pixels: *const u32,
    len: usize,
    width: usize,
) -> i32 {
    if pixels.is_null() {
        return -1;
    }
    let pixels = unsafe { std::slice::from_raw_parts(pixels, len) };
    catch_unwind(|| mark::read(pixels, width).map_or(-1, |s| s as i32)).unwrap_or(-1)
}

/// Writes the CSS name of a shape as a C string.
///
/// # Safety
/// `out` points to `len` writable bytes.
#[no_mangle]
pub unsafe extern "C" fn brontes_cursor_name(id: u8, out: *mut u8, len: usize) -> bool {
    let Some((name, _)) = Shape::from_id(id).map(Shape::names) else {
        return false;
    };
    if out.is_null() || name.len() >= len {
        return false;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(name.as_ptr(), out, name.len());
        *out.add(name.len()) = 0;
    }
    true
}

/// `snap` shows the shape at once. An unknown id shows the arrow.
#[no_mangle]
pub extern "C" fn brontes_cursor_shape(handle: *mut Handle, id: u8, snap: bool) {
    let shape = Shape::from_id(id).unwrap_or_default();
    with(handle, (), |h| {
        if snap {
            h.cursor.snap_shape(shape)
        } else {
            h.cursor.set_shape(shape)
        }
    });
}

/// Logical pixels and seconds on any steady clock.
#[no_mangle]
pub extern "C" fn brontes_cursor_move(handle: *mut Handle, x: f64, y: f64, t: f64) {
    with(handle, (), |h| h.cursor.move_to(x, y, t));
}

#[no_mangle]
pub extern "C" fn brontes_cursor_warp(handle: *mut Handle, x: f64, y: f64) {
    with(handle, (), |h| h.cursor.warp_to(x, y));
}

#[no_mangle]
pub extern "C" fn brontes_cursor_press(handle: *mut Handle, main: bool, t: f64) {
    with(handle, (), |h| {
        h.cursor
            .press(if main { Button::Main } else { Button::Other }, t)
    });
}

#[no_mangle]
pub extern "C" fn brontes_cursor_release(handle: *mut Handle) {
    with(handle, (), |h| h.cursor.release());
}

/// Starts from nothing and fades in.
#[no_mangle]
pub extern "C" fn brontes_cursor_appear(handle: *mut Handle) {
    with(handle, (), |h| {
        h.cursor.reset_hidden();
        h.cursor.show();
    });
}

/// 0 rest, 1 call again next frame, 2 paint and call again next frame.
#[no_mangle]
pub extern "C" fn brontes_cursor_advance(handle: *mut Handle, t: f64) -> u8 {
    with(handle, Step::Rest as u8, |h| h.cursor.advance(t) as u8)
}

/// Paints premultiplied ARGB. False when nothing was painted.
///
/// # Safety
/// `out` points to `width * height` writable values.
#[no_mangle]
pub unsafe extern "C" fn brontes_cursor_paint(
    handle: *mut Handle,
    out: *mut u32,
    width: usize,
    height: usize,
    hot_x: f32,
    hot_y: f32,
    scale: f32,
) -> bool {
    let Some(len) = width
        .checked_mul(height)
        .filter(|n| *n <= 4096 * 4096 && !out.is_null())
    else {
        return false;
    };
    let out = unsafe { std::slice::from_raw_parts_mut(out, len) };
    with(handle, false, |h| {
        h.painter
            .paint(&h.cursor, out, (width, height), (hot_x, hot_y), scale);
        true
    })
}
