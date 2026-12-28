use pickforge_cursor::{mark, theme, Button, Cursor, Material, Options, Painter, Shape, Step};

const SIDE: usize = 176;
const HOT: f32 = 88.0;

fn paint(cursor: &Cursor) -> Vec<u32> {
    let mut out = vec![0; SIDE * SIDE];
    Painter::default().paint(cursor, &mut out, (SIDE, SIDE), (HOT, HOT), 1.0);
    out
}

/// Runs at 120 frames per second until the cursor rests, and returns the time.
fn rest(cursor: &mut Cursor, from: f64) -> f64 {
    let mut t = from;
    while cursor.advance(t) != Step::Rest {
        t += 1.0 / 120.0;
        assert!(t < from + 3.0, "the cursor never rests");
    }
    t
}

#[test]
fn every_motion_ends_in_the_still_image() {
    let mut cursor = Cursor::new(Options {
        shake: true,
        ..Options::default()
    });
    rest(&mut cursor, 0.0);
    let still = paint(&cursor);
    for i in 0..60 {
        let t = 1.0 + i as f64 / 120.0;
        cursor.move_to(20.0 * i as f64, 90.0 * (i % 4) as f64, t);
        cursor.advance(t);
    }
    cursor.press(Button::Main, 1.5);
    cursor.set_shape(Shape::Text);
    cursor.advance(1.51);
    cursor.set_shape(Shape::Link);
    cursor.release();
    cursor.advance(1.52);
    cursor.set_shape(Shape::Arrow);
    assert_ne!(paint(&cursor), still);
    rest(&mut cursor, 1.53);
    assert_eq!(paint(&cursor), still);
}

#[test]
fn the_tip_stays_on_the_hotspot_while_the_cursor_moves() {
    let mut cursor = Cursor::new(Options::default());
    let solid = |image: &[u32], x: usize, y: usize| image[y * SIDE + x] >> 24;
    for i in 0..40 {
        let t = i as f64 / 120.0;
        cursor.move_to(25.0 * i as f64, 10.0 * i as f64, t);
        cursor.advance(t);
        if i == 20 {
            cursor.press(Button::Main, t);
        }
        let image = paint(&cursor);
        assert!(solid(&image, 90, 90) > 250, "frame {i} left the hotspot");
    }
}

#[test]
fn slow_moves_and_rest_need_no_painting() {
    let mut cursor = Cursor::new(Options::default());
    let start = rest(&mut cursor, 0.0);
    for i in 0..120 {
        let t = start + i as f64 / 120.0;
        cursor.move_to(i as f64 * 0.5, 0.0, t);
        assert_ne!(cursor.advance(t), Step::Paint, "frame {i}");
    }
    let end = rest(&mut cursor, start + 1.0);
    assert_eq!(cursor.advance(end + 60.0), Step::Rest);
}

#[test]
fn a_new_shape_starts_from_what_is_on_screen() {
    let mut cursor = Cursor::new(Options::default());
    cursor.set_shape(Shape::Text);
    for i in 0..6 {
        cursor.advance(i as f64 / 120.0);
    }
    let before = paint(&cursor);
    cursor.set_shape(Shape::Link);
    assert_eq!(paint(&cursor), before);
}

#[test]
fn reduced_motion_shows_the_result_at_once() {
    let options = Options {
        reduced_motion: true,
        ..Options::default()
    };
    let mut cursor = Cursor::new(options);
    cursor.set_shape(Shape::Busy);
    cursor.advance(0.0);
    cursor.move_to(200.0, 0.0, 0.01);
    cursor.advance(0.01);
    let mut still = Cursor::new(options);
    still.snap_shape(Shape::Busy);
    still.advance(5.0);
    assert_eq!(paint(&cursor), paint(&still));
    assert_eq!(cursor.advance(0.02), Step::Rest);

    // A release after a long hold still needs an image.
    cursor.press(Button::Main, 0.1);
    cursor.advance(1.0);
    cursor.advance(1.1);
    cursor.release();
    assert_eq!(cursor.advance(1.2), Step::Paint);
    assert_eq!(cursor.advance(1.3), Step::Rest);
}

#[test]
fn a_shake_grows_the_cursor_but_a_flick_does_not() {
    let grown = |xs: &dyn Fn(f64) -> f64| {
        let mut cursor = Cursor::new(Options {
            shake: true,
            ..Options::default()
        });
        for i in 0..90 {
            let t = i as f64 / 120.0;
            cursor.move_to(xs(t), 0.0, t);
            cursor.advance(t);
        }
        // Inside a grown kite, outside a normal one.
        paint(&cursor)[(HOT as usize + 36) * SIDE + HOT as usize + 36] >> 24 > 250
    };
    assert!(grown(&|t| 150.0 * (t * 28.0).sin()));
    assert!(!grown(&|t| 1800.0 * t));
    assert!(!grown(&|t| 12.0 * (t * 28.0).sin()));
}

#[test]
fn marks_name_every_theme_image_and_nothing_else() {
    for &shape in Shape::ALL {
        for size in [24, 36, 96] {
            let (pixels, side, hot) = theme::image(shape, size, Material::Obsidian, 0.0);
            assert_eq!(mark::read(&pixels, side), Some(shape));
            assert!(hot < side);
        }
    }
    assert_eq!(mark::read(&[0; 56 * 56], 56), None);
    assert_eq!(mark::read(&[0xffff_ffff; 64], 8), None);
    assert_eq!(mark::read(&[], 0), None);
}

#[test]
fn names_are_unique_and_the_lab_images_are_current() {
    let mut names: Vec<_> = Shape::ALL
        .iter()
        .flat_map(|s| std::iter::once(s.names().0).chain(s.names().1.iter().copied()))
        .collect();
    let count = names.len();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), count);
    assert!(theme::lab_is_current(include_str!(
        "../../../packages/desktop-linux/src/cursor-images.ts"
    )));
}
