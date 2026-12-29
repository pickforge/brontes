//! The living Brontes cursor. One geometry, one motion and one rasterizer for
//! the viewer, the lab theme, the desktop theme and the Hyprland plugin.

pub mod ffi;
pub mod mark;
mod motion;
mod paint;
pub mod shape;
mod spring;
pub mod theme;

pub use motion::{Button, Cursor, Material, Options, Step, RING, SHUTTER};
pub use paint::Painter;
pub use shape::Shape;
