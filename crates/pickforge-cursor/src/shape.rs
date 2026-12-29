//! The silhouettes, in units of one logical pixel at the nominal size of 24.
//! Every point is relative to the hotspot, so shapes blend around it.

use std::f32::consts::{FRAC_PI_2, FRAC_PI_4, PI, TAU};

/// The marble (or obsidian) rim around every core.
pub const RIM: f32 = 2.2;
/// Where a seal sits, at the kite's tail.
pub const SEAL: (f32, f32) = (19.5, 20.5);

macro_rules! shapes {
    ($($name:ident $css:literal [$($alias:literal),*]),* $(,)?) => {
        /// The numbers mark the theme images. Never reorder them.
        #[repr(u8)]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
        pub enum Shape { #[default] $($name),* }

        impl Shape {
            pub const ALL: &[Shape] = &[$(Shape::$name),*];

            /// The CSS name, then other names that X and Wayland clients ask for.
            pub fn names(self) -> (&'static str, &'static [&'static str]) {
                match self { $(Shape::$name => ($css, &[$($alias),*])),* }
            }
        }
    };
}

shapes! {
    Arrow "default" ["left_ptr", "arrow", "top_left_arrow", "right_ptr", "pirate", "X_cursor", "center_ptr"],
    Text "text" ["xterm", "ibeam"],
    Link "pointer" ["hand", "hand1", "hand2", "pointing_hand"],
    Busy "wait" ["watch", "progress", "left_ptr_watch", "half-busy"],
    Grab "grab" ["openhand"],
    Grabbing "grabbing" ["closedhand", "dnd-move", "dnd-none"],
    Blocked "not-allowed" ["no-drop", "crossed_circle", "forbidden", "dnd-no-drop"],
    Crosshair "crosshair" ["cross", "tcross", "cross_reverse", "diamond_cross", "color-picker"],
    ResizeEw "ew-resize" ["e-resize", "w-resize", "sb_h_double_arrow", "h_double_arrow", "left_side", "right_side", "size_hor"],
    ResizeNs "ns-resize" ["n-resize", "s-resize", "sb_v_double_arrow", "v_double_arrow", "top_side", "bottom_side", "size_ver", "double_arrow"],
    ResizeNwse "nwse-resize" ["nw-resize", "se-resize", "top_left_corner", "bottom_right_corner", "size_fdiag", "bd_double_arrow"],
    ResizeNesw "nesw-resize" ["ne-resize", "sw-resize", "top_right_corner", "bottom_left_corner", "size_bdiag", "fd_double_arrow"],
    ColResize "col-resize" ["split_h"],
    RowResize "row-resize" ["split_v"],
    Move "move" ["fleur", "all-scroll", "size_all", "all-resize"],
    VerticalText "vertical-text" [],
    Cell "cell" ["plus"],
    Copy "copy" ["dnd-copy"],
    Alias "alias" ["dnd-link", "link"],
    Help "help" ["question_arrow", "whats_this", "left_ptr_help", "dnd-ask"],
    ContextMenu "context-menu" [],
    ZoomIn "zoom-in" ["zoom_in"],
    ZoomOut "zoom-out" ["zoom_out"],
}

impl Shape {
    pub fn from_id(id: u8) -> Option<Shape> {
        Self::ALL.get(id as usize).copied()
    }

    pub fn from_name(name: &str) -> Option<Shape> {
        Self::ALL.iter().copied().find(|s| {
            let (css, others) = s.names();
            css == name || others.contains(&name)
        })
    }

    pub fn body(self) -> Body {
        match self {
            Shape::Text => Body::Text,
            Shape::VerticalText => Body::VerticalText,
            Shape::Crosshair => Body::Crosshair,
            Shape::Cell => Body::Cell,
            Shape::ResizeEw => Body::ResizeEw,
            Shape::ResizeNs => Body::ResizeNs,
            Shape::ResizeNwse => Body::ResizeNwse,
            Shape::ResizeNesw => Body::ResizeNesw,
            Shape::ColResize => Body::ColResize,
            Shape::RowResize => Body::RowResize,
            Shape::Move => Body::Move,
            _ => Body::Kite,
        }
    }

    pub fn seal(self) -> Option<Seal> {
        Some(match self {
            Shape::Link => Seal::Ring,
            Shape::Busy => Seal::Busy,
            Shape::Grab => Seal::Dots,
            Shape::Grabbing => Seal::DotsClosed,
            Shape::Blocked => Seal::Blocked,
            Shape::Copy => Seal::Plus,
            Shape::Alias => Seal::Alias,
            Shape::Help => Seal::Help,
            Shape::ContextMenu => Seal::Menu,
            Shape::ZoomIn => Seal::ZoomIn,
            Shape::ZoomOut => Seal::ZoomOut,
            _ => return None,
        })
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Body {
    Kite,
    Text,
    VerticalText,
    Crosshair,
    Cell,
    ResizeEw,
    ResizeNs,
    ResizeNwse,
    ResizeNesw,
    ColResize,
    RowResize,
    Move,
}

impl Body {
    pub const COUNT: usize = 12;
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seal {
    Ring,
    /// A link while the button is down.
    Dot,
    Busy,
    Dots,
    DotsClosed,
    Blocked,
    Plus,
    Alias,
    Help,
    Menu,
    ZoomIn,
    ZoomOut,
}

impl Seal {
    pub const COUNT: usize = 12;
}

#[derive(Debug, Clone, Copy)]
enum Prim {
    Line(f32, f32, f32, f32),
    /// Center, radius, start angle and clockwise sweep.
    Arc(f32, f32, f32, f32, f32),
}
use Prim::{Arc, Line};

const fn dot(x: f32, y: f32) -> Prim {
    Line(x, y, x, y)
}

fn prim_distance(prim: Prim, x: f32, y: f32) -> f32 {
    match prim {
        Line(x1, y1, x2, y2) => {
            let (dx, dy) = (x2 - x1, y2 - y1);
            let len = dx * dx + dy * dy;
            let t = if len == 0.0 {
                0.0
            } else {
                (((x - x1) * dx + (y - y1) * dy) / len).clamp(0.0, 1.0)
            };
            (x - x1 - t * dx).hypot(y - y1 - t * dy)
        }
        Arc(cx, cy, r, start, sweep) => {
            let offset = ((y - cy).atan2(x - cx) - start).rem_euclid(TAU);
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

fn stroke(width: f32, prims: &[Prim], x: f32, y: f32) -> f32 {
    prims
        .iter()
        .map(|p| prim_distance(*p, x, y))
        .fold(f32::INFINITY, f32::min)
        - width / 2.0
        - RIM
}

/// The kite's corners before a round 3 unit nib widens them.
pub const KITE: [(f32, f32); 4] = [(2.0, 2.0), (17.0, 10.0), (9.0, 12.0), (5.0, 18.0)];
pub const NIB: f32 = 3.0;

fn kite(x: f32, y: f32) -> f32 {
    let mut d = f32::INFINITY;
    let mut inside = false;
    let mut a = KITE[3];
    for b in KITE {
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let (u, v) = (x - a.0, y - a.1);
        let t = ((u * dx + v * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        d = d.min((u - t * dx).hypot(v - t * dy));
        if (a.1 > y) != (b.1 > y) && u < v * dx / dy {
            inside = !inside;
        }
        a = b;
    }
    (if inside { -d } else { d }) - NIB
}

/// A line with a head at both ends, `angle` from the x axis.
fn double_arrow(x: f32, y: f32, angle: f32) -> f32 {
    let (s, c) = angle.sin_cos();
    let (u, v) = ((x * c + y * s).abs(), (y * c - x * s).abs());
    stroke(
        1.8,
        &[Line(0.0, 0.0, 9.0, 0.0), Line(9.0, 0.0, 5.6, 3.4)],
        u,
        v,
    )
}

/// Two arrows that leave a bar.
fn split(x: f32, y: f32) -> f32 {
    let (u, v) = (x.abs(), y.abs());
    stroke(
        1.6,
        &[
            Line(0.0, 0.0, 0.0, 7.5),
            Line(4.6, 0.0, 9.6, 0.0),
            Line(9.6, 0.0, 6.9, 2.7),
        ],
        u,
        v,
    )
}

fn beam(x: f32, y: f32) -> f32 {
    stroke(
        1.6,
        &[Line(0.0, 0.0, 0.0, 8.0), Line(0.0, 8.0, 2.6, 8.0)],
        x.abs(),
        y.abs(),
    )
}

/// Distance to the outer edge of the rim, negative inside.
pub fn body(body: Body, x: f32, y: f32) -> f32 {
    match body {
        Body::Kite => kite(x, y),
        Body::Text => beam(x, y),
        Body::VerticalText => beam(y, x),
        Body::Crosshair => stroke(
            1.4,
            &[Line(3.4, 0.0, 9.5, 0.0), Line(0.0, 3.4, 0.0, 9.5)],
            x.abs(),
            y.abs(),
        ),
        Body::Cell => stroke(
            2.6,
            &[Line(0.0, 0.0, 6.5, 0.0), Line(0.0, 0.0, 0.0, 6.5)],
            x.abs(),
            y.abs(),
        ),
        Body::ResizeEw => double_arrow(x, y, 0.0),
        Body::ResizeNs => double_arrow(x, y, FRAC_PI_2),
        Body::ResizeNwse => double_arrow(x, y, FRAC_PI_4),
        Body::ResizeNesw => double_arrow(x, y, -FRAC_PI_4),
        Body::ColResize => split(x, y),
        Body::RowResize => split(y, x),
        Body::Move => {
            let (u, v) = (x.abs().max(y.abs()), x.abs().min(y.abs()));
            stroke(
                1.7,
                &[Line(0.0, 0.0, 9.4, 0.0), Line(9.4, 0.0, 6.7, 2.7)],
                u,
                v,
            )
        }
    }
}

/// Distance to a seal's rim, relative to [`SEAL`]. `spin` turns the busy arc
/// and `sweep` is its length.
pub fn seal(seal: Seal, x: f32, y: f32, (spin, sweep): (f32, f32)) -> f32 {
    match seal {
        Seal::Ring => (x.hypot(y) - 2.4).abs() - 0.7 - RIM,
        Seal::Dot => x.hypot(y) - 2.2 - RIM,
        Seal::Busy => stroke(1.5, &[Arc(0.0, 0.0, 3.0, spin, sweep)], x, y),
        Seal::Dots => stroke(1.8, &[dot(1.5, 1.5)], x.abs(), y.abs()),
        Seal::DotsClosed => stroke(1.5, &[dot(0.9, 0.9)], x.abs(), y.abs()),
        Seal::Blocked => stroke(
            1.4,
            &[Arc(0.0, 0.0, 3.0, 0.0, TAU), Line(-2.1, -2.1, 2.1, 2.1)],
            x,
            y,
        ),
        Seal::Plus => stroke(
            1.5,
            &[Line(0.0, 0.0, 2.8, 0.0), Line(0.0, 0.0, 0.0, 2.8)],
            x.abs(),
            y.abs(),
        ),
        Seal::Alias => stroke(
            1.4,
            &[
                Line(-2.4, 2.4, 2.4, -2.4),
                Line(2.4, -2.4, -0.8, -2.4),
                Line(2.4, -2.4, 2.4, 0.8),
            ],
            x,
            y,
        ),
        Seal::Help => stroke(
            1.4,
            &[
                Arc(0.0, -1.7, 1.9, PI, PI * 1.35),
                Line(0.0, 0.7, 0.0, 1.2),
                dot(0.0, 3.5),
            ],
            x,
            y,
        ),
        Seal::Menu => stroke(
            1.3,
            &[
                Line(-2.4, -2.4, 2.4, -2.4),
                Line(-2.4, 0.0, 2.4, 0.0),
                Line(-2.4, 2.4, 2.4, 2.4),
            ],
            x,
            y,
        ),
        Seal::ZoomIn => stroke(
            1.3,
            &[
                Arc(0.0, 0.0, 4.4, 0.0, TAU),
                Line(-1.9, 0.0, 1.9, 0.0),
                Line(0.0, -1.9, 0.0, 1.9),
            ],
            x,
            y,
        ),
        Seal::ZoomOut => stroke(
            1.3,
            &[Arc(0.0, 0.0, 4.4, 0.0, TAU), Line(-1.9, 0.0, 1.9, 0.0)],
            x,
            y,
        ),
    }
}
