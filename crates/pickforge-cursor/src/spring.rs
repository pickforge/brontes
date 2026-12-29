//! A damped spring with an exact step, so motion does not depend on the frame rate.

#[derive(Debug, Clone, Copy)]
pub struct Spring {
    pub value: f32,
    pub velocity: f32,
    pub target: f32,
    /// Natural frequency in radians per second.
    pub speed: f32,
    /// 1 never overshoots. Below 1 it settles past the target once or more.
    pub damping: f32,
}

impl Spring {
    pub const fn at(value: f32, speed: f32, damping: f32) -> Self {
        Self {
            value,
            velocity: 0.0,
            target: value,
            speed,
            damping,
        }
    }

    pub fn snap(&mut self, value: f32) {
        self.value = value;
        self.target = value;
        self.velocity = 0.0;
    }

    pub fn step(&mut self, dt: f32) {
        let (w, z) = (self.speed, self.damping.min(1.0));
        let x = self.value - self.target;
        let v = self.velocity;
        let decay = (-z * w * dt).exp();
        let wd = w * (1.0 - z * z).sqrt();
        let (nx, nv) = if wd * dt < 1e-3 {
            let b = v + z * w * x;
            (decay * (x + b * dt), decay * (v - z * w * b * dt))
        } else {
            let (s, c) = (wd * dt).sin_cos();
            let b = (v + z * w * x) / wd;
            (
                decay * (x * c + b * s),
                decay * (v * c - (z * w * b + wd * x) * s),
            )
        };
        self.value = self.target + nx;
        self.velocity = nv;
    }

    /// Stops within `eps` of the target. True while it still moves.
    pub fn settle(&mut self, eps: f32) -> bool {
        if (self.value - self.target).abs() < eps && self.velocity.abs() < eps * self.speed {
            self.snap(self.target);
            return false;
        }
        true
    }
}
