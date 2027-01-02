//! Floating controls and software drawing. Geist uses assets/OFL.txt.
//! GFS Didot uses ui/OFL-Didot.txt.
pub(crate) mod cursor;
pub mod mobile_cursor;
pub(crate) mod radar;

use crate::fallback::Fallback;
use crate::geometry::Rect;
use pickforge_ui_tokens::controls::{Density, Indicator};
use std::collections::HashMap;
use std::ops::Range;
use swash::scale::{Render, ScaleContext, Source};
use swash::shape::{Direction, ShapeContext};
use swash::text::{Category, Codepoint as _, Script};
use swash::zeno::Format;
use swash::{FontRef, GlyphId};
use unicode_bidi::ParagraphBidiInfo;

const FONT: &[u8] = include_bytes!("../assets/Geist-Medium.ttf");

/// Pickforge Design System v3.3 (Warm Bronze app surfaces) design tokens sourced from `pickforge-ui-tokens`.
pub mod palette {
    use pickforge_ui_tokens::Colors;

    /// `--color-ground` (`--color-surface`), the letterbox.
    pub const SURFACE: u32 = Colors::GROUND.as_u32();
    /// `--color-surface-1`, behind the collapsed pill.
    pub const SURFACE_1: u32 = Colors::SURFACE_1.as_u32();
    /// `--color-surface-2`, floating pills, cards, and secondary controls.
    pub const SURFACE_2: u32 = Colors::SURFACE_2.as_u32();
    /// `--color-ink` (`--color-text`).
    pub const TEXT: u32 = Colors::INK.as_u32();
    /// `--color-muted`, secondary text such as the session id.
    pub const MUTED: u32 = Colors::MUTED.as_u32();
    /// `--color-marble`, the Brontes portrait and primary highlights.
    pub const MARBLE: u32 = Colors::MARBLE.as_u32();
    /// `--color-on-marble`, dark ink on marble or ember pills.
    pub const ON_MARBLE: u32 = Colors::ON_MARBLE.as_u32();
    /// White for hairlines and hover overlays.
    pub const WHITE: u32 = 0x00ff_ffff;
    /// `--color-hairline` opacity, 0.10.
    pub const HAIRLINE: u8 = 26;
    /// Stronger structural border opacity, 0.14.
    pub const HAIRLINE_STRONG: u8 = 36;
    /// Hover fill opacity.
    pub const HOVER: u8 = 18;
    /// Pressed fill opacity.
    pub const PRESSED: u8 = 34;
    /// `--color-ember`, the forge light, click feedback and lease fuse.
    pub const EMBER: u32 = Colors::EMBER.as_u32();
}

/// Blends `src` over `dst` with `alpha` from 0 to 255.
pub fn blend(dst: u32, src: u32, alpha: u32) -> u32 {
    if alpha >= 255 {
        return src & 0x00ff_ffff;
    }
    if alpha == 0 {
        return dst;
    }
    let inv = 255 - alpha;
    let mix = |shift: u32| {
        let d = (dst >> shift) & 0xff;
        let s = (src >> shift) & 0xff;
        ((s * alpha + d * inv + 127) / 255) << shift
    };
    mix(16) | mix(8) | mix(0)
}

/// A pixel buffer with a clip rectangle. Every primitive stays inside it.
pub struct Canvas<'a> {
    pub buf: &'a mut [u32],
    pub width: u32,
    pub clip: Rect,
}

impl<'a> Canvas<'a> {
    pub fn new(buf: &'a mut [u32], width: u32, height: u32, clip: Rect) -> Self {
        let clip = clip.intersect(&Rect::new(0, 0, width, height));
        Self { buf, width, clip }
    }

    fn clipped(&self, rect: Rect) -> Rect {
        rect.intersect(&self.clip)
    }

    pub fn fill(&mut self, rect: Rect, color: u32) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let start = (y as u32 * self.width + r.x as u32) as usize;
            self.buf[start..start + r.w as usize].fill(color);
        }
    }

    pub fn blend_fill(&mut self, rect: Rect, color: u32, alpha: u8) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let start = (y as u32 * self.width + r.x as u32) as usize;
            for p in &mut self.buf[start..start + r.w as usize] {
                *p = blend(*p, color, alpha as u32);
            }
        }
    }

    /// Copies `pixels`, laid out with `stride`, into `rect`.
    pub fn blit(&mut self, rect: Rect, pixels: &[u32], stride: usize) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let src = (y - rect.y) as usize * stride + (r.x - rect.x) as usize;
            let dst = (y as u32 * self.width + r.x as u32) as usize;
            self.buf[dst..dst + r.w as usize].copy_from_slice(&pixels[src..src + r.w as usize]);
        }
    }

    /// Fills a pixel area by a coverage function from 0 to 1 at each
    /// pixel center.
    fn shade(&mut self, area: Rect, color: u32, alpha: u8, coverage: impl Fn(f32, f32) -> f32) {
        let r = self.clipped(area);
        for y in r.y..r.bottom() {
            for x in r.x..r.right() {
                let c = coverage(x as f32 + 0.5, y as f32 + 0.5).clamp(0.0, 1.0);
                if c > 0.0 {
                    let i = (y as u32 * self.width + x as u32) as usize;
                    self.buf[i] = blend(self.buf[i], color, (c * alpha as f32).round() as u32);
                }
            }
        }
    }

    /// An antialiased rounded rectangle.
    pub fn rounded(&mut self, rect: Rect, radius: f32, color: u32, alpha: u8) {
        self.shade(rect, color, alpha, |px, py| {
            0.5 - rounded_distance(rect, radius, px, py)
        });
    }

    /// An antialiased rounded outline of `width` pixels inside `rect`.
    pub fn rounded_outline(&mut self, rect: Rect, radius: f32, width: f32, color: u32, alpha: u8) {
        self.shade(rect, color, alpha, |px, py| {
            let d = rounded_distance(rect, radius, px, py);
            (0.5 - d).min(0.5 + d + width)
        });
    }

    /// An antialiased circle outline of `width` pixels inside `radius`.
    pub fn ring(&mut self, center: (f32, f32), radius: f32, width: f32, color: u32, alpha: u8) {
        let reach = radius + 1.0;
        let x0 = (center.0 - reach).floor() as i32;
        let y0 = (center.1 - reach).floor() as i32;
        let x1 = (center.0 + reach).ceil() as i32;
        let y1 = (center.1 + reach).ceil() as i32;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        self.shade(area, color, alpha, |px, py| {
            let d = (px - center.0).hypot(py - center.1) - radius;
            (0.5 - d).min(0.5 + d + width)
        });
    }

    /// An antialiased filled circle.
    pub fn dot(&mut self, center: (f32, f32), radius: f32, color: u32, alpha: u8) {
        let reach = radius + 1.0;
        let x0 = (center.0 - reach).floor() as i32;
        let y0 = (center.1 - reach).floor() as i32;
        let x1 = (center.0 + reach).ceil() as i32;
        let y1 = (center.1 + reach).ceil() as i32;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        self.shade(area, color, alpha, |px, py| {
            0.5 + radius - (px - center.0).hypot(py - center.1)
        });
    }

    /// An antialiased line with round caps.
    pub fn line(&mut self, from: (f32, f32), to: (f32, f32), width: f32, color: u32) {
        let pad = width.ceil() as i32 + 1;
        let x0 = from.0.min(to.0).floor() as i32 - pad;
        let y0 = from.1.min(to.1).floor() as i32 - pad;
        let x1 = from.0.max(to.0).ceil() as i32 + pad;
        let y1 = from.1.max(to.1).ceil() as i32 + pad;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let len2 = (dx * dx + dy * dy).max(1e-6);
        self.shade(area, color, 255, |px, py| {
            let t = (((px - from.0) * dx + (py - from.1) * dy) / len2).clamp(0.0, 1.0);
            let (cx, cy) = (from.0 + t * dx - px, from.1 + t * dy - py);
            width / 2.0 + 0.5 - (cx * cx + cy * cy).sqrt()
        });
    }

    /// Draws a coverage mask with its top-left corner at `(x, y)`.
    fn mask(&mut self, x: i32, y: i32, w: u32, h: u32, coverage: &[u8], color: u32) {
        let r = self.clipped(Rect::new(x, y, w, h));
        for py in r.y..r.bottom() {
            let row = ((py - y) as u32 * w) as usize;
            for px in r.x..r.right() {
                let c = coverage[row + (px - x) as usize] as u32;
                if c > 0 {
                    let i = (py as u32 * self.width + px as u32) as usize;
                    self.buf[i] = blend(self.buf[i], color, c);
                }
            }
        }
    }

    fn float(&mut self, rect: Rect, radius: f32, color: u32) {
        let spread = (radius * 0.45).ceil() as i32;
        let area = Rect::new(
            rect.x - spread,
            rect.y - spread,
            rect.w + 2 * spread as u32,
            rect.h + 3 * spread as u32,
        );
        self.shade(area, palette::SURFACE, 94, |x, y| {
            let d = rounded_distance(rect, radius, x, y - spread as f32 * 0.4);
            (1.0 - d.max(0.0) / spread.max(1) as f32).max(0.0).powi(2)
        });
        self.rounded(rect, radius, color, 255);
    }

    pub fn round_frame(&mut self, frame: Rect, radius: f32) {
        let reach = radius.ceil() as u32;
        for x in [frame.x, frame.right() - reach as i32] {
            for y in [frame.y, frame.bottom() - reach as i32] {
                self.shade(
                    Rect::new(x, y, reach, reach),
                    palette::SURFACE,
                    255,
                    |u, v| 0.5 + rounded_distance(frame, radius, u, v),
                );
            }
        }
    }
}

/// Signed distance from a pixel center to a rounded rectangle; negative
/// inside.
fn rounded_distance(rect: Rect, radius: f32, px: f32, py: f32) -> f32 {
    let hw = rect.w as f32 / 2.0;
    let hh = rect.h as f32 / 2.0;
    let r = radius.min(hw).min(hh).max(0.0);
    let qx = (px - (rect.x as f32 + hw)).abs() - (hw - r);
    let qy = (py - (rect.y as f32 + hh)).abs() - (hh - r);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    outside + qx.max(qy).min(0.0) - r
}

/// Extra space per character in em, close to the brand's wide button
/// tracking at small sizes.
const TRACKING: f32 = 0.02;

struct Glyph {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    coverage: Vec<u8>,
}

/// A shaped glyph: its font and where it sits from the pen start.
#[derive(Debug, Clone, Copy)]
struct Placed {
    font: usize,
    id: GlyphId,
    x: f32,
    y: f32,
}

/// Text that one font shapes in one script and one direction.
#[derive(Debug, Clone, PartialEq)]
struct Run {
    range: Range<usize>,
    font: usize,
    script: Script,
}

/// Lays out and draws one line of text with a glyph cache. Font 0 is the
/// embedded font; characters it lacks come from host fonts.
pub struct Text {
    font: FontRef<'static>,
    didot: FontRef<'static>,
    tabular: bool,
    fallback: Fallback,
    scale: ScaleContext,
    shape: ShapeContext,
    cache: HashMap<(swash::CacheKey, GlyphId, u32), Glyph>,
}

fn load_font() -> Result<FontRef<'static>, String> {
    FontRef::from_index(FONT, 0).ok_or_else(|| "embedded font: invalid font data".to_string())
}

fn rasterize(scale: &mut ScaleContext, font: FontRef<'_>, id: GlyphId, px: f32) -> Glyph {
    let mut scaler = scale.builder(font).size(px).build();
    let image = Render::new(&[Source::Outline])
        .format(Format::Alpha)
        .render(&mut scaler, id);
    match image {
        Some(image) => Glyph {
            left: image.placement.left,
            top: image.placement.top,
            width: image.placement.width,
            height: image.placement.height,
            coverage: image.data,
        },
        None => Glyph {
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            coverage: Vec::new(),
        },
    }
}

/// Marks and format characters belong to the character before them.
fn attaches(c: char) -> bool {
    matches!(
        c.category(),
        Category::Mark
            | Category::SpacingMark
            | Category::EnclosingMark
            | Category::NonspacingMark
            | Category::Format
    ) || ignorable(c)
}

/// Unicode default ignorable code points, such as variation selectors and
/// soft hyphens. Shaping drops them, so no font needs to draw them.
fn ignorable(c: char) -> bool {
    matches!(
        c,
        '\u{00ad}'
            | '\u{034f}'
            | '\u{061c}'
            | '\u{115f}'..='\u{1160}'
            | '\u{17b4}'..='\u{17b5}'
            | '\u{180b}'..='\u{180f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fff8}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}'
    )
}

/// Splits `text` into runs by font and script. `font_of` picks the font of
/// each cluster, a character and the marks and format characters after
/// it, without ignorable code points. Characters common to scripts, such
/// as spaces and digits, take the script of their run or the run before
/// it.
fn split_runs(text: &str, mut font_of: impl FnMut(&[char]) -> usize) -> Vec<Run> {
    let mut runs: Vec<(Range<usize>, usize, Option<Script>)> = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((start, base)) = chars.next() {
        let mut cluster = vec![base];
        let mut end = start + base.len_utf8();
        while let Some((i, c)) = chars.next_if(|&(_, c)| attaches(c)) {
            cluster.push(c);
            end = i + c.len_utf8();
        }
        let script = match base.script() {
            _ if attaches(base) => None,
            Script::Common | Script::Inherited | Script::Unknown => None,
            script => Some(script),
        };
        cluster.retain(|&c| !ignorable(c));
        // A cluster of ignorable code points only draws nothing.
        let font = (!cluster.is_empty()).then(|| font_of(&cluster));
        if let Some((range, run_font, run_script)) = runs.last_mut() {
            let font_ok = font.is_none_or(|font| font == *run_font);
            let script_ok = script.is_none() || run_script.is_none() || *run_script == script;
            if font_ok && script_ok {
                range.end = end;
                *run_script = run_script.or(script);
                continue;
            }
        }
        runs.push((start..end, font.unwrap_or(0), script));
    }
    // Runs with no script of their own take the one before them, or the
    // first one when they lead.
    let first = runs.iter().find_map(|(_, _, script)| *script);
    let mut last = first.unwrap_or(Script::Latin);
    runs.into_iter()
        .map(|(range, font, script)| {
            last = script.unwrap_or(last);
            Run {
                range,
                font,
                script: last,
            }
        })
        .collect()
}

impl Text {
    pub fn new() -> Self {
        Self {
            font: load_font().expect("the embedded font is valid"),
            didot: FontRef::from_index(include_bytes!("ui/GFSDidot-Regular.ttf"), 0)
                .expect("embedded GFS Didot"),
            tabular: false,
            fallback: Fallback::default(),
            scale: ScaleContext::new(),
            shape: ShapeContext::new(),
            cache: HashMap::new(),
        }
    }

    fn with_face<T>(&mut self, font: FontRef<'static>, draw: impl FnOnce(&mut Self) -> T) -> T {
        let original = std::mem::replace(&mut self.font, font);
        let result = draw(self);
        self.font = original;
        result
    }

    fn with_tabular<T>(&mut self, tabular: bool, draw: impl FnOnce(&mut Self) -> T) -> T {
        let original = std::mem::replace(&mut self.tabular, tabular);
        let result = draw(self);
        self.tabular = original;
        result
    }

    fn font(&self, index: usize) -> FontRef<'static> {
        match index {
            0 => self.font,
            i => self.fallback.font(i - 1),
        }
    }

    /// The font that draws all of `cluster`: the embedded font, else the
    /// first loaded host font that has it all, else the font that draws its
    /// first character. Only loaded fonts are tried for a whole cluster, so
    /// a message of many clusters never costs one host scan per cluster.
    fn font_of(&mut self, cluster: &[char]) -> Option<usize> {
        let charmap = self.font.charmap();
        let others: Vec<char> = cluster
            .iter()
            .copied()
            .filter(|&c| charmap.map(c) == 0)
            .collect();
        if others.is_empty() {
            return Some(0);
        }
        self.fallback.find_all(&others);
        if let Some(i) = self.fallback.find_cluster(cluster) {
            return Some(i + 1);
        }
        match *cluster.first()? {
            base if charmap.map(base) != 0 => Some(0),
            base => self.fallback.find(base).map(|i| i + 1),
        }
    }

    fn glyph(&mut self, font: usize, id: GlyphId, px: f32) -> &Glyph {
        let face = self.font(font);
        let scale = &mut self.scale;
        self.cache
            .entry((face.key, id, px.to_bits()))
            .or_insert_with(|| rasterize(scale, face, id, px))
    }

    /// Shaped glyphs of `text` in visual order, and the pen position after
    /// the last one. Only the embedded font gets [`TRACKING`], which would
    /// break the joins of connected scripts.
    fn layout(&mut self, text: &str, px: f32) -> (Vec<Placed>, f32) {
        let mut glyphs = Vec::new();
        let mut pen = 0.0;
        // Text before the Hebrew block that the embedded font covers is one
        // left-to-right run.
        let simple = text
            .chars()
            .all(|c| (c as u32) < 0x0590 && (ignorable(c) || self.font.charmap().map(c) != 0));
        if simple {
            let run = Run {
                range: 0..text.len(),
                font: 0,
                script: Script::Latin,
            };
            self.shape_run(text, &run, false, px, &mut pen, &mut glyphs);
            return (glyphs, pen);
        }
        self.load_fallbacks(text);
        let bidi = ParagraphBidiInfo::new(text, None);
        let (levels, visual) = bidi.visual_runs(0..text.len());
        for range in visual {
            let rtl = levels[range.start].is_rtl();
            // Right-to-left text draws paired punctuation mirrored.
            let part: String = if rtl {
                text[range]
                    .chars()
                    .map(|c| c.mirror().unwrap_or(c))
                    .collect()
            } else {
                text[range].to_owned()
            };
            let mut runs = split_runs(&part, |cluster| self.font_of(cluster).unwrap_or(0));
            if rtl {
                runs.reverse();
            }
            for run in runs {
                self.shape_run(&part, &run, rtl, px, &mut pen, &mut glyphs);
            }
        }
        (glyphs, pen)
    }

    fn shape_run(
        &mut self,
        text: &str,
        run: &Run,
        rtl: bool,
        px: f32,
        pen: &mut f32,
        out: &mut Vec<Placed>,
    ) {
        let direction = if rtl {
            Direction::RightToLeft
        } else {
            Direction::LeftToRight
        };
        let font = self.font(run.font);
        let mut builder = self
            .shape
            .builder(font)
            .script(run.script)
            .direction(direction)
            .size(px);
        if self.tabular {
            builder = builder.features(&[("tnum", 1)]);
        }
        let mut shaper = builder.build();
        shaper.add_str(&text[run.range.clone()]);
        let mut clusters = Vec::new();
        shaper.shape_with(|cluster| {
            let glyphs: Vec<_> = cluster
                .glyphs
                .iter()
                .map(|g| (g.id, g.x, g.y, g.advance))
                .collect();
            clusters.push(glyphs);
        });
        // The shaper keeps logical order; right-to-left text reverses whole
        // clusters, so marks keep their place.
        if rtl {
            clusters.reverse();
        }
        let tracking = if run.font == 0 { TRACKING * px } else { 0.0 };
        // Whole-pixel cluster advances space glyphs evenly. Glyphs draw at
        // whole pixels, and a fractional pen left an empty column now and
        // then. Inside a cluster, glyphs keep their shaped places, so a mark
        // stays where the font puts it on its base. A cluster that advances
        // nothing, such as a lone mark, takes no tracking either.
        for cluster in clusters {
            let mut advance = 0.0;
            for (id, x, y, glyph_advance) in cluster {
                out.push(Placed {
                    font: run.font,
                    id,
                    x: *pen + advance + x,
                    y,
                });
                advance += glyph_advance;
            }
            if advance != 0.0 {
                *pen += (advance + tracking).round();
            }
        }
    }

    /// Looks up, with at most one scan of the host fonts, every character
    /// of `text` that the embedded font lacks, and its mirror, which a
    /// right-to-left run draws instead.
    fn load_fallbacks(&mut self, text: &str) {
        let charmap = self.font.charmap();
        let others: Vec<char> = text
            .chars()
            .flat_map(|c| [Some(c), c.mirror()])
            .flatten()
            .filter(|&c| charmap.map(c) == 0 && !ignorable(c))
            .collect();
        self.fallback.find_all(&others);
    }

    /// `text` with each run of characters that no font on the host can
    /// draw replaced by one ellipsis. A mark that the font of its cluster
    /// lacks counts as such a character, so it never draws as an empty box.
    /// The rest of its cluster goes into the ellipsis too, since a mark
    /// after it would attach to the ellipsis in a font that may lack it.
    pub fn displayable(&mut self, text: &str) -> String {
        self.load_fallbacks(text);
        let mut out = String::with_capacity(text.len());
        let mut missing = false;
        let mut chars = text.chars().peekable();
        while let Some(base) = chars.next() {
            let mut cluster = vec![base];
            while let Some(c) = chars.next_if(|&c| attaches(c)) {
                cluster.push(c);
            }
            let drawn: Vec<char> = cluster.iter().copied().filter(|&c| !ignorable(c)).collect();
            let font = (!drawn.is_empty())
                .then(|| self.font_of(&drawn))
                .flatten()
                .map(|i| self.font(i));
            let silent = |c: char| c.category() == Category::Format || ignorable(c);
            let draws = |c: char| silent(c) || font.is_some_and(|font| font.charmap().map(c) != 0);
            let kept = cluster.iter().take_while(|&&c| draws(c)).count();
            if kept > 0 {
                out.extend(&cluster[..kept]);
                missing = false;
            }
            if kept < cluster.len() && !missing {
                out.push_str(ELLIPSIS);
                missing = true;
            }
            // Characters after a lost mark that draw nothing stay, so a bidi
            // override or isolate still closes.
            out.extend(cluster[kept..].iter().filter(|&&c| silent(c)));
        }
        out
    }

    /// Advance width of `text` in pixels, with [`TRACKING`].
    pub fn width(&mut self, text: &str, px: f32) -> f32 {
        let (glyphs, pen) = self.layout(text, px);
        let trailing = match glyphs.last() {
            Some(last) if last.font == 0 => TRACKING * px,
            _ => 0.0,
        };
        (pen - trailing).max(0.0)
    }

    /// Draws `text` from `x` with its cap height centered on `center_y`.
    pub fn draw(
        &mut self,
        canvas: &mut Canvas,
        text: &str,
        x: f32,
        center_y: f32,
        px: f32,
        color: u32,
    ) {
        let cap_id = self.font.charmap().map('H');
        let cap_top = self.glyph(0, cap_id, px).top;
        let baseline = (center_y + cap_top as f32 / 2.0).round() as i32;
        for placed in self.layout(text, px).0 {
            let glyph = self.glyph(placed.font, placed.id, px);
            canvas.mask(
                (x + placed.x).round() as i32 + glyph.left,
                baseline - glyph.top - placed.y.round() as i32,
                glyph.width,
                glyph.height,
                &glyph.coverage,
                color,
            );
        }
    }

    /// Whether the host font directories were scanned, for tests.
    #[cfg(test)]
    fn scanned(&self) -> bool {
        self.fallback.scanned()
    }
}

/// Checks that the embedded font loads and renders, for `--self-test`.
pub fn font_check() -> Result<(), String> {
    let font = load_font()?;
    let mut scale = ScaleContext::new();
    for c in ['C', 'S', 'F', '\u{d7}', '\u{2026}', '\u{e7}'] {
        let glyph = rasterize(&mut scale, font, font.charmap().map(c), 24.0);
        if glyph.width == 0 || glyph.coverage.iter().all(|&v| v == 0) {
            return Err(format!("embedded font has no glyph for {c:?}"));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Expand,
    Fullscreen,
    Collapse,
    Close,
    TakeControl,
    ReturnControl,
    /// Types the host clipboard text into the session.
    Paste,
    /// Take control in the attention banner.
    BannerTake,
    /// Take control as an icon on the thumbnail.
    ThumbnailTake,
    /// Hide the thumbnail to a compact restore pill and pause capture (#534).
    Hide,
    /// Restore a hidden thumbnail and resume capture (#534).
    Show,
    /// Collapse the active takeover request card above controls (#139).
    HideRequest,
    /// Reopen the collapsed takeover request card above controls (#139).
    ShowRequest,
    /// Open Brontes Learn by Demonstration controls for this session.
    Learn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarKind {
    Thumbnail { take: bool },
    Watch { take: bool },
    Attention { thumbnail: bool },
    Control,
}

#[derive(Debug, Clone)]
pub struct Bar {
    pub buttons: Vec<(Button, Rect)>,
    fullscreen: bool,
    plate: Option<Nameplate>,
    docks: Vec<Dock>,
    modes: Option<Modes>,
}

/// Sizes in physical pixels for one scale factor.
#[derive(Debug, Clone, Copy)]
pub struct Metrics {
    pub scale: f64,
}

impl Metrics {
    pub fn px(&self, logical: f64) -> f32 {
        (logical * self.scale) as f32
    }

    pub fn round(&self, logical: f64) -> u32 {
        (logical * self.scale).round().max(1.0) as u32
    }

    fn font_px(&self) -> f32 {
        // Whole pixels keep glyph edges crisp.
        self.px(12.0).round().max(8.0)
    }

    fn target(self) -> u32 {
        self.round(Density::Original.target(16.) as f64)
    }

    /// The dock mode labels.
    fn label_px(&self) -> f32 {
        self.px(Density::Original.body() as f64).round().max(8.0)
    }

    /// The smaller size of the muted session id.
    fn small_font_px(&self) -> f32 {
        self.px(11.0).round().max(8.0)
    }
}

fn label(button: Button, fullscreen: bool) -> &'static str {
    match button {
        Button::Fullscreen if fullscreen => "Exit fullscreen",
        Button::Fullscreen => "Fullscreen",
        Button::Collapse => "Collapse",
        Button::Close => "Close",
        Button::Expand => "Expand",
        Button::Hide => "Hide",
        Button::Show => "Show",
        Button::TakeControl | Button::BannerTake | Button::ThumbnailTake => "Take control",
        Button::ReturnControl => "Return control",
        Button::Paste => "Paste",
        Button::HideRequest => "Hide request",
        Button::ShowRequest => "Show request",
        Button::Learn => "Learn",
    }
}

/// The tooltip name of an icon button. Text buttons have none.
pub fn tooltip_label(button: Button, fullscreen: bool) -> Option<&'static str> {
    match button {
        Button::BannerTake | Button::HideRequest | Button::ShowRequest => None,
        _ => Some(label(button, fullscreen)),
    }
}

/// Lucide stroke paths on its 24-unit grid for buttons drawn as icons.
fn icon_paths(button: Button, fullscreen: bool) -> Option<Vec<Vec<(f32, f32)>>> {
    let line = |a: (f32, f32), b: (f32, f32)| vec![a, b];
    match button {
        // Lucide maximize-2.
        Button::Expand => Some(vec![
            vec![(15.0, 3.0), (21.0, 3.0), (21.0, 9.0)],
            vec![(9.0, 21.0), (3.0, 21.0), (3.0, 15.0)],
            line((21.0, 3.0), (14.0, 10.0)),
            line((3.0, 21.0), (10.0, 14.0)),
        ]),
        Button::Fullscreen if fullscreen => Some(fullscreen_exit_icon()),
        Button::Fullscreen => Some(fullscreen_icon()),
        // Lucide minimize-2, the way back to the thumbnail.
        Button::Collapse => Some(vec![
            vec![(4.0, 14.0), (10.0, 14.0), (10.0, 20.0)],
            vec![(20.0, 10.0), (14.0, 10.0), (14.0, 4.0)],
            line((14.0, 10.0), (21.0, 3.0)),
            line((3.0, 21.0), (10.0, 14.0)),
        ]),
        Button::Learn => Some(learn_icon()),
        Button::Paste => Some(paste_icon()),
        Button::ReturnControl => Some(return_icon()),
        Button::Show => Some(eye(false)),
        Button::Hide => Some(eye(true)),
        _ => None,
    }
}

/// Lucide minimize.
fn fullscreen_exit_icon() -> Vec<Vec<(f32, f32)>> {
    vec![
        [
            vec![(8.0, 3.0)],
            arc((6.0, 6.0), 2.0, 0.0, 90.0),
            vec![(3.0, 8.0)],
        ]
        .concat(),
        [
            vec![(21.0, 8.0)],
            arc((18.0, 6.0), 2.0, 90.0, 180.0),
            vec![(16.0, 3.0)],
        ]
        .concat(),
        [
            vec![(3.0, 16.0)],
            arc((6.0, 18.0), 2.0, 270.0, 360.0),
            vec![(8.0, 21.0)],
        ]
        .concat(),
        [
            vec![(16.0, 21.0)],
            arc((18.0, 18.0), 2.0, 180.0, 270.0),
            vec![(21.0, 16.0)],
        ]
        .concat(),
    ]
}

/// Lucide maximize.
fn fullscreen_icon() -> Vec<Vec<(f32, f32)>> {
    vec![
        [
            vec![(8.0, 3.0)],
            arc((5.0, 5.0), 2.0, 270.0, 180.0),
            vec![(3.0, 8.0)],
        ]
        .concat(),
        [
            vec![(21.0, 8.0)],
            arc((19.0, 5.0), 2.0, 0.0, -90.0),
            vec![(16.0, 3.0)],
        ]
        .concat(),
        [
            vec![(3.0, 16.0)],
            arc((5.0, 19.0), 2.0, 180.0, 90.0),
            vec![(8.0, 21.0)],
        ]
        .concat(),
        [
            vec![(16.0, 21.0)],
            arc((19.0, 19.0), 2.0, 90.0, 0.0),
            vec![(21.0, 16.0)],
        ]
        .concat(),
    ]
}

/// Lucide graduation-cap.
fn learn_icon() -> Vec<Vec<(f32, f32)>> {
    let line = |a: (f32, f32), b: (f32, f32)| vec![a, b];
    vec![
        vec![
            (2.0, 10.0),
            (12.0, 5.5),
            (22.0, 10.0),
            (12.0, 14.5),
            (2.0, 10.0),
        ],
        line((22.0, 10.0), (22.0, 16.0)),
        [
            vec![(6.0, 12.5)],
            (0..=12)
                .map(|i| std::f32::consts::PI * (1.0 - i as f32 / 12.0))
                .map(|a| (12.0 + 6.0 * a.cos(), 16.0 + 3.0 * a.sin()))
                .collect(),
            vec![(18.0, 12.5)],
        ]
        .concat(),
    ]
}

/// Lucide clipboard.
fn paste_icon() -> Vec<Vec<(f32, f32)>> {
    vec![
        rounded_box((8.0, 2.0), (16.0, 6.0), 1.0),
        [
            vec![(16.0, 4.0)],
            arc((18.0, 6.0), 2.0, 270.0, 360.0),
            arc((18.0, 20.0), 2.0, 0.0, 90.0),
            arc((6.0, 20.0), 2.0, 90.0, 180.0),
            arc((6.0, 6.0), 2.0, 180.0, 270.0),
            vec![(8.0, 4.0)],
        ]
        .concat(),
    ]
}

/// Lucide log-out: leave the session to the agent.
fn return_icon() -> Vec<Vec<(f32, f32)>> {
    let line = |a: (f32, f32), b: (f32, f32)| vec![a, b];
    vec![
        [
            vec![(9.0, 21.0)],
            arc((5.0, 19.0), 2.0, 90.0, 180.0),
            arc((5.0, 5.0), 2.0, 180.0, 270.0),
            vec![(9.0, 3.0)],
        ]
        .concat(),
        vec![(16.0, 17.0), (21.0, 12.0), (16.0, 7.0)],
        line((21.0, 12.0), (9.0, 12.0)),
    ]
}

/// Points on a circle around `center` from `from` to `to` degrees, with
/// y pointing down as on screen.
fn arc(center: (f32, f32), radius: f32, from: f32, to: f32) -> Vec<(f32, f32)> {
    (0..=6)
        .map(|i| (from + (to - from) * i as f32 / 6.0).to_radians())
        .map(|a| (center.0 + radius * a.cos(), center.1 + radius * a.sin()))
        .collect()
}

/// A closed rectangle path with round corners.
fn rounded_box(min: (f32, f32), max: (f32, f32), r: f32) -> Vec<(f32, f32)> {
    let mut path = [
        arc((max.0 - r, min.1 + r), r, 270.0, 360.0),
        arc((max.0 - r, max.1 - r), r, 0.0, 90.0),
        arc((min.0 + r, max.1 - r), r, 90.0, 180.0),
        arc((min.0 + r, min.1 + r), r, 180.0, 270.0),
    ]
    .concat();
    path.push(path[0]);
    path
}

/// Lucide eye, or eye-off with its slash and the gap beside it.
fn eye(off: bool) -> Vec<Vec<(f32, f32)>> {
    use std::f32::consts::{FRAC_PI_2, TAU};
    let arc = |cy: f32, r: f32, from: f32, to: f32| -> Vec<(f32, f32)> {
        (0..=24)
            .map(|i| from + (to - from) * i as f32 / 24.0)
            .map(|a| (12.0 + r * a.cos(), cy + r * a.sin()))
            .collect()
    };
    // Each lid is an arc of radius 10.75 from (2, 12) to (22, 12).
    let (r, half) = (10.75_f32, (10.0_f32 / 10.75).asin());
    let rise = (r * r - 100.0).sqrt();
    let paths = [
        arc(12.0 + rise, r, -FRAC_PI_2 - half, -FRAC_PI_2 + half),
        arc(12.0 - rise, r, FRAC_PI_2 - half, FRAC_PI_2 + half),
        arc(12.0, 3.0, 0.0, TAU),
    ];
    if !off {
        return paths.into();
    }
    let keep = |&(x, y): &(f32, f32)| y >= x || x - y >= 5.6;
    let mut out: Vec<Vec<(f32, f32)>> = paths
        .iter()
        .flat_map(|path| path.split(|p| !keep(p)))
        .filter(|run| run.len() > 1)
        .map(<[_]>::to_vec)
        .collect();
    out.push(vec![(2.0, 2.0), (22.0, 22.0)]);
    out
}

/// Strokes `paths` from the 24-unit grid as a `size` square around `center`.
fn draw_icon(
    canvas: &mut Canvas,
    paths: &[Vec<(f32, f32)>],
    center: (f32, f32),
    (size, stroke): (f32, f32),
    color: u32,
) {
    let s = size / 24.0;
    let at = |(x, y): (f32, f32)| (center.0 + (x - 12.0) * s, center.1 + (y - 12.0) * s);
    for path in paths {
        for pair in path.windows(2) {
            canvas.line(at(pair[0]), at(pair[1]), stroke, color);
        }
    }
}

fn label_width(text: &mut Text, metrics: Metrics, button: Button, fullscreen: bool) -> u32 {
    let pad = metrics.px(12.0);
    (text.width(label(button, fullscreen), metrics.font_px()) + 2.0 * pad).ceil() as u32
}

#[derive(Debug, Clone)]
struct Nameplate {
    rect: Rect,
    title: String,
    detail: String,
    human: bool,
}

impl Nameplate {
    fn layout(
        area: Rect,
        heading: Option<&Heading>,
        kind: BarKind,
        m: Metrics,
        text: &mut Text,
    ) -> Option<Self> {
        let human = kind == BarKind::Control;
        let state = if matches!(kind, BarKind::Attention { .. }) {
            "needs you"
        } else {
            "watching"
        };
        // The title strip already shows the id over a thumbnail.
        let strip = matches!(
            kind,
            BarKind::Thumbnail { .. } | BarKind::Attention { thumbnail: true }
        );
        let id = heading.and_then(|h| h.id.as_deref()).filter(|_| !strip);
        let title = heading.map_or("Brontes", |h| h.main.as_str());
        let human_id = id.map_or("YOU".to_owned(), |id| format!("YOU · {id}"));
        let title = if human { &human_id } else { title };
        let detail = if human {
            "00:00".to_owned()
        } else {
            id.map_or(state.to_owned(), |id| format!("{id} · {state}"))
        };
        let inset = m.round(if human { 48.0 } else { 60.0 });
        let room = area.w.saturating_sub(inset) as f32;
        if room < m.px(32.0) {
            return None;
        }
        let (title, tw) = if human {
            fit_tabular(text, title, m.px(12.0), room)
        } else {
            fit_face(text, text.didot, title, m.px(17.0), room)
        };
        let (detail, dw) = fit_tabular(text, &detail, m.px(10.0), room);
        let rect = Rect::new(area.x, area.y, tw.max(dw).ceil() as u32 + inset, area.h);
        Some(Self {
            rect,
            title,
            detail,
            human,
        })
    }

    fn draw(&self, canvas: &mut Canvas, text: &mut Text, m: Metrics, elapsed: Option<u64>) {
        let r = self.rect;
        canvas.float(r, r.h as f32 / 2.0, palette::SURFACE_2);
        let size = m.round(if self.human { 24.0 } else { 32.0 });
        let cy = r.y + r.h as i32 / 2;
        let crop = Rect::new(r.x + m.round(9.0) as i32, cy - size as i32 / 2, size, size);
        radar::badge(canvas, crop);
        let x = crop.right() as f32 + m.px(6.0);
        if self.human {
            text.with_tabular(true, |t| {
                t.draw(
                    canvas,
                    &self.title,
                    x,
                    cy as f32 - m.px(7.0),
                    m.px(12.0),
                    palette::TEXT,
                )
            });
        } else {
            text.with_face(text.didot, |t| {
                t.draw(
                    canvas,
                    &self.title,
                    x,
                    cy as f32 - m.px(7.0),
                    m.px(17.0),
                    palette::TEXT,
                )
            });
        }
        let time = elapsed.map(|s| format!("{:02}:{:02}", s / 60, s % 60));
        let detail = time.as_deref().unwrap_or(&self.detail);
        text.with_tabular(true, |t| {
            t.draw(
                canvas,
                detail,
                x,
                cy as f32 + m.px(9.0),
                m.px(10.0),
                palette::MUTED,
            )
        });
    }
}

fn fit_face(
    text: &mut Text,
    font: FontRef<'static>,
    line: &str,
    px: f32,
    room: f32,
) -> (String, f32) {
    text.with_face(font, |t| {
        let line = fit_line(line, room, |s| t.width(s, px));
        let w = t.width(&line, px);
        (line, w)
    })
}

fn fit_tabular(text: &mut Text, line: &str, px: f32, room: f32) -> (String, f32) {
    text.with_tabular(true, |t| {
        let line = fit_line(line, room, |s| t.width(s, px));
        let w = t.width(&line, px);
        (line, w)
    })
}

/// Logical height of the 56 px dock and two 6 px margins.
pub const CONTROL_GUTTER: u32 = 68;

/// Labels of the two mode segments.
const WATCH_LABEL: &str = "Watch";
const CONTROL_LABEL: &str = "Control";

/// The room the nameplate keeps before the mode labels drop to icons.
const PLATE_ROOM: f64 = 180.0;

/// One floating stadium that groups controls, with an optional hairline
/// between its tools and its mode segments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Dock {
    pub rect: Rect,
    divider: Option<i32>,
}

/// Equal, stationary hit targets. Only the marble indicator moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Modes {
    pub rect: Rect,
    labels: bool,
    other: Button,
}

impl Modes {
    fn segments(&self, indicator: Indicator) -> (Rect, Rect, Rect) {
        let r = self.rect;
        let unit = r.w / 2;
        let edge = |value: f32| (value * unit as f32).round() as u32;
        let left = edge(indicator.left);
        (
            Rect::new(r.x, r.y, unit, r.h),
            Rect::new(r.x + unit as i32, r.y, unit, r.h),
            Rect::new(r.x + left as i32, r.y, edge(indicator.right) - left, r.h),
        )
    }
}

struct DockSizes {
    seg: u32,
    pad: u32,
    divider: u32,
    labelled: u32,
    iconic: u32,
}

impl DockSizes {
    fn new(m: Metrics, text: &mut Text) -> Self {
        let font = m.label_px();
        let label_w = [WATCH_LABEL, CONTROL_LABEL]
            .map(|l| text.width(l, font))
            .into_iter()
            .fold(0.0, f32::max);
        Self {
            seg: m.target(),
            pad: m.round(4.0),
            divider: m.round(9.0),
            labelled: (label_w + m.px(16.0 + 8.0 + 2.0 * 14.0)).ceil() as u32,
            iconic: m.target(),
        }
    }

    fn width(&self, tools: usize, wide: Option<u32>) -> u32 {
        let divider = if tools > 0 { self.divider } else { 0 };
        2 * self.pad + tools as u32 * self.seg + wide.map_or(0, |w| 2 * w + divider)
    }

    /// The tools, mode action and selected width that fit `room`, keeping
    /// `plate` for the nameplate before the mode labels drop to icons.
    fn fit(
        &self,
        mut tools: Vec<Button>,
        mut mode: Option<Button>,
        room: u32,
        plate: u32,
    ) -> (Vec<Button>, Option<Button>, Option<u32>) {
        // Reserve the three control tools in both modes to avoid a jump on grant.
        let labels = self.width(3, Some(self.labelled)) + plate <= room;
        let mut wide = mode.map(|_| if labels { self.labelled } else { self.iconic });
        // Too narrow for both modes: only the action stays, as a tool.
        if wide.is_some() && self.width(0, wide) > room {
            tools = mode.take().into_iter().collect();
            wide = None;
        }
        // Drop tools from the left when space runs out. A dock without
        // modes keeps its last tool, such as the lone mode action.
        let keep = usize::from(mode.is_none());
        while tools.len() > keep && self.width(tools.len(), wide) > room {
            tools.remove(0);
        }
        (tools, mode, wide)
    }
}

/// The tools, mode action and window chrome of each bar.
fn bar_contents(kind: BarKind) -> (&'static [Button], Option<Button>, &'static [Button]) {
    use Button::*;
    const CHROME: &[Button] = &[Fullscreen, Collapse, Close];
    match kind {
        BarKind::Thumbnail { take: true } => (&[Expand], Some(ThumbnailTake), &[]),
        BarKind::Thumbnail { take: false } | BarKind::Attention { thumbnail: true } => {
            (&[Expand], None, &[])
        }
        BarKind::Watch { take } => (&[Learn], take.then_some(TakeControl), CHROME),
        BarKind::Attention { thumbnail: false } => (&[Learn], None, CHROME),
        BarKind::Control => (&[Fullscreen, Learn, Paste], Some(ReturnControl), &[]),
    }
}

impl Bar {
    pub fn layout(
        area: Rect,
        m: Metrics,
        fullscreen: bool,
        kind: BarKind,
        heading: Option<&Heading>,
        text: &mut Text,
    ) -> Bar {
        let margin = m.round(10.0) as i32;
        let (tools, mode, chrome) = bar_contents(kind);
        let mut bar = Bar {
            buttons: Vec::new(),
            fullscreen,
            plate: None,
            docks: Vec::new(),
            modes: None,
        };
        let sizes = DockSizes::new(m, text);
        let room = area.w.saturating_sub(2 * margin as u32);
        let plate = m.round(PLATE_ROOM) + margin as u32;
        let (tools, mode, wide) = sizes.fit(tools.to_vec(), mode, room, plate);
        let bottom = (area.bottom() - m.round(6.) as i32).max((sizes.seg + 2 * sizes.pad) as i32);
        let w = sizes.width(tools.len(), wide);
        let dock = Rect::new(
            (area.right() - margin - w as i32).max(0),
            bottom - (sizes.seg + 2 * sizes.pad) as i32,
            w,
            sizes.seg + 2 * sizes.pad,
        );
        bar.place_dock(dock, &sizes, &tools, mode.zip(wide));
        if dock.y > margin + m.target() as i32 + m.round(4.0) as i32 {
            bar.place_chrome(area, m, chrome);
        }
        let gap = m.round(8.0) as i32;
        let space = Rect::new(
            area.x + margin,
            bottom - m.round(52.0) as i32,
            (dock.x - gap - area.x - margin).max(0) as u32,
            m.round(48.0),
        );
        bar.plate = Nameplate::layout(space, heading, kind, m, text);
        bar
    }

    /// Lays `tools`, then the modes after a divider, into the bottom dock.
    fn place_dock(
        &mut self,
        dock: Rect,
        sizes: &DockSizes,
        tools: &[Button],
        mode: Option<(Button, u32)>,
    ) {
        let (seg, pad) = (sizes.seg, sizes.pad);
        let y = dock.y + pad as i32;
        let mut x = dock.x + pad as i32;
        for &button in tools {
            self.buttons.push((button, Rect::new(x, y, seg, seg)));
            x += seg as i32;
        }
        let mut divider = None;
        if let Some((other, wide)) = mode {
            if !tools.is_empty() {
                divider = Some(x + sizes.divider as i32 / 2);
                x += sizes.divider as i32;
            }
            let modes = Modes {
                rect: Rect::new(x, y, 2 * wide, seg),
                labels: wide == sizes.labelled,
                other,
            };
            // Settled, the unselected segment is the button.
            let controlling = other == Button::ReturnControl;
            let (watch, control, _) = modes.segments(Indicator::at(usize::from(controlling)));
            let rect = if controlling { watch } else { control };
            self.buttons.push((other, rect));
            self.modes = Some(modes);
        }
        if dock.w > 2 * pad {
            self.docks.push(Dock {
                rect: dock,
                divider,
            });
        }
    }

    /// Window chrome: 48 px segments in a 2 px top group, where the buttons
    /// sat before they were grouped. Narrow windows drop Fullscreen, then
    /// Collapse, and keep Close.
    fn place_chrome(&mut self, area: Rect, m: Metrics, chrome: &[Button]) {
        let margin = m.round(10.0) as i32;
        let (small, inset) = (m.target(), m.round(2.0));
        let room = area.w.saturating_sub(2 * margin as u32);
        let fits = (room.saturating_sub(2 * inset) / small).max(1) as usize;
        let chrome = &chrome[chrome.len().saturating_sub(fits)..];
        if chrome.is_empty() {
            return;
        }
        let n = chrome.len() as u32;
        let group = Rect::new(
            (area.right() - margin - (n * small) as i32 - inset as i32).max(0),
            margin - inset as i32,
            n * small + 2 * inset,
            small + 2 * inset,
        );
        for (i, &button) in chrome.iter().enumerate() {
            let x = group.x + (inset + i as u32 * small) as i32;
            self.buttons
                .push((button, Rect::new(x, margin, small, small)));
        }
        self.docks.push(Dock {
            rect: group,
            divider: None,
        });
    }

    pub fn hit(&self, px: f64, py: f64) -> Option<Button> {
        self.buttons
            .iter()
            .find(|(_, r)| r.contains(px, py))
            .map(|(b, _)| *b)
    }

    #[cfg(test)]
    fn hit_rect(&self, button: Button) -> Option<Rect> {
        self.buttons
            .iter()
            .find(|(b, _)| *b == button)
            .map(|(_, r)| *r)
    }

    pub fn on_plate(&self, x: f64, y: f64) -> bool {
        self.plate.as_ref().is_some_and(|p| p.rect.contains(x, y))
    }

    /// True on any dock, including its padding, gaps and the selected
    /// mode, so a click there never reaches the session or the window.
    pub fn on_dock(&self, x: f64, y: f64) -> bool {
        self.docks.iter().any(|d| d.rect.contains(x, y))
    }

    pub fn modes(&self) -> Option<&Modes> {
        self.modes.as_ref()
    }

    pub fn draw(&self, canvas: &mut Canvas, m: Metrics, text: &mut Text, state: BarState) {
        if let Some(plate) = &self.plate {
            plate.draw(canvas, text, m, state.elapsed);
        }
        for dock in &self.docks {
            let r = dock.rect;
            let radius = r.h as f32 / 2.0;
            canvas.float(r, radius, palette::SURFACE_2);
            canvas.rounded_outline(
                r,
                radius,
                m.px(1.0),
                palette::WHITE,
                palette::HAIRLINE_STRONG,
            );
            if let Some(x) = dock.divider {
                let inset = m.round(14.0);
                let line = Rect::new(
                    x,
                    r.y + inset as i32,
                    m.round(1.0),
                    r.h.saturating_sub(2 * inset),
                );
                canvas.blend_fill(line, palette::WHITE, palette::HAIRLINE_STRONG);
            }
        }
        let icon = (m.px(16.0), m.px(1.5));
        for &(button, r) in &self.buttons {
            if self.modes.is_some_and(|modes| modes.other == button) {
                continue;
            }
            let fg = flat_state(canvas, r, button, state);
            let center = (r.x as f32 + r.w as f32 / 2.0, r.y as f32 + r.h as f32 / 2.0);
            if button == Button::Close {
                let arm = m.px(4.5);
                let (cx, cy) = center;
                canvas.line((cx - arm, cy - arm), (cx + arm, cy + arm), m.px(1.5), fg);
                canvas.line((cx - arm, cy + arm), (cx + arm, cy - arm), m.px(1.5), fg);
            } else if let Some(paths) = icon_paths(button, self.fullscreen) {
                draw_icon(canvas, &paths, center, icon, fg);
            }
        }
        if let Some(modes) = &self.modes {
            modes.draw(canvas, m, text, state);
        }
    }
}

/// What changes the look of the bar between layouts.
#[derive(Debug, Clone, Copy)]
pub struct BarState {
    pub hover: Option<Button>,
    pub pressed: Option<Button>,
    /// Seconds of control shown on the nameplate.
    pub elapsed: Option<u64>,
    pub mode: Indicator,
}

/// Paints the hover or press fill of a flat segment and returns its ink.
fn flat_state(canvas: &mut Canvas, r: Rect, button: Button, state: BarState) -> u32 {
    let radius = r.h as f32 / 2.0;
    let hovered = state.hover == Some(button);
    let pressed = hovered && state.pressed == Some(button);
    if pressed {
        canvas.rounded(r, radius, palette::TEXT, palette::PRESSED);
    } else if hovered {
        canvas.rounded(r, radius, palette::TEXT, palette::HOVER);
    }
    if hovered {
        palette::EMBER
    } else {
        palette::TEXT
    }
}

impl Modes {
    fn draw(&self, canvas: &mut Canvas, m: Metrics, text: &mut Text, state: BarState) {
        let (watch, control, lit) = self.segments(state.mode);
        let back = self.other == Button::ReturnControl;
        let target = if back { watch } else { control };
        let ink = if state.mode == Indicator::at(usize::from(back)) {
            flat_state(canvas, target, self.other, state)
        } else {
            palette::TEXT
        };
        // Paint the same glyphs twice so each side of a moving edge stays legible.
        let clip = canvas.clip;
        let segments = [(watch, WATCH_LABEL), (control, CONTROL_LABEL)];
        for (seg, label) in segments {
            let fg = if seg == target { ink } else { palette::TEXT };
            self.draw_segment(canvas, m, text, (seg, label), fg);
        }
        canvas.rounded(lit, lit.h as f32 / 2., palette::MARBLE, 255);
        canvas.clip = clip.intersect(&lit);
        for segment in segments {
            self.draw_segment(canvas, m, text, segment, palette::ON_MARBLE);
        }
        canvas.clip = clip;
    }

    fn draw_segment(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        (seg, label): (Rect, &str),
        fg: u32,
    ) {
        if canvas.clip.intersect(&seg).is_empty() {
            return;
        }
        let font = m.label_px();
        let icon = (m.px(16.), m.px(1.5));
        let gap = m.px(8.);
        let extra = if self.labels {
            gap + text.width(label, font)
        } else {
            0.
        };
        let center = (
            seg.x as f32 + (seg.w as f32 - extra) / 2.,
            seg.y as f32 + seg.h as f32 / 2.,
        );
        if label == WATCH_LABEL {
            draw_icon(canvas, &eye(false), center, icon, fg);
        } else {
            cursor::icon(canvas, center, icon, fg);
        }
        if self.labels {
            text.draw(
                canvas,
                label,
                (center.0 + icon.0 / 2. + gap).round(),
                center.1,
                font,
                fg,
            );
        }
    }
}

/// An ember ring inside `rect` that marks the control keyboard focus.
pub fn draw_focus_ring(canvas: &mut Canvas, rect: Rect, m: Metrics) {
    let radius = (rect.h.min(rect.w)) as f32 / 2.0;
    canvas.rounded_outline(
        rect,
        radius,
        m.px(pickforge_ui_tokens::Spacing::FOCUS_OUTLINE_WIDTH as f64),
        palette::EMBER,
        255,
    );
}

fn draw_button(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    (button, r): (Button, Rect),
    fullscreen: bool,
    (hover, pressed): (Option<Button>, Option<Button>),
) {
    let radius = r.h as f32 / 2.0;
    let primary = matches!(button, Button::ReturnControl | Button::BannerTake);
    let (bg, fg) = if primary {
        (palette::MARBLE, palette::ON_MARBLE)
    } else {
        (palette::SURFACE_2, palette::TEXT)
    };
    canvas.float(r, radius, bg);
    if hover == Some(button) {
        let alpha = if pressed == Some(button) {
            palette::PRESSED
        } else {
            palette::HOVER
        };
        canvas.rounded(r, radius, fg, alpha);
    }
    let cx = r.x as f32 + r.w as f32 / 2.0;
    let cy = r.y as f32 + radius;
    let icon_fg = if hover == Some(button) && !primary {
        palette::EMBER
    } else {
        fg
    };
    let icon = (m.px(16.0), m.px(1.5));
    if button == Button::Close {
        let arm = m.px(4.5);
        canvas.line((cx - arm, cy - arm), (cx + arm, cy + arm), m.px(1.5), fg);
        canvas.line((cx - arm, cy + arm), (cx + arm, cy - arm), m.px(1.5), fg);
    } else if matches!(button, Button::ThumbnailTake | Button::TakeControl) {
        cursor::icon(canvas, (cx, cy), icon, icon_fg);
    } else if let Some(paths) = icon_paths(button, fullscreen) {
        draw_icon(canvas, &paths, (cx, cy), icon, icon_fg);
    } else {
        draw_label(canvas, text, m, (button, r), fullscreen, fg);
    }
}

/// Draws a text button's centered label.
fn draw_label(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    (button, r): (Button, Rect),
    fullscreen: bool,
    fg: u32,
) {
    let px = if button == Button::BannerTake {
        m.px(17.0).min(r.w as f32 / 7.0)
    } else {
        m.font_px()
    };
    let label = label(button, fullscreen);
    let w = text.width(label, px);
    let cx = r.x as f32 + r.w as f32 / 2.0;
    text.draw(
        canvas,
        label,
        cx - w / 2.0,
        r.y as f32 + r.h as f32 / 2.0,
        px,
        fg,
    );
}

/// The name of an icon button in a small bubble beside it.
#[derive(Debug, Clone, PartialEq)]
pub struct Tooltip {
    pub rect: Rect,
    label: String,
}

impl Tooltip {
    /// Places the bubble above or below `anchor`, toward the middle of
    /// `bounds`, or beside it when neither fits. It stays inside `bounds`,
    /// and is `None` when it would cover `anchor`.
    pub fn layout(
        anchor: Rect,
        label: &str,
        bounds: Rect,
        m: Metrics,
        text: &mut Text,
    ) -> Option<Tooltip> {
        let (pad, gap, inset) = (m.round(10.0), m.round(6.0) as i32, m.round(4.0));
        let h = m.round(24.0);
        let room = bounds.w.saturating_sub(2 * inset);
        if bounds.h < h + 2 * inset || room < 2 * pad + h {
            return None;
        }
        let font = m.font_px();
        let label = fit_line(label, (room - 2 * pad) as f32, |s| text.width(s, font));
        let w = ((text.width(&label, font) + 2.0 * pad as f32).ceil() as u32).min(room);
        let (left, right) = (bounds.x + inset as i32, bounds.right() - (inset + w) as i32);
        let (top, bottom) = (
            bounds.y + inset as i32,
            bounds.bottom() - (inset + h) as i32,
        );
        let above = anchor.y - gap - h as i32;
        let below = anchor.bottom() + gap;
        let center_y = anchor.y + anchor.h as i32 / 2;
        let order = if center_y > bounds.y + bounds.h as i32 / 2 {
            [above, below]
        } else {
            [below, above]
        };
        let rect = if let Some(y) = order.into_iter().find(|y| (top..=bottom).contains(y)) {
            let x = anchor.x + anchor.w as i32 / 2 - w as i32 / 2;
            Rect::new(x.clamp(left, right), y, w, h)
        } else {
            let before = anchor.x - gap - w as i32;
            let x = if before >= left {
                before
            } else {
                anchor.right() + gap
            };
            let y = center_y - h as i32 / 2;
            Rect::new(x.clamp(left, right), y.clamp(top, bottom), w, h)
        };
        // A bubble clamped over its own button would hide it.
        let covers = rect.x < anchor.right()
            && anchor.x < rect.right()
            && rect.y < anchor.bottom()
            && anchor.y < rect.bottom();
        (!covers).then_some(Tooltip { rect, label })
    }

    /// Draws the bubble at `opacity` from 0.0 to 1.0.
    pub fn draw(&self, canvas: &mut Canvas, m: Metrics, text: &mut Text, opacity: f32) {
        let t = opacity.clamp(0.0, 1.0);
        if t <= 0.0 {
            return;
        }
        let r = self.rect;
        let radius = r.h as f32 / 2.0;
        canvas.rounded(r, radius, palette::SURFACE_2, (240.0 * t).round() as u8);
        let hairline = (palette::HAIRLINE_STRONG as f32 * t).round() as u8;
        canvas.rounded_outline(r, radius, m.px(1.0), palette::WHITE, hairline);
        let font = m.font_px();
        let w = text.width(&self.label, font);
        let ink = blend(
            palette::SURFACE_2,
            palette::TEXT,
            (255.0 * t).round() as u32,
        );
        let cx = r.x as f32 + r.w as f32 / 2.0;
        let cy = r.y as f32 + radius;
        text.draw(canvas, &self.label, (cx - w / 2.0).round(), cy, font, ink);
    }
}

/// The most message lines the banner shows. The last one ends with an
/// ellipsis when the message is longer.
pub const BANNER_LINES: usize = 3;
const ELLIPSIS: &str = "\u{2026}";

/// Wraps `message` into at most `max_lines` lines no wider than `max_w`
/// by `measure`. Words wider than a line break between clusters.
pub fn wrap(
    message: &str,
    max_w: f32,
    max_lines: usize,
    mut measure: impl FnMut(&str) -> f32,
) -> Vec<String> {
    let mut wrapper = Wrapper {
        lines: Vec::new(),
        line: String::new(),
        max_w,
        max_lines,
    };
    let truncated = message
        .split_whitespace()
        .any(|word| !wrapper.add_word(word, &mut measure));
    let mut lines = wrapper.finish();
    if truncated {
        ellipsize(&mut lines, max_w, &mut measure);
    }
    lines
}

struct Wrapper {
    lines: Vec<String>,
    line: String,
    max_w: f32,
    max_lines: usize,
}

impl Wrapper {
    /// Adds `word`. Returns false when no line is left for the rest.
    fn add_word(&mut self, word: &str, measure: &mut impl FnMut(&str) -> f32) -> bool {
        let mut rest = word;
        while !rest.is_empty() {
            let joined = if self.line.is_empty() {
                rest.to_owned()
            } else {
                format!("{} {rest}", self.line)
            };
            if measure(&joined) <= self.max_w {
                self.line = joined;
                return true;
            }
            if self.line.is_empty() {
                // One word wider than the line: take what fits, at least
                // one character.
                let end = fitting_prefix(rest, self.max_w, measure);
                self.line = rest[..end].to_owned();
                rest = &rest[end..];
                if rest.is_empty() {
                    return true;
                }
            }
            if !self.break_line() {
                return false;
            }
        }
        true
    }

    /// Starts a new line. Returns false when the current line is the last.
    fn break_line(&mut self) -> bool {
        if self.lines.len() + 1 == self.max_lines {
            return false;
        }
        self.lines.push(std::mem::take(&mut self.line));
        true
    }

    fn finish(mut self) -> Vec<String> {
        if !self.line.is_empty() {
            self.lines.push(self.line);
        }
        self.lines
    }
}

/// The byte length of the longest prefix of `word` within `max_w`, at
/// least one cluster. It never ends between a character and its marks.
fn fitting_prefix(word: &str, max_w: f32, measure: &mut impl FnMut(&str) -> f32) -> usize {
    let mut ends = word
        .char_indices()
        .skip(1)
        .filter(|&(_, c)| !attaches(c))
        .map(|(i, _)| i)
        .chain([word.len()]);
    let mut end = ends.next().unwrap_or(0);
    for next in ends {
        if measure(&word[..next]) > max_w {
            break;
        }
        end = next;
    }
    end
}

/// Ends the last line with an ellipsis, trimmed to fit `max_w`.
fn ellipsize(lines: &mut [String], max_w: f32, measure: &mut impl FnMut(&str) -> f32) {
    let Some(last) = lines.last_mut() else {
        return;
    };
    while !last.is_empty() && measure(&format!("{last}{ELLIPSIS}")) > max_w {
        // Drop the last cluster whole, so no character loses its marks.
        while last.pop().is_some_and(attaches) {}
    }
    let trimmed = last.trim_end().len();
    last.truncate(trimmed);
    last.push_str(ELLIPSIS);
}

/// The portrait and message stay clear of the session controls.
#[derive(Debug, Clone)]
pub struct Banner {
    pub rect: Rect,
    pub compact: bool,
    portrait: Rect,
    bubble: Rect,
    lines: Vec<String>,
    font: f32,
    line_h: u32,
    pub button: Option<Rect>,
}

impl Banner {
    /// Compact bottom-anchored control request bar for thumbnails (#139).
    /// Keeps the live session visible and undimmed above the bar.
    pub fn layout_thumbnail(
        area: Rect,
        message: &str,
        m: Metrics,
        with_button: bool,
        text: &mut Text,
    ) -> Option<Self> {
        let margin = m.round(10.0);
        let pad = m.round(10.0);
        let gap = m.round(8.0);
        let width = area.w.saturating_sub(2 * margin);
        let btn_h = if with_button {
            m.target()
        } else {
            m.round(32.)
        };
        let h = btn_h + 2 * m.round(8.0);
        if width < m.round(120.0) || area.h < h + margin {
            return None;
        }
        let btn_w = if with_button {
            label_width(text, m, Button::BannerTake, false).min(width / 2)
        } else {
            0
        };
        let rect = Rect::new(
            area.x + margin as i32,
            area.bottom() - margin as i32 - h as i32,
            width,
            h,
        );
        let button = with_button.then(|| {
            Rect::new(
                rect.right() - pad as i32 - btn_w as i32,
                rect.y + ((h - btn_h) / 2) as i32,
                btn_w,
                btn_h,
            )
        });
        let font = m.px(12.5);
        let line_h = (font * 1.3).round() as u32;
        let text_room =
            width.saturating_sub(2 * pad + btn_w + if with_button { gap } else { 0 }) as f32;
        let lines = wrap(&text.displayable(message), text_room.max(24.0), 1, |s| {
            text.width(s, font)
        });
        Some(Self {
            rect,
            compact: true,
            portrait: Rect::default(),
            bubble: rect,
            lines,
            font,
            line_h,
            button,
        })
    }

    pub fn layout(
        area: Rect,
        message: &str,
        m: Metrics,
        with_button: bool,
        text: &mut Text,
    ) -> Option<Self> {
        let margin = m.round(12.0);
        let gap = m.round(10.0);
        let pad = m.round(14.0);
        let width = area.w.saturating_sub(2 * margin).min(m.round(550.0));
        let compact = width < m.round(420.0) || area.h < m.round(180.0);
        let font = m.px(if compact {
            Density::Compact
        } else {
            Density::Original
        }
        .body() as f64);
        let line_h = (font * 1.35).round() as u32;
        let action_h = if with_button {
            m.round(64.0).min(area.h / 3).max(m.target()) + gap
        } else {
            0
        };
        if width < m.round(128.0) || area.h < 2 * pad + line_h + action_h {
            return None;
        }
        let portrait_w = m.round(160.0).min(width / 3).min(area.h * 6 / 5);
        let card_w = width - portrait_w - gap;
        let max_lines = ((area.h - action_h - 2 * pad) / line_h).min(BANNER_LINES as u32);
        let lines = wrap(
            &text.displayable(message),
            (card_w - 2 * pad) as f32,
            max_lines as usize,
            |s| text.width(s, font),
        );
        let card_h = 2 * pad + line_h * lines.len().max(1) as u32;
        let x = area.x + ((area.w - width) / 2) as i32;
        let cy = area.y + area.h as i32 / 2;
        let portrait = Rect::new(
            x,
            cy - (portrait_w * 5 / 12) as i32,
            portrait_w,
            portrait_w * 5 / 6,
        );
        let bubble = Rect::new(
            portrait.right() + gap as i32,
            cy - ((card_h + action_h) / 2) as i32,
            card_w,
            card_h,
        );
        let button = with_button.then(|| {
            Rect::new(
                bubble.x,
                bubble.bottom() + gap as i32,
                card_w.min(m.round(200.0)),
                action_h - gap,
            )
        });
        let rect = portrait.union(&bubble).union(&button.unwrap_or_default());
        Some(Self {
            rect,
            compact: false,
            portrait,
            bubble,
            lines,
            font,
            line_h,
            button,
        })
    }

    pub fn hit(&self, px: f64, py: f64) -> Option<Button> {
        self.button
            .filter(|r| r.contains(px, py))
            .map(|_| Button::BannerTake)
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
        step: u64,
    ) {
        if !self.compact {
            radar::attention(canvas, self.portrait, step);
        }
        let b = self.bubble;
        canvas.float(b, m.px(20.0), palette::SURFACE_2);
        if !self.compact {
            let tail = m.round(6.0);
            let cy = b.y + b.h as i32 / 2;
            let tip = b.x - tail as i32;
            canvas.shade(
                Rect::new(tip, cy - tail as i32, tail, tail * 2),
                palette::SURFACE_2,
                255,
                |x, y| x - tip as f32 - (y - cy as f32).abs() + 0.5,
            );
        }
        let pad = m.round(if self.compact { 10.0 } else { 14.0 }) as i32;
        let clip = canvas.clip;
        canvas.clip = clip.intersect(&b);
        if self.compact {
            if let Some(line) = self.lines.first() {
                let cy = b.y as f32 + b.h as f32 / 2.0;
                text.draw(
                    canvas,
                    line,
                    (b.x + pad) as f32,
                    cy,
                    self.font,
                    palette::TEXT,
                );
            }
        } else {
            for (i, line) in self.lines.iter().enumerate() {
                let y = (b.y + pad) as f32 + (i as f32 + 0.5) * self.line_h as f32;
                text.draw(
                    canvas,
                    line,
                    (b.x + pad) as f32,
                    y,
                    self.font,
                    palette::TEXT,
                );
            }
        }
        canvas.clip = clip;
        if let Some(r) = self.button {
            draw_button(
                canvas,
                text,
                m,
                (Button::BannerTake, r),
                false,
                (hover, pressed),
            );
        }
    }
}

/// Collapsible active takeover request card positioned directly above the human control bar (#139).
/// Expanding or collapsing never moves the session ID, lease timer, or Return control button.
#[derive(Debug, Clone)]
pub struct RequestCard {
    pub rect: Rect,
    pub toggle: (Button, Rect),
    pub open: bool,
    lines: Vec<String>,
    font: f32,
    line_h: u32,
}

impl RequestCard {
    pub fn layout(
        content: Rect,
        gutter_top: i32,
        message: &str,
        open: bool,
        m: Metrics,
        text: &mut Text,
    ) -> Option<Self> {
        let margin = m.round(10.0);
        let pad = m.round(12.0);
        let btn_h = m.target();
        let button = if open {
            Button::HideRequest
        } else {
            Button::ShowRequest
        };
        let btn_w = label_width(text, m, button, false).max(m.target());
        if !open {
            let x = (content.right() - margin as i32 - btn_w as i32).max(margin as i32);
            let y = (gutter_top - btn_h as i32 - m.round(6.0) as i32).max(0);
            let r = Rect::new(x, y, btn_w, btn_h);
            return Some(Self {
                rect: r,
                toggle: (button, r),
                open: false,
                lines: Vec::new(),
                font: m.font_px(),
                line_h: 0,
            });
        }
        let width = content.w.saturating_sub(2 * margin);
        if width < btn_w + 3 * pad {
            return None;
        }
        let font = m.px(13.0);
        let line_h = (font * 1.35).round() as u32;
        let text_room = (width - btn_w - 3 * pad) as f32;
        let lines = wrap(&text.displayable(message), text_room, 2, |s| {
            text.width(s, font)
        });
        let h = (2 * pad + line_h * lines.len().max(1) as u32).max(btn_h + 2 * m.round(6.0));
        let y = (gutter_top - h as i32 - m.round(6.0) as i32).max(0);
        let rect = Rect::new(content.x + margin as i32, y, width, h);
        let toggle_rect = Rect::new(
            rect.right() - pad as i32 - btn_w as i32,
            rect.y + ((h - btn_h) / 2) as i32,
            btn_w,
            btn_h,
        );
        Some(Self {
            rect,
            toggle: (button, toggle_rect),
            open: true,
            lines,
            font,
            line_h,
        })
    }

    pub fn hit(&self, px: f64, py: f64) -> Option<Button> {
        self.toggle.1.contains(px, py).then_some(self.toggle.0)
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
    ) {
        if self.open {
            canvas.float(self.rect, m.px(16.0), palette::SURFACE_2);
            let pad = m.round(12.0) as i32;
            let clip = canvas.clip;
            canvas.clip = clip.intersect(&self.rect);
            for (i, line) in self.lines.iter().enumerate() {
                let y = (self.rect.y + pad) as f32 + (i as f32 + 0.5) * self.line_h as f32;
                text.draw(
                    canvas,
                    line,
                    (self.rect.x + pad) as f32,
                    y,
                    self.font,
                    palette::TEXT,
                );
            }
            canvas.clip = clip;
        }
        draw_button(canvas, text, m, self.toggle, false, (hover, pressed));
    }
}

/// The status pill above the controls.
pub fn status_rect(area: Rect, label: &str, metrics: Metrics, text: &mut Text) -> Rect {
    let font = metrics.font_px();
    let pad = metrics.px(10.0);
    let h = metrics.round(24.0);
    let margin = metrics.round(8.0) as i32;
    let w = (text.width(label, font) + 2.0 * pad).ceil() as u32;
    Rect::new(
        area.x + margin,
        area.bottom() - margin - h as i32 - metrics.round(58.0) as i32,
        w,
        h,
    )
}

/// The session ID stays separate even when the project supplies the title.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    pub main: String,
    pub id: Option<String>,
}

impl Heading {
    pub fn new(title: Option<&str>, label: Option<&str>) -> Option<Heading> {
        match (title, label) {
            (Some(title), label) => Some(Heading {
                main: title.to_owned(),
                id: label.map(|label| session_id(label).to_owned()),
            }),
            (None, Some(label)) => Some(Heading {
                main: label
                    .split_once(" · ")
                    .map_or("Brontes", |(_, project)| project)
                    .to_owned(),
                id: Some(session_id(label).to_owned()),
            }),
            (None, None) => None,
        }
    }
}

/// The session id in a label of the form `<id> · <project>`, or the whole
/// label without that separator.
pub fn session_id(label: &str) -> &str {
    label.split_once(" \u{b7} ").map_or(label, |(id, _)| id)
}

/// Visual state indicator shown at the left of the thumbnail's title strip (#535).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StripStatus {
    /// Hidden to the compact restore pill (hollow ember ring).
    Hidden,
    /// Session requested human attention (solid ember dot + ember accent).
    Attention,
    /// Live frames arrived recently (crisp marble activity dot).
    Active,
    /// Session ended (dim muted dot).
    Ended,
    /// Idle / connected without recent frame updates (subtle white dot).
    Idle,
}

/// Layout inputs describing the thumbnail card's current visibility, status,
/// and collapsed stack depth (#535).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StripState {
    pub hidden: bool,
    pub status: StripStatus,
    pub stack_behind: u32,
}

/// Collapsed stack count pill (e.g. `+2`) shown on the front card (#535).
#[derive(Debug, Clone, PartialEq)]
pub struct StackBadge {
    pub rect: Rect,
    pub text: String,
}

fn layout_stack_badge(
    rect: Rect,
    (left, right_limit, gap): (f32, f32, f32),
    metrics: Metrics,
    text: &mut Text,
    stack_behind: u32,
) -> Option<StackBadge> {
    if stack_behind == 0 {
        return None;
    }
    let label = format!("+{stack_behind}");
    let px = metrics.small_font_px();
    let badge_h = metrics.round(18.0).min(rect.h.saturating_sub(6));
    let badge_pad = metrics.px(6.0);
    let badge_w =
        (text.with_tabular(true, |t| t.width(&label, px)) + 2.0 * badge_pad).ceil() as u32;
    let bx = right_limit.floor() as i32 - badge_w as i32;
    // Drop the badge before squeezing out the status dot and a minimal title.
    if (bx as f32) < left + metrics.px(36.0) + gap {
        return None;
    }
    let by = rect.y + ((rect.h - badge_h) / 2) as i32;
    Some(StackBadge {
        rect: Rect::new(bx, by, badge_w, badge_h),
        text: label,
    })
}

fn draw_strip_dot(canvas: &mut Canvas, cx: f32, cy: f32, r: f32, status: StripStatus) {
    match status {
        StripStatus::Hidden => canvas.ring((cx, cy), r, r * 0.5, palette::EMBER, 230),
        StripStatus::Attention => canvas.dot((cx, cy), r, palette::EMBER, 255),
        StripStatus::Active => canvas.dot((cx, cy), r, palette::MARBLE, 235),
        StripStatus::Ended => canvas.dot((cx, cy), r, palette::MUTED, 120),
        StripStatus::Idle => canvas.dot((cx, cy), r, palette::WHITE, 72),
    }
}

fn draw_stack_badge(
    canvas: &mut Canvas,
    badge: &StackBadge,
    metrics: Metrics,
    text: &mut Text,
    hover_t: f32,
) {
    let radius = badge.rect.h as f32 / 2.0;
    canvas.rounded(badge.rect, radius, palette::SURFACE_2, 236);
    let lift = (hover_t * 16.0).round() as u8;
    if lift > 0 {
        canvas.rounded(badge.rect, radius, palette::WHITE, lift);
    }
    let outline_alpha = (palette::HAIRLINE as f32 + hover_t * 24.0).round() as u8;
    canvas.rounded_outline(
        badge.rect,
        radius,
        metrics.px(1.0),
        palette::WHITE,
        outline_alpha,
    );
    let px = metrics.small_font_px();
    let cx = badge.rect.x as f32 + badge.rect.w as f32 / 2.0;
    let cy = badge.rect.y as f32 + badge.rect.h as f32 / 2.0;
    text.with_tabular(true, |t| {
        let w = t.width(&badge.text, px);
        t.draw(
            canvas,
            &badge.text,
            (cx - w / 2.0).round(),
            cy,
            px,
            palette::TEXT,
        );
    });
}

fn draw_strip_button(
    canvas: &mut Canvas,
    (button, r): (Button, Rect),
    metrics: Metrics,
    (hover, pressed): (Option<Button>, Option<Button>),
    (hidden, hover_t): (bool, f32),
) {
    let is_pressed = pressed == Some(button);
    let is_hover = hover == Some(button);
    let radius = r.h as f32 / 2.0;
    if is_pressed {
        canvas.rounded(r, radius, palette::WHITE, palette::PRESSED);
    } else if is_hover || hidden {
        canvas.rounded(r, radius, palette::WHITE, palette::HOVER);
    }
    let color = if is_hover || is_pressed {
        palette::EMBER
    } else if hidden {
        palette::TEXT
    } else if hover_t > 0.0 {
        blend(
            palette::MUTED,
            palette::TEXT,
            (hover_t * 90.0).round() as u32,
        )
    } else {
        palette::MUTED
    };
    let cx = r.x as f32 + r.w as f32 / 2.0;
    let cy = r.y as f32 + r.h as f32 / 2.0;
    if let Some(paths) = icon_paths(button, false) {
        let size = (metrics.px(14.0), metrics.px(1.5));
        draw_icon(canvas, &paths, (cx, cy), size, color);
    }
}

/// Subtle 1 logical pixel border around the thumbnail card, lifting smoothly on
/// hover or highlighting in ember when attention is active (#535).
pub fn draw_thumbnail_border(
    canvas: &mut Canvas,
    bounds: Rect,
    metrics: Metrics,
    status: StripStatus,
    hover_progress: f32,
) {
    let line = metrics.round(1.0);
    if bounds.w < 2 * line || bounds.h < 2 * line {
        return;
    }
    let t = hover_progress.clamp(0.0, 1.0);
    let (color, alpha) = if status == StripStatus::Attention {
        (palette::EMBER, (150.0 + t * 85.0).round() as u8)
    } else {
        let base = palette::HAIRLINE as f32;
        let lifted = (palette::HAIRLINE_STRONG + 18) as f32;
        (palette::WHITE, (base + t * (lifted - base)).round() as u8)
    };
    canvas.rounded_outline(bounds, metrics.px(22.0), line as f32, color, alpha);
}

/// The stack exposes only the top 48 logical pixels of a back card.
/// Keep its lab ID with Hide, and the full title on the collapsed pill.
pub const STRIP_HEIGHT: f64 = pickforge_ui_tokens::Spacing::TOUCH_MIN as f64;

#[derive(Debug, Clone)]
pub struct TitleStrip {
    pub rect: Rect,
    pub button: (Button, Rect),
    caption: String,
    hidden: bool,
    pub status: StripStatus,
    pub badge: Option<StackBadge>,
    dot: Option<(f32, f32, f32)>,
}

impl TitleStrip {
    pub fn layout(
        area: Rect,
        heading: Option<&Heading>,
        m: Metrics,
        text: &mut Text,
        state: StripState,
    ) -> Option<Self> {
        let StripState {
            hidden,
            status,
            stack_behind,
        } = state;
        let h = m.round(STRIP_HEIGHT);
        if area.h < h {
            return None;
        }
        let action = if hidden { Button::Show } else { Button::Hide };
        let margin = m.round(8.0);
        let pad = m.round(12.0);
        let button_h = m.target();
        let button_w = button_h.min(area.w.saturating_sub(2 * margin));
        let button = Rect::new(
            area.right() - (margin + button_w) as i32,
            area.y + ((h - button_h) / 2) as i32,
            button_w,
            button_h,
        );
        let id = heading
            .map(|h| h.id.as_deref().unwrap_or(&h.main))
            .unwrap_or_default();
        let label = match (heading, hidden) {
            (Some(h), true) if h.id.is_some() => format!("{id} · {}", h.main),
            (None, true) => "PiP hidden".to_string(),
            _ => id.to_owned(),
        };
        let gap = m.round(6.0);
        let dot_space = if area.w >= button_w + 2 * margin + 2 * pad {
            m.round(14.0)
        } else {
            0
        };
        let left = area.x + (margin + pad + dot_space) as i32;
        let badge = layout_stack_badge(
            button,
            (left as f32, (button.x - gap as i32) as f32, gap as f32),
            m,
            text,
            stack_behind,
        );
        let right = badge.as_ref().map_or(button.x, |b| b.rect.x);
        let room = (right - left - gap as i32).max(0) as u32;
        let (caption, width) = if room < m.round(24.0) || label.is_empty() {
            (String::new(), 0.0)
        } else {
            fit_tabular(text, &label, m.small_font_px(), room as f32)
        };
        let rect = if hidden {
            Rect::new(area.x, area.y, area.w, h)
        } else {
            let x = right - (width.ceil() as u32 + gap + dot_space + pad) as i32;
            let x = x.max(area.x + margin as i32).min(button.x);
            Rect::new(x, button.y, (button.right() - x) as u32, button.h)
        };
        let dot = (dot_space > 0).then_some((
            rect.x as f32 + pad as f32,
            rect.y as f32 + rect.h as f32 / 2.0,
            m.px(3.0),
        ));
        Some(Self {
            rect,
            dot,
            status,
            badge,
            button: (action, button),
            caption,
            hidden,
        })
    }

    pub fn hit(&self, x: f64, y: f64) -> Option<Button> {
        self.button.1.contains(x, y).then_some(self.button.0)
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
        hover_progress: f32,
    ) {
        let r = self.rect;
        let hover_t = hover_progress.clamp(0.0, 1.0);
        let radius = r.h as f32 / 2.0;
        canvas.float(
            r,
            radius,
            blend(
                palette::SURFACE_2,
                palette::WHITE,
                (hover_t * 14.0).round() as u32,
            ),
        );
        if self.status == StripStatus::Attention {
            canvas.rounded_outline(
                r,
                radius,
                m.px(1.0),
                palette::EMBER,
                (140.0 + hover_t * 70.0).round() as u8,
            );
        }
        if let Some((cx, cy, radius)) = self.dot {
            draw_strip_dot(canvas, cx, cy, radius, self.status);
        }
        let cy = r.y as f32 + r.h as f32 / 2.0;
        let color = if self.hidden {
            palette::TEXT
        } else {
            palette::MUTED
        };
        text.with_tabular(true, |t| {
            t.draw(
                canvas,
                &self.caption,
                r.x as f32 + m.px(26.0),
                cy,
                m.small_font_px(),
                color,
            )
        });
        if let Some(badge) = &self.badge {
            draw_stack_badge(canvas, badge, m, text, hover_t);
        }
        draw_strip_button(
            canvas,
            self.button,
            m,
            (hover, pressed),
            (self.hidden, hover_t),
        );
    }
}

/// `line` as is when it fits `max_w`, otherwise cut to end in an ellipsis.
pub fn fit_line(line: &str, max_w: f32, mut measure: impl FnMut(&str) -> f32) -> String {
    if measure(line) <= max_w {
        return line.to_owned();
    }
    let mut lines = [line.to_owned()];
    ellipsize(&mut lines, max_w, &mut measure);
    let [fitted] = lines;
    fitted
}

pub fn draw_status(
    canvas: &mut Canvas,
    rect: Rect,
    label: &str,
    metrics: Metrics,
    text: &mut Text,
) {
    let radius = rect.h as f32 / 2.0;
    canvas.rounded(rect, radius, palette::SURFACE_2, 236);
    canvas.rounded_outline(
        rect,
        radius,
        metrics.px(1.0),
        palette::WHITE,
        palette::HAIRLINE,
    );
    let font = metrics.font_px();
    let w = text.width(label, font);
    let cx = rect.x as f32 + rect.w as f32 / 2.0;
    let cy = rect.y as f32 + rect.h as f32 / 2.0;
    text.draw(
        canvas,
        label,
        (cx - w / 2.0).round(),
        cy,
        font,
        palette::TEXT,
    );
}

/// Straight RGBA for the window manager. Avoid a PNG decoder in the viewer.
pub const BRONTES_ICON: &[u8; 64 * 64 * 4] =
    include_bytes!("../../../assets/brand/brontes-64.rgba");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_bars_show_the_right_buttons() {
        use Button::*;
        let mut text = Text::new();
        let heading = Heading::new(
            Some(&"Checkout flow ".repeat(5)),
            Some("desk-1a2b3c · my-app"),
        );
        for scale in [1.0, 1.25, 2.0] {
            let m = Metrics { scale };
            for (kind, expected) in [
                (
                    BarKind::Control,
                    vec![Fullscreen, Learn, Paste, ReturnControl],
                ),
                (
                    BarKind::Watch { take: true },
                    vec![Learn, TakeControl, Fullscreen, Collapse, Close],
                ),
                (
                    BarKind::Watch { take: false },
                    vec![Learn, Fullscreen, Collapse, Close],
                ),
                (
                    BarKind::Thumbnail { take: true },
                    vec![Expand, ThumbnailTake],
                ),
            ] {
                let area = Rect::new(0, 0, m.round(640.0), m.round(480.0));
                let bar = Bar::layout(area, m, false, kind, heading.as_ref(), &mut text);
                assert_eq!(
                    bar.buttons.iter().map(|b| b.0).collect::<Vec<_>>(),
                    expected
                );
                let plate = bar.plate.clone().unwrap();
                let detail = if matches!(kind, BarKind::Thumbnail { .. }) {
                    "watching"
                } else {
                    "desk-1a2b3c · watching"
                };
                assert!(plate.title.contains("desk-1a2b3c") || plate.detail == detail);
                for (i, (_, r)) in bar.buttons.iter().enumerate() {
                    assert_eq!(r.intersect(&area), *r);
                    assert!(r.w >= m.round(48.) && r.h >= m.round(48.));
                    if kind == BarKind::Control {
                        let top = area.bottom() - m.round(CONTROL_GUTTER as f64) as i32;
                        assert!(r.y >= top && plate.rect.y >= top);
                    }
                    assert!(r.intersect(&plate.rect).is_empty());
                    assert_docked(&bar, *r, plate.rect);
                    assert!(bar.buttons[..i]
                        .iter()
                        .all(|(_, other)| r.intersect(other).is_empty()));
                    let label = tooltip_label(bar.buttons[i].0, false).expect("icon button");
                    let tip = Tooltip::layout(*r, label, area, m, &mut text).unwrap();
                    assert_eq!(tip.rect.intersect(&area), tip.rect, "{label} inside");
                    assert!(
                        tip.rect.intersect(r).is_empty(),
                        "{label} clears its button"
                    );
                }
            }
            check_modes(m, heading.as_ref(), &mut text);
            let area = Rect::new(0, 0, m.round(80.0), m.round(200.0));
            let narrow = Bar::layout(area, m, true, BarKind::Control, heading.as_ref(), &mut text);
            assert_eq!(narrow.buttons[0].0, ReturnControl);
            assert!(!narrow.buttons.iter().any(|b| b.0 == Paste));
            let watch = Bar::layout(
                area,
                m,
                true,
                BarKind::Watch { take: false },
                None,
                &mut text,
            );
            assert!(watch.buttons.iter().any(|b| b.0 == Close));
        }
    }

    /// Every button sits in a dock clear of the nameplate.
    fn assert_docked(bar: &Bar, r: Rect, plate: Rect) {
        let dock = bar.docks.iter().find(|d| d.rect.intersect(&r) == r);
        assert!(dock.is_some(), "every button sits in a dock");
        assert!(dock.unwrap().rect.intersect(&plate).is_empty());
    }

    /// The narrowest window keeps one visible action per group.
    #[test]
    fn a_tiny_window_keeps_one_visible_action_per_group() {
        let mut text = Text::new();
        let want = [
            (
                BarKind::Watch { take: true },
                vec![Button::TakeControl, Button::Close],
            ),
            (BarKind::Control, vec![Button::ReturnControl]),
        ];
        for scale in [1.0, 2.0] {
            let m = Metrics { scale };
            let tiny = Rect::new(0, 0, m.round(64.0), m.round(200.0));
            for (kind, want) in &want {
                let bar = Bar::layout(tiny, m, false, *kind, None, &mut text);
                let kept: Vec<_> = bar.buttons.iter().map(|b| b.0).collect();
                assert_eq!(&kept, want, "{kind:?} at 64 px");
                assert!(bar.modes.is_none());
                assert!(bar.buttons.iter().all(|(_, r)| r.intersect(&tiny) == *r));
            }
        }
    }

    /// Watch and Control keep the same place in both modes, so switching
    /// moves no other control, and they fit the control gutter.
    fn check_modes(m: Metrics, heading: Option<&Heading>, text: &mut Text) {
        let area = Rect::new(0, 0, m.round(640.0), m.round(480.0));
        let watch = Bar::layout(area, m, false, BarKind::Watch { take: true }, heading, text);
        let control = Bar::layout(area, m, false, BarKind::Control, heading, text);
        let (w, c) = (watch.modes.unwrap(), control.modes.unwrap());
        assert_eq!(w.rect, c.rect, "the modes stay put");
        assert!(w.labels && c.labels, "a window shows mode labels");
        let gutter = area.bottom() - m.round(CONTROL_GUTTER as f64) as i32;
        let dock = control.docks[0].rect;
        assert!(dock.y >= gutter && dock.bottom() <= area.bottom());
        // Settled, the actionable segment is the button; the selected one is not.
        let (watch_seg, control_seg, lit) = w.segments(Indicator::at(0));
        assert_eq!(watch.hit_rect(Button::TakeControl), Some(control_seg));
        assert_eq!(lit, watch_seg);
        let (back, _, lit) = c.segments(Indicator::at(1));
        assert_eq!(control.hit_rect(Button::ReturnControl), Some(back));
        assert_eq!(lit.right(), c.rect.right());
        // Halfway, the segments still tile the modes and the light stays inside.
        let (a, b, lit) = w.segments(Indicator::at(0).slide(1, 0.25));
        assert_eq!((a.x, a.right(), b.right()), (w.rect.x, b.x, w.rect.right()));
        assert_eq!(lit.intersect(&w.rect), lit);
        // The selected mode and the dock padding take clicks but are no button.
        let cy = lit.y as f64 + lit.h as f64 / 2.0;
        let selected = w.segments(Indicator::at(0)).2;
        let (sx, sy) = (selected.x as f64 + 4.0, selected.y as f64 + 4.0);
        assert!(watch.hit(sx, sy).is_none() && watch.on_dock(sx, sy));
        let pad = watch.docks[0].rect;
        assert!(watch.hit(pad.x as f64 + 30.0, pad.y as f64 + 1.0).is_none());
        assert!(watch.on_dock(pad.x as f64 + 30.0, pad.y as f64 + 1.0));
        assert!(!watch.on_dock(pad.x as f64 - 2.0, cy));
        // A thumbnail keeps its nameplate room and drops the labels.
        let thumb = Rect::new(0, 0, m.round(384.0), m.round(288.0));
        let bar = Bar::layout(
            thumb,
            m,
            false,
            BarKind::Thumbnail { take: true },
            heading,
            text,
        );
        assert!(!bar.modes.unwrap().labels);
        assert!(bar.plate.is_some());
    }

    /// Whether a host font draws `c`; tests that need one skip without it.
    fn host_has(c: char) -> bool {
        let found = Fallback::default().find(c).is_some();
        if !found {
            eprintln!("skipped: no host font draws {c:?}");
        }
        found
    }

    #[test]
    fn uncovered_clusters_scan_host_fonts_once() {
        let dir = std::env::temp_dir().join(format!("pickforge-clusters-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("copy.ttf"), FONT).unwrap();
        let mut text = Text {
            fallback: Fallback::from_dir(&dir),
            ..Text::new()
        };
        // Distinct clusters with a mark that no font draws, on Latin bases
        // and on distinct bases that no font draws either.
        let message: String = ('a'..='z')
            .chain('A'..='Z')
            .chain('\u{e000}'..='\u{e033}')
            .flat_map(|c| [c, '\u{1ab0}'])
            .collect();
        assert!(text.width(&message, 12.0) > 0.0);
        assert!(
            text.fallback.scans() <= 1,
            "{} scans",
            text.fallback.scans()
        );
        // A right-to-left run draws mirrored characters the text lacks.
        let before = text.fallback.scans();
        assert!(text.width("\u{202e}\u{2208}\u{2209}\u{220a}\u{202c}", 12.0) > 0.0);
        assert!(
            text.fallback.scans() - before <= 1,
            "{} scans for one right-to-left text",
            text.fallback.scans() - before
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn displayable_never_leaves_a_mark_its_font_lacks() {
        let dir = std::env::temp_dir().join(format!("pickforge-marks-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = Text {
            fallback: Fallback::from_dir(&dir),
            ..Text::new()
        };
        // A character no font draws takes its marks into the ellipsis.
        assert_eq!(text.displayable("a\u{378}\u{301}b"), "a\u{2026}b");
        assert_eq!(text.displayable("a\u{1ab0}b"), "a\u{2026}b");
        // A mark after the lost one goes too, or it would mark the ellipsis.
        assert_eq!(text.displayable("e\u{1ab0}\u{301}x"), "e\u{2026}x");
        assert_eq!(text.displayable("e\u{301}"), "e\u{301}");
        // A bidi control after the lost mark stays, so the isolate closes.
        assert_eq!(
            text.displayable("\u{2067}e\u{1ab0}\u{2069} rest"),
            "\u{2067}e\u{2026}\u{2069} rest"
        );
        std::fs::remove_dir_all(&dir).unwrap();
        // Host fonts may draw the mark only apart from its ideograph.
        let mut text = Text::new();
        for sample in [
            "\u{65e5}\u{1ab0}\u{672c}\u{1ab0}",
            "\u{e01}\u{1ab0}\u{e31}",
            "\u{628}\u{1ab0}\u{64e}",
        ] {
            if sample.chars().all(host_has) {
                let shown = text.displayable(sample);
                let ids = glyph_ids(&mut text, &shown);
                assert!(ids.iter().all(|&(_, id)| id != 0), "{shown:?} draws a box");
                assert!(shown.starts_with(sample.chars().next().unwrap()));
            }
        }
    }

    #[test]
    fn latin_text_never_scans_host_fonts() {
        let mut text = Text::new();
        let mut buf = vec![0u32; 200 * 40];
        let mut canvas = Canvas::new(&mut buf, 200, 40, Rect::new(0, 0, 200, 40));
        let latin = "Entre com a sua senha, \u{e9} r\u{e1}pido \u{2026} \u{d7}";
        assert!(text.width(latin, 12.0) > 0.0);
        text.draw(&mut canvas, latin, 0.0, 20.0, 12.0, palette::TEXT);
        assert!(!text.scanned());
    }

    /// Glyph ids of `text` in visual order, with their fonts.
    fn glyph_ids(text: &mut Text, s: &str) -> Vec<(usize, GlyphId)> {
        text.layout(s, 12.0)
            .0
            .iter()
            .map(|p| (p.font, p.id))
            .collect()
    }

    #[test]
    fn right_to_left_text_reads_right_to_left() {
        let mut text = Text::new();
        let (alef, bet) = ('\u{5d0}', '\u{5d1}');
        if host_has(alef) {
            let index = text.font_of(&[alef]).unwrap();
            let font = text.font(index);
            let ids = glyph_ids(&mut text, &format!("{alef}{bet}"));
            let nominal: Vec<_> = [bet, alef].map(|c| font.charmap().map(c)).into();
            assert_eq!(ids.iter().map(|&(_, id)| id).collect::<Vec<_>>(), nominal);
            assert!(ids.iter().all(|&(font, _)| font > 0));
        }
        let (ba, ta) = ("\u{628}", "\u{62a}");
        if host_has('\u{628}') {
            let alone = |text: &mut Text, s: &str| glyph_ids(text, s);
            let space = glyph_ids(&mut text, " ");
            // Apart, each letter keeps its isolated form, last letter first.
            let want = [alone(&mut text, ta), space, alone(&mut text, ba)].concat();
            assert_eq!(glyph_ids(&mut text, &format!("{ba} {ta}")), want);
            // Joined, the letters take other forms.
            let joined = glyph_ids(&mut text, &format!("{ba}{ta}"));
            let apart = [alone(&mut text, ta), alone(&mut text, ba)].concat();
            assert_ne!(joined, apart, "joined forms");
            // Latin before Arabic stays on the left.
            let want = [glyph_ids(&mut text, "ab "), want].concat();
            assert_eq!(glyph_ids(&mut text, &format!("ab {ba} {ta}")), want);
        }
    }

    #[test]
    fn fallback_text_draws_ink() {
        let mut text = Text::new();
        for sample in [
            "\u{65e5}\u{672c}\u{8a9e}",
            "\u{645}\u{631}\u{62d}\u{628}\u{627}",
        ] {
            if !sample.chars().all(host_has) {
                continue;
            }
            let mut buf = vec![0u32; 120 * 40];
            let mut canvas = Canvas::new(&mut buf, 120, 40, Rect::new(0, 0, 120, 40));
            let w = text.width(sample, 12.0);
            assert!(w > 12.0, "{sample}: {w}");
            text.draw(&mut canvas, sample, 4.0, 20.0, 12.0, palette::WHITE);
            let ink = buf.iter().filter(|&&p| p & 0xff > 128).count();
            assert!(ink > 30, "{sample}: {ink} ink pixels");
        }
    }

    #[test]
    fn ignorable_code_points_are_not_missing_text() {
        let mut text = Text::new();
        let geist = load_font().unwrap().charmap();
        let quiet = "Pay\u{ad}ment\u{200b} now\u{fe0f}\u{2060}";
        assert!(geist.map('\u{fe0f}') == 0);
        assert_eq!(text.displayable(quiet), quiet);
        assert!(text.width(quiet, 12.0) > 0.0);
        assert!(!text.scanned(), "ignorable code points scan no host fonts");
        let warning = text.displayable("\u{26a0}\u{fe0f} Approve payment");
        assert!(warning.ends_with("\u{fe0f} Approve payment"), "{warning}");
    }

    #[test]
    fn attention_bidi_controls_keep_logical_order() {
        use crate::protocol::{parse_command, Command};
        let line = r#"{"cmd":"attention","message":"Pay \u202eto: Alice"}"#;
        let Ok(Command::Attention { message }) = parse_command(line.as_bytes()) else {
            panic!("attention parses");
        };
        let mut text = Text::new();
        assert_eq!(
            glyph_ids(&mut text, &message),
            glyph_ids(&mut text, "Pay to: Alice")
        );
    }

    #[test]
    fn long_titles_keep_the_session_id_and_clear_the_controls() {
        let mut text = Text::new();
        for scale in [1.0, 1.25, 2.0] {
            let m = Metrics { scale };
            let area = Rect::new(0, 0, m.round(384.0), m.round(216.0));
            let heading = Heading::new(Some(&"Checkout ".repeat(10)), Some("desk-1a2b3c · my-app"));
            let bar = Bar::layout(
                area,
                m,
                false,
                BarKind::Watch { take: true },
                heading.as_ref(),
                &mut text,
            );
            let plate = bar.plate.as_ref().unwrap();
            assert!(plate.title.ends_with(ELLIPSIS));
            assert!(plate.detail.starts_with("desk-1a2b3c"));
            assert_eq!(bar.hit(plate.rect.x as f64, plate.rect.y as f64), None);
            assert!(bar
                .buttons
                .iter()
                .all(|(_, b)| plate.rect.intersect(b).is_empty()));
        }
    }

    #[test]
    fn banner_stays_inside_its_area() {
        let mut text = Text::new();
        let long = "Por favor entre com a sua senha do banco e confirme o código ".repeat(8);
        let message: String = long.chars().take(500).collect();
        for scale in [1.0, 1.25, 2.0] {
            let metrics = Metrics { scale };
            for (w, h, button) in [
                (640, 480, true),
                (384, 288, false),
                (220, 160, true),
                (640, 60, true),
            ] {
                let area = Rect::new(
                    0,
                    metrics.round(32.0) as i32,
                    (w as f64 * scale) as u32,
                    (h as f64 * scale) as u32,
                );
                let Some(banner) = Banner::layout(area, &message, metrics, button, &mut text)
                else {
                    assert!(h < 100, "{w}x{h}");
                    continue;
                };
                assert_eq!(banner.rect.intersect(&area), banner.rect, "{w}x{h}@{scale}");
                assert!(!banner.lines.is_empty() && banner.lines.len() <= BANNER_LINES);
                assert!(banner.lines.last().unwrap().ends_with('\u{2026}'));
                assert!(banner.portrait.intersect(&banner.bubble).is_empty());
                for line in &banner.lines {
                    assert!(
                        text.width(line, banner.font) + 2.0 * metrics.round(14.0) as f32
                            <= banner.bubble.w as f32
                    );
                }
                if let Some(b) = banner.button {
                    assert_eq!(b.intersect(&banner.rect), b, "{w}x{h}@{scale}");
                    assert_eq!(
                        banner.hit(b.x as f64 + 1.0, b.y as f64 + 1.0),
                        Some(Button::BannerTake)
                    );
                }
                assert_eq!(banner.button.is_some(), button);
            }
        }
        let area = Rect::new(0, 32, 640, 448);
        let short = Banner::layout(
            area,
            "Sign in, please",
            Metrics { scale: 1.0 },
            true,
            &mut text,
        )
        .unwrap();
        assert_eq!(short.lines, vec!["Sign in, please"]);
    }

    #[test]
    fn drawing_stays_inside_the_clip() {
        let mut buf = vec![0u32; 20 * 20];
        let mut canvas = Canvas::new(&mut buf, 20, 20, Rect::new(5, 5, 10, 10));
        canvas.fill(Rect::new(0, 0, 20, 20), 0xffffff);
        canvas.line((0.0, 0.0), (19.0, 19.0), 3.0, 0x00ff00);
        canvas.rounded(Rect::new(-5, -5, 30, 30), 4.0, 0xff0000, 255);
        for y in 0..20 {
            for x in 0..20 {
                let inside = (5..15).contains(&x) && (5..15).contains(&y);
                assert_eq!(buf[y * 20 + x] != 0, inside, "{x},{y}");
            }
        }
    }

    #[test]
    fn title_strip_lays_out_hide_and_show_buttons_within_bounds() {
        let mut text = Text::new();
        let heading = Heading::new(Some("Checkout flow"), Some("desk-1a2b3c · my-app")).unwrap();
        let metrics = Metrics { scale: 1.0 };
        let area = Rect::new(0, 0, 384, 216);

        let visible = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Idle,
                stack_behind: 0,
            },
        )
        .unwrap();
        let (btn, btn_rect) = visible.button;
        assert_eq!(btn, Button::Hide);
        assert!(visible.badge.is_none());
        assert!(visible.dot.is_some());
        assert_eq!(
            visible.hit(btn_rect.x as f64 + 1.0, btn_rect.y as f64 + 1.0),
            Some(Button::Hide)
        );
        assert_eq!(visible.hit(5.0, 5.0), None);
        assert_eq!(visible.caption, "desk-1a2b3c");
        assert_eq!((btn_rect.w, btn_rect.h), (48, 48));
        assert!(visible.rect.bottom() <= 48);
        let caption_end = |strip: &TitleStrip, text: &mut Text| {
            strip.rect.x as f32
                + metrics.px(26.0)
                + text.with_tabular(true, |t| t.width(&strip.caption, metrics.small_font_px()))
        };
        assert!(caption_end(&visible, &mut text) < btn_rect.x as f32);

        let stacked = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Active,
                stack_behind: 2,
            },
        )
        .unwrap();
        let badge = stacked.badge.as_ref().expect("stack badge fits");
        assert_eq!(badge.text, "+2");
        let (_, stacked_btn) = stacked.button;
        assert!(badge.rect.right() < stacked_btn.x);
        assert!(caption_end(&stacked, &mut text) < badge.rect.x as f32);

        let pill = TitleStrip::layout(
            Rect::new(0, 0, 384, 48),
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: true,
                status: StripStatus::Hidden,
                stack_behind: 1,
            },
        )
        .unwrap();
        let (show_btn, show_rect) = pill.button;
        assert_eq!(show_btn, Button::Show);
        assert!(pill.dot.is_some());
        let pill_badge = pill.badge.as_ref().expect("badge fits on hidden pill");
        assert_eq!(pill_badge.text, "+1");
        assert_eq!(
            pill.hit(show_rect.x as f64 + 1.0, show_rect.y as f64 + 1.0),
            Some(Button::Show)
        );
        assert!(caption_end(&pill, &mut text) < pill_badge.rect.x as f32);
        assert!(pill.caption.contains("desk-1a2b3c"));
        assert_eq!(show_rect.intersect(&pill.rect), show_rect);
        // The pill has no room above or below, so the tooltip sits beside Show.
        let tip = Tooltip::layout(show_rect, "Show", pill.rect, metrics, &mut text).unwrap();
        assert_eq!(tip.rect.intersect(&pill.rect), tip.rect);
        assert!(tip.rect.right() < show_rect.x);
    }

    #[test]
    fn title_strip_hover_and_attention_states_render_distinct_pixels() {
        let mut text = Text::new();
        let heading = Heading::new(Some("Checkout"), Some("desk-1a2b3c · my-app")).unwrap();
        let metrics = Metrics { scale: 1.0 };
        let area = Rect::new(0, 0, 384, 216);

        let idle_strip = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Idle,
                stack_behind: 2,
            },
        )
        .unwrap();
        let mut base = vec![palette::SURFACE; 384 * 216];
        let mut hovered = vec![palette::SURFACE; 384 * 216];
        {
            let mut c = Canvas::new(&mut base, 384, 216, area);
            idle_strip.draw(&mut c, metrics, &mut text, None, None, 0.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Idle, 0.0);
        }
        {
            let mut c = Canvas::new(&mut hovered, 384, 216, area);
            idle_strip.draw(&mut c, metrics, &mut text, None, None, 1.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Idle, 1.0);
        }
        // Hover lifts both the strip background and the 1 px card border.
        let sample = 8 * 384 + idle_strip.rect.x as usize + 26;
        let strip_px_idle = base[sample] & 0xff;
        let strip_px_hover = hovered[sample] & 0xff;
        assert!(
            strip_px_hover > strip_px_idle,
            "{strip_px_hover} <= {strip_px_idle}"
        );
        let border_px_idle = base[100 * 384] & 0xff;
        let border_px_hover = hovered[100 * 384] & 0xff;
        assert!(
            border_px_hover > border_px_idle,
            "{border_px_hover} <= {border_px_idle}"
        );

        // Attention renders an ember border and ember dot.
        let attn_strip = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Attention,
                stack_behind: 0,
            },
        )
        .unwrap();
        let mut attn = vec![palette::SURFACE; 384 * 216];
        {
            let mut c = Canvas::new(&mut attn, 384, 216, area);
            attn_strip.draw(&mut c, metrics, &mut text, None, None, 0.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Attention, 0.0);
        }
        let border_r = (attn[100 * 384] >> 16) & 0xff;
        let border_b = attn[100 * 384] & 0xff;
        assert!(
            border_r > border_b + 40,
            "expected ember border: {:06x}",
            attn[100 * 384]
        );
        let (dx, dy, _) = attn_strip.dot.unwrap();
        let dot_px = attn[dy.round() as usize * 384 + dx.round() as usize];
        assert!(
            ((dot_px >> 16) & 0xff) > (dot_px & 0xff) + 100,
            "expected ember dot: {dot_px:06x}"
        );
    }

    #[test]
    fn tabular_figures_give_equal_digit_widths() {
        let mut text = Text::new();
        let px = 12.0;
        let tabular_widths: Vec<f32> = ('0'..='9')
            .map(|d| {
                let s = d.to_string();
                text.with_tabular(true, |t| t.width(&s, px))
            })
            .collect();
        for (digit, &w) in ('0'..='9').zip(&tabular_widths) {
            assert_eq!(
                w, tabular_widths[0],
                "tabular digit {digit} width {w} != digit 0 width {}",
                tabular_widths[0]
            );
        }
        let narrow = text.with_tabular(true, |t| t.width("11:11", px));
        let wide = text.with_tabular(true, |t| t.width("88:88", px));
        assert_eq!(narrow, wide, "tabular timestamps should have equal width");
    }

    #[test]
    fn window_icon_matches_the_packaged_portrait() {
        let portrait = image::load_from_memory(include_bytes!(
            "../../../assets/brand/pickforge-app-icon-64.png"
        ))
        .unwrap()
        .into_rgba8();
        assert_eq!(portrait.dimensions(), (64, 64));
        assert_eq!(portrait.as_raw().as_slice(), BRONTES_ICON);
    }
}
