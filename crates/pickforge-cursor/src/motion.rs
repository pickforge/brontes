//! What the cursor does over time. Feed it events, call [`Cursor::advance`]
//! once per frame until it returns [`Step::Rest`]. At rest it needs nothing.

use crate::shape::{Body, Seal, Shape};
use crate::spring::Spring;
use std::collections::VecDeque;

/// The trail covers this much of the past, in seconds.
pub const SHUTTER: f64 = 0.080;
/// How long a click ring lasts, in seconds.
pub const RING: f64 = 0.520;
/// The path kept to notice a shake, in seconds.
const MEMORY: f64 = 0.600;
/// One move longer than this is a warp, not a gesture. In logical pixels.
const WARP: f64 = 320.0;
const LEAN_MAX: f32 = 0.20;
const SHAKE_ZOOM: f32 = 3.6;
const SHAKE_HOLD: f64 = 0.45;
/// The longest step after a pause, in seconds.
const STEP_MAX: f64 = 0.034;
const EPS: f32 = 0.002;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Material {
    /// Dark core, marble rim.
    #[default]
    Obsidian,
    /// Marble core, dark rim.
    Marble,
}

#[derive(Debug, Clone, Copy)]
pub struct Options {
    pub material: Material,
    /// 1 is the nominal size of 24 logical pixels.
    pub size: f32,
    /// 0 turns the motion trail off, 1 is the designed strength.
    pub trail: f32,
    /// Grow while the pointer is shaken.
    pub shake: bool,
    pub reduced_motion: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            material: Material::Obsidian,
            size: 1.0,
            trail: 1.0,
            shake: false,
            reduced_motion: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    /// Ember.
    Main,
    /// Marble, for the right and middle buttons.
    Other,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Ring {
    pub x: f64,
    pub y: f64,
    pub start: f64,
    pub button: Button,
}

#[derive(Debug, Clone)]
pub struct Cursor {
    pub options: Options,
    shape: Shape,
    pub(crate) bodies: [Spring; Body::COUNT],
    pub(crate) seals: [Spring; Seal::COUNT],
    pub(crate) lean: Spring,
    pub(crate) press: Spring,
    pub(crate) heat: Spring,
    pub(crate) shown: Spring,
    pub(crate) zoom: Spring,
    pub(crate) rings: Vec<Ring>,
    held: bool,
    pub(crate) pos: (f64, f64),
    path: VecDeque<(f64, f64, f64)>,
    pub(crate) now: f64,
    shaken: f64,
    painting: bool,
}

/// What the caller does after [`Cursor::advance`].
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Nothing changes until the next event.
    Rest,
    /// The image is the same, but call again next frame.
    Wait,
    /// Paint, then call again next frame.
    Paint,
}

impl Cursor {
    /// A visible arrow at rest.
    pub fn new(options: Options) -> Self {
        let mut bodies = [Spring::at(0.0, 30.0, 1.0); Body::COUNT];
        bodies[Body::Kite as usize].snap(1.0);
        Self {
            options,
            shape: Shape::Arrow,
            bodies,
            seals: [Spring::at(0.0, 34.0, 1.0); Seal::COUNT],
            lean: Spring::at(0.0, 20.0, 0.72),
            press: Spring::at(0.0, 42.0, 0.62),
            heat: Spring::at(0.0, 60.0, 1.0),
            shown: Spring::at(1.0, 24.0, 1.0),
            zoom: Spring::at(1.0, 15.0, 0.82),
            rings: Vec::new(),
            held: false,
            pos: (0.0, 0.0),
            path: VecDeque::new(),
            now: 0.0,
            shaken: f64::NEG_INFINITY,
            painting: true,
        }
    }

    pub fn shape(&self) -> Shape {
        self.shape
    }

    pub fn position(&self) -> (f64, f64) {
        self.pos
    }

    /// Blends from what is on screen to `shape`.
    pub fn set_shape(&mut self, shape: Shape) {
        self.painting = true;
        self.shape = shape;
        self.aim();
    }

    /// Shows `shape` at once, for a cursor that was not on screen.
    pub fn snap_shape(&mut self, shape: Shape) {
        self.set_shape(shape);
        for s in self.bodies.iter_mut().chain(&mut self.seals) {
            s.snap(s.target);
        }
    }

    fn aim(&mut self) {
        let seal = match self.shape.seal() {
            Some(Seal::Ring) if self.held => Some(Seal::Dot),
            seal => seal,
        };
        for (i, s) in self.bodies.iter_mut().enumerate() {
            s.target = (i == self.shape.body() as usize) as u8 as f32;
        }
        for (i, s) in self.seals.iter_mut().enumerate() {
            s.target = (seal.map(|s| s as usize) == Some(i)) as u8 as f32;
        }
    }

    /// The pointer is at `(x, y)` logical pixels at `t` seconds.
    pub fn move_to(&mut self, x: f64, y: f64, t: f64) {
        if (x - self.pos.0).hypot(y - self.pos.1) > WARP {
            self.path.clear();
        }
        self.pos = (x, y);
        // After a pause the trail starts where the pointer rested.
        if self.path.back().is_some_and(|p| t - p.0 > SHUTTER / 2.0) {
            let last = *self.path.back().unwrap();
            self.path.clear();
            self.path.push_back((t - 0.008, last.1, last.2));
        }
        self.path.push_back((t, x, y));
        while self.path.front().is_some_and(|p| t - p.0 > MEMORY) || self.path.len() > 1024 {
            self.path.pop_front();
        }
        if self.options.shake && !self.held && self.is_shake() {
            self.shaken = t;
        }
    }

    /// Moves without a trail or a lean.
    pub fn warp_to(&mut self, x: f64, y: f64) {
        self.path.clear();
        self.pos = (x, y);
    }

    fn is_shake(&self) -> bool {
        let (mut length, mut turns) = (0.0, 0);
        let (mut lo, mut hi) = ((f64::MAX, f64::MAX), (f64::MIN, f64::MIN));
        // A turn counts only after a real stroke, so a trembling hand is no shake.
        let mut stroke = (0.0f64, 0.0f64);
        for (a, b) in self.path.iter().zip(self.path.iter().skip(1)) {
            let (dx, dy) = (b.1 - a.1, b.2 - a.2);
            length += dx.hypot(dy);
            lo = (lo.0.min(b.1), lo.1.min(b.2));
            hi = (hi.0.max(b.1), hi.1.max(b.2));
            if stroke.0 * dx + stroke.1 * dy < 0.0 {
                turns += (stroke.0.hypot(stroke.1) > 60.0) as u32;
                stroke = (dx, dy);
            } else {
                stroke = (stroke.0 + dx, stroke.1 + dy);
            }
        }
        turns >= 3 && length > 700.0 && length > 3.0 * (hi.0 - lo.0).hypot(hi.1 - lo.1)
    }

    pub fn press(&mut self, button: Button, t: f64) {
        self.held = true;
        self.press.target = 1.0;
        if button == Button::Main && !self.options.reduced_motion {
            self.heat.target = 1.0;
            self.heat.speed = 60.0;
        }
        self.ring(button, self.pos, t);
        self.aim();
    }

    pub fn release(&mut self) {
        self.held = false;
        self.press.target = 0.0;
        // Iron heats fast and cools slowly.
        self.heat.target = 0.0;
        self.heat.speed = 9.0;
        self.aim();
    }

    /// Only the ring, for a click reported after it happened.
    pub fn ring(&mut self, button: Button, (x, y): (f64, f64), t: f64) {
        if self.rings.len() >= 4 {
            self.rings.remove(0);
        }
        self.rings.push(Ring {
            x,
            y,
            start: t,
            button,
        });
    }

    pub fn show(&mut self) {
        self.shown.target = 1.0;
    }

    pub fn hide(&mut self) {
        self.shown.target = 0.0;
    }

    pub fn is_hidden(&self) -> bool {
        self.shown.value == 0.0 && self.shown.target == 0.0
    }

    /// Starts from nothing, so the next [`Cursor::show`] fades it in.
    pub fn reset_hidden(&mut self) {
        self.shown.snap(0.0);
        self.path.clear();
        self.rings.clear();
        self.lean.snap(0.0);
        self.zoom.snap(1.0);
    }

    /// Where the pointer was at `t`, in logical pixels.
    pub(crate) fn past(&self, t: f64) -> (f64, f64) {
        let mut later = (self.now, self.pos.0, self.pos.1);
        for &p in self.path.iter().rev() {
            if p.0 <= t {
                let part = if later.0 > p.0 {
                    (t - p.0) / (later.0 - p.0)
                } else {
                    1.0
                };
                return (p.1 + (later.1 - p.1) * part, p.2 + (later.2 - p.2) * part);
            }
            later = p;
        }
        (later.1, later.2)
    }

    /// How far the pointer came within the shutter, in logical pixels.
    pub(crate) fn travel(&self) -> f64 {
        let past = self.past(self.now - SHUTTER);
        (self.pos.0 - past.0).hypot(self.pos.1 - past.1)
    }

    /// 0 at rest and at everyday speed, 1 for a fast flick.
    pub(crate) fn trail_strength(&self) -> f32 {
        if self.options.reduced_motion || self.options.trail <= 0.0 {
            return 0.0;
        }
        let t = ((self.travel() as f32 - 16.0) / 130.0).clamp(0.0, 1.0);
        let calm = 1.0 - ((self.zoom.value - 1.0) / 1.5).clamp(0.0, 1.0);
        self.options.trail * t * t * (3.0 - 2.0 * t) * self.shown.value * calm
    }

    /// True while a spring moves. Reduced motion jumps to the end.
    fn step_springs(&mut self, dt: f32) -> bool {
        let reduced = self.options.reduced_motion;
        let mut moving = false;
        let all = self.bodies.iter_mut().chain(&mut self.seals).chain([
            &mut self.lean,
            &mut self.press,
            &mut self.heat,
            &mut self.shown,
            &mut self.zoom,
        ]);
        for s in all {
            if reduced {
                self.painting |= s.value != s.target;
                s.snap(s.target);
            } else if s.value != s.target || s.velocity != 0.0 {
                s.step(dt);
                moving |= s.settle(EPS);
            }
        }
        moving
    }

    /// The tail drags behind the tip. Its direction is (0.6, 0.8).
    fn tilt(&self) -> f32 {
        let past = self.past(self.now - SHUTTER / 2.0);
        let v = (
            ((self.pos.0 - past.0) / (SHUTTER / 2.0)) as f32,
            ((self.pos.1 - past.1) / (SHUTTER / 2.0)) as f32,
        );
        let lean = LEAN_MAX * ((0.8 * v.0 - 0.6 * v.1) / 2600.0).tanh();
        // Slow, exact work keeps the cursor still.
        if lean.abs() < 0.02 {
            0.0
        } else {
            lean
        }
    }

    /// Moves everything to `t` and says what the caller has to do.
    pub fn advance(&mut self, t: f64) -> Step {
        let dt = (t - self.now).clamp(0.0, STEP_MAX) as f32;
        self.now = t;
        self.rings.retain(|r| t - r.start < RING);

        let reduced = self.options.reduced_motion;
        let shaking = t - self.shaken < SHAKE_HOLD;
        self.zoom.target = if shaking { SHAKE_ZOOM } else { 1.0 };
        self.lean.target = if shaking || reduced { 0.0 } else { self.tilt() };
        let moving = self.step_springs(dt);
        let busy =
            self.seals[Seal::Busy as usize].value > 0.0 && !reduced && self.shown.target > 0.0;
        let paint = moving || busy || !self.rings.is_empty() || self.trail_strength() > 0.0;
        let step = match (
            paint || self.painting,
            paint || shaking || (!reduced && self.travel() > 0.0),
        ) {
            // One more image shows the end of a motion.
            (true, _) => Step::Paint,
            (false, true) => Step::Wait,
            (false, false) => Step::Rest,
        };
        self.painting = paint;
        step
    }
}
