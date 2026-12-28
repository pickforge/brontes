use pickforge_cursor::*;
use std::{fs::File, io::BufWriter};

fn save(path: &str, px: &[u32], w: usize, h: usize) {
    let mut e = png::Encoder::new(
        BufWriter::new(File::create(path).unwrap()),
        w as u32,
        h as u32,
    );
    e.set_color(png::ColorType::Rgb);
    let data: Vec<u8> = px
        .iter()
        .flat_map(|p| [(p >> 16) as u8, (p >> 8) as u8, *p as u8])
        .collect();
    e.write_header().unwrap().write_image_data(&data).unwrap();
}
struct Sheet {
    px: Vec<u32>,
    w: usize,
    h: usize,
}
impl Sheet {
    fn new(w: usize, h: usize, f: impl Fn(usize, usize) -> u32) -> Self {
        Sheet {
            px: (0..w * h).map(|i| f(i % w, i / w)).collect(),
            w,
            h,
        }
    }
    fn put(&mut self, s: &[u32], sw: usize, sh: usize, x0: usize, y0: usize) {
        for y in 0..sh {
            for x in 0..sw {
                let (dx, dy) = (x + x0, y + y0);
                if dx < self.w && dy < self.h {
                    let s = s[y * sw + x];
                    let a = s >> 24;
                    let d = &mut self.px[dy * self.w + dx];
                    let m = |k: u32| {
                        (((s >> k) & 255) + ((*d >> k) & 255) * (255 - a) / 255).min(255) << k
                    };
                    *d = m(16) | m(8) | m(0);
                }
            }
        }
    }
}
fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let mut p = Painter::default();
    let bg = |x: usize, _y: usize, w: usize| if x < w / 2 { 0x222225 } else { 0xE4E4E8 };
    // shapes, 4x, both materials
    let (c, s) = (200usize, 4.0f32);
    let mut sh = Sheet::new(c * 12, c * 4, |x, y| bg(x % c, y, c));
    for (m, mat) in [Material::Obsidian, Material::Marble]
        .into_iter()
        .enumerate()
    {
        for (i, shape) in Shape::ALL.iter().enumerate() {
            let mut cur = Cursor::new(Options {
                material: mat,
                ..Default::default()
            });
            cur.snap_shape(*shape);
            cur.advance(1.0);
            let mut o = vec![0; c * c];
            let hot = if shape.body() == shape::Body::Kite {
                (45.0, 40.0)
            } else {
                (100.0, 100.0)
            };
            p.paint(&cur, &mut o, (c, c), hot, s);
            sh.put(&o, c, c, (i % 12) * c, (m * 2 + i / 12) * c);
        }
    }
    save(&format!("{dir}/shapes.png"), &sh.px, sh.w, sh.h);
    // 1x
    let mut sh = Sheet::new(
        60 * 23,
        120,
        |_, y| if y < 60 { 0x222225 } else { 0xF2F2F3 },
    );
    for (i, shape) in Shape::ALL.iter().enumerate() {
        for r in 0..2 {
            let mut cur = Cursor::new(Options::default());
            cur.snap_shape(*shape);
            cur.advance(1.0);
            let mut o = vec![0; 3600];
            p.paint(
                &cur,
                &mut o,
                (60, 60),
                if shape.body() == shape::Body::Kite {
                    (16.0, 14.0)
                } else {
                    (30.0, 30.0)
                },
                1.0,
            );
            sh.put(&o, 60, 60, i * 60, r * 60);
        }
    }
    save(&format!("{dir}/one.png"), &sh.px, sh.w, sh.h);
    // film strips, 3x
    let (c, s) = (300usize, 3.0f32);
    type Ev = fn(&mut Cursor, f64, f64);
    let films: [(&str, Ev, f64); 6] = [
        (
            "press",
            |cur, t, dt| {
                if t < dt {
                    cur.press(Button::Main, t)
                }
                if t >= 0.09 && t - dt < 0.09 {
                    cur.release()
                }
            },
            0.045,
        ),
        (
            "text",
            |cur, t, dt| {
                if t < dt {
                    cur.set_shape(Shape::Text)
                }
            },
            0.017,
        ),
        (
            "link",
            |cur, t, dt| {
                if t < dt {
                    cur.set_shape(Shape::Link)
                }
            },
            0.017,
        ),
        (
            "move",
            |cur, t, _| {
                let e = (t / 0.22).min(1.0);
                let e = e * e * (3.0 - 2.0 * e);
                cur.move_to(520.0 * e, 160.0 * e, t)
            },
            0.025,
        ),
        (
            "busy",
            |cur, t, dt| {
                if t < dt {
                    cur.set_shape(Shape::Busy)
                }
            },
            0.1,
        ),
        (
            "show",
            |cur, t, dt| {
                if t < dt {
                    cur.reset_hidden();
                    cur.show()
                }
            },
            0.017,
        ),
    ];
    let mut sh = Sheet::new(c * 12, c * films.len(), |x, y| {
        bg((x % c + (y / c % 2) * c / 2) % c, y, c)
    });
    for (row, (_, ev, every)) in films.iter().enumerate() {
        let mut cur = Cursor::new(Options::default());
        let dt = 1.0 / 240.0;
        let mut t = 0.0;
        let mut col = 0;
        while col < 12 {
            ev(&mut cur, t, dt);
            cur.advance(t);
            if t >= col as f64 * every {
                let mut o = vec![0; c * c];
                p.paint(&cur, &mut o, (c, c), (150.0, 150.0), s);
                sh.put(&o, c, c, col * c, row * c);
                col += 1;
            }
            t += dt;
        }
    }
    save(&format!("{dir}/films.png"), &sh.px, sh.w, sh.h);
    // cost
    for (name, scale, n) in [("1x", 1.0f32, 176usize), ("2x", 2.0, 256)] {
        let mut cur = Cursor::new(Options::default());
        cur.set_shape(Shape::Link);
        cur.press(Button::Main, 0.0);
        let mut o = vec![0; n * n];
        let t0 = std::time::Instant::now();
        let k = 200;
        for i in 0..k {
            let t = i as f64 * 0.001;
            cur.move_to(t * 2500.0, t * 900.0, t);
            cur.advance(t);
            p.paint(
                &cur,
                &mut o,
                (n, n),
                (n as f32 / 2.0, n as f32 / 2.0),
                scale,
            );
        }
        println!(
            "{name}: {:.0} us/frame",
            t0.elapsed().as_secs_f64() * 1e6 / k as f64
        );
    }
}
