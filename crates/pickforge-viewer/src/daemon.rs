//! Persistent per-session Rust X11 daemon (`brontes-viewer --daemon`, #631).
//!
//! Keeps one MIT-SHM + XDamage capture connection and one XTEST + XKB input
//! connection open to the session's Xvfb, serving newline-delimited JSON RPCs
//! over a mode `0600` Unix domain socket. Eliminates per-action `xdotool`,
//! `maim`, `import`, and `xwininfo` process spawns, tracks bounded `128x128`
//! dirty tiles, and provides event-driven `waitStable` / `waitChanged` settle.

use crate::args::{is_own_display, DaemonConfig};
use crate::capture::{Capture, Frame, PROC_INTERVAL};
use crate::geometry::Rect;
use crate::input::Injector;
use crate::keysyms::{codepoint_to_keysym, function_key, named};
use crate::procstat;
use crate::scale::Scaler;
use crate::{EXIT_DISPLAY, EXIT_USAGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use x11rb::protocol::xproto::{self, AtomEnum, ConnectionExt as _, MapState};

/// Edge size in pixels for bounded dirty-tile tracking.
pub const TILE_SIZE: u32 = 128;
const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_SCROLL_STEPS: i32 = 100;
const MAX_DRAG_DURATION_MS: u64 = 10_000;
const MAX_DOUBLE_CLICK_INTERVAL_MS: u64 = 2_000;
const MAX_WAIT_TIMEOUT_MS: u64 = 300_000;
const MAX_STABLE_MS: u64 = 60_000;
const SCROLL_STEP_DELAY: Duration = Duration::from_millis(25);
const ACCEPT_POLL_MS: i32 = 250;

static STOP_SIGNALED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_stop_signal(_sig: libc::c_int) {
    STOP_SIGNALED.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    unsafe {
        libc::signal(
            libc::SIGTERM,
            handle_stop_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            handle_stop_signal as *const () as libc::sighandler_t,
        );
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

/// Bounded `TILE_SIZE x TILE_SIZE` dirty tile tracker over the root display.
#[derive(Debug, Clone)]
pub struct TileGrid {
    width: u32,
    height: u32,
    cols: usize,
    rows: usize,
    dirty: Vec<bool>,
}

impl TileGrid {
    pub fn new(width: u32, height: u32) -> Self {
        let cols = width.div_ceil(TILE_SIZE).max(1) as usize;
        let rows = height.div_ceil(TILE_SIZE).max(1) as usize;
        Self {
            width,
            height,
            cols,
            rows,
            dirty: vec![true; cols * rows],
        }
    }

    pub fn mark_rect(&mut self, rect: Rect) {
        let clamped = rect.intersect(&Rect::new(0, 0, self.width, self.height));
        if clamped.is_empty() {
            return;
        }
        let x0 = (clamped.x as u32 / TILE_SIZE) as usize;
        let y0 = (clamped.y as u32 / TILE_SIZE) as usize;
        let x1 = ((clamped.x as u32 + clamped.w - 1) / TILE_SIZE) as usize;
        let y1 = ((clamped.y as u32 + clamped.h - 1) / TILE_SIZE) as usize;
        for row in y0..=y1.min(self.rows - 1) {
            for col in x0..=x1.min(self.cols - 1) {
                self.dirty[row * self.cols + col] = true;
            }
        }
    }

    pub fn take_dirty_runs(&mut self) -> (Vec<Rect>, usize) {
        let mut count = 0usize;
        let mut runs = Vec::new();
        for row in 0..self.rows {
            let mut col = 0;
            while col < self.cols {
                let idx = row * self.cols + col;
                if !self.dirty[idx] {
                    col += 1;
                    continue;
                }
                let start_col = col;
                while col < self.cols && self.dirty[row * self.cols + col] {
                    self.dirty[row * self.cols + col] = false;
                    count += 1;
                    col += 1;
                }
                let rx = (start_col as u32) * TILE_SIZE;
                let ry = (row as u32) * TILE_SIZE;
                let end_x = ((col as u32) * TILE_SIZE).min(self.width);
                let rh = TILE_SIZE.min(self.height.saturating_sub(ry));
                runs.push(Rect::new(
                    rx as i32,
                    ry as i32,
                    end_x.saturating_sub(rx),
                    rh,
                ));
            }
        }
        (runs, count)
    }

    pub fn dirty_count(&self) -> usize {
        self.dirty.iter().filter(|&&d| d).count()
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Ping,
    Size,
    Windows,
    Digest,
    Screenshot,
    FrameJpeg {
        quality: Option<u8>,
        #[serde(rename = "maxWidth")]
        max_width: Option<u32>,
        #[serde(rename = "sinceDamageSeq")]
        since_damage_seq: Option<u64>,
    },
    ReleaseAll,
    WaitStable {
        #[serde(rename = "stableMs")]
        stable_ms: u64,
        #[serde(rename = "timeoutMs")]
        timeout_ms: u64,
        #[serde(default, rename = "priorQuietMs")]
        prior_quiet_ms: u64,
        #[serde(default, rename = "priorDamageSeq")]
        prior_damage_seq: Option<u64>,
    },
    WaitChanged {
        #[serde(rename = "baselineDigest")]
        baseline_digest: String,
        #[serde(rename = "timeoutMs")]
        timeout_ms: u64,
    },
    Move {
        x: i32,
        y: i32,
    },
    Click {
        x: i32,
        y: i32,
        button: Option<u8>,
    },
    DoubleClick {
        x: i32,
        y: i32,
        button: Option<u8>,
        #[serde(rename = "intervalMs")]
        interval_ms: Option<u64>,
    },
    Scroll {
        #[serde(rename = "deltaX")]
        delta_x: i32,
        #[serde(rename = "deltaY")]
        delta_y: i32,
        x: Option<i32>,
        y: Option<i32>,
    },
    Drag {
        #[serde(rename = "fromX")]
        from_x: i32,
        #[serde(rename = "fromY")]
        from_y: i32,
        #[serde(rename = "toX")]
        to_x: i32,
        #[serde(rename = "toY")]
        to_y: i32,
        button: Option<u8>,
        #[serde(rename = "durationMs")]
        duration_ms: Option<u64>,
    },
    TypeText {
        text: String,
    },
    PressKey {
        key: String,
    },
    Shutdown,
}

#[derive(Debug, Serialize)]
struct WindowEntry {
    id: String,
    name: String,
}

#[derive(Debug, Serialize)]
struct OkResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "usesShm")]
    uses_shm: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "damageSeq")]
    damage_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "dirtyTiles")]
    dirty_tiles: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "tileSize")]
    tile_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "pngBase64")]
    png_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "jpegBase64")]
    jpeg_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "frameWidth")]
    frame_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "frameHeight")]
    frame_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unchanged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    windows: Option<Vec<WindowEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "elapsedMs")]
    elapsed_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    samples: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "damageEvents")]
    damage_events: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "quietMs")]
    quiet_ms: Option<u64>,
}

impl OkResponse {
    fn empty() -> Self {
        Self {
            ok: true,
            width: None,
            height: None,
            uses_shm: None,
            damage_seq: None,
            dirty_tiles: None,
            tile_size: None,
            digest: None,
            png_base64: None,
            jpeg_base64: None,
            frame_width: None,
            frame_height: None,
            unchanged: None,
            windows: None,
            reason: None,
            elapsed_ms: None,
            samples: None,
            damage_events: None,
            quiet_ms: None,
        }
    }
}

#[derive(Debug, Serialize)]
struct ErrResponse {
    ok: bool,
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
}

struct SocketGuard {
    path: PathBuf,
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

struct DaemonState {
    config: DaemonConfig,
    capture: Capture,
    injector: Injector,
    frame: Frame,
    tiles: TileGrid,
    damage_seq: u64,
    fetched_seq: u64,
    cached_digest: Option<(u64, String)>,
    cached_png_b64: Option<(String, String)>,
    cached_jpeg_b64: Option<(u64, u32, u8, u32, u32, String)>,
    jpeg_scaler: Option<Scaler>,
    jpeg_scaled_buf: Vec<u32>,
    net_wm_name_atom: u32,
    should_exit: bool,
}

impl DaemonState {
    fn connect(config: DaemonConfig) -> Result<Self, String> {
        let capture = Capture::connect_daemon(config.display).map_err(|e| e.to_string())?;
        let injector = Injector::connect(config.display).map_err(|e| e.to_string())?;
        let (width, height) = capture.size();
        let net_wm_name_atom = intern_atom(capture.connection(), b"_NET_WM_NAME")?;
        Ok(Self {
            config,
            capture,
            injector,
            frame: Frame::new(width, height),
            tiles: TileGrid::new(width, height),
            damage_seq: 1,
            fetched_seq: 0,
            cached_digest: None,
            cached_png_b64: None,
            cached_jpeg_b64: None,
            jpeg_scaler: None,
            jpeg_scaled_buf: Vec::new(),
            net_wm_name_atom,
            should_exit: false,
        })
    }

    fn xvfb_alive(&self) -> bool {
        procstat::read_start_ticks(self.config.xvfb_pid) == Some(self.config.xvfb_start_ticks)
    }

    fn drain_damage(&mut self) -> Result<u64, String> {
        let rects = self
            .capture
            .drain_damage_rects()
            .map_err(|e| e.to_string())?;
        let count = rects.len() as u64;
        for rect in rects {
            self.tiles.mark_rect(rect);
        }
        if count > 0 {
            self.damage_seq = self.damage_seq.saturating_add(count);
        }
        Ok(count)
    }

    fn sync_frame(&mut self) -> Result<usize, String> {
        self.drain_damage()?;
        if self.fetched_seq == self.damage_seq && self.tiles.dirty_count() == 0 {
            return Ok(0);
        }
        let (runs, dirty_tiles) = self.tiles.take_dirty_runs();
        if !runs.is_empty() {
            // Clear damage once before fetching all dirty tile runs so any draw
            // occurring during a fetch still raises a fresh DamageNotify.
            self.capture.clear_damage().map_err(|e| e.to_string())?;
            for run in runs {
                self.capture
                    .fetch_area_raw(run, &mut self.frame)
                    .map_err(|e| e.to_string())?;
            }
        }
        self.fetched_seq = self.damage_seq;
        Ok(dirty_tiles)
    }

    fn compute_digest(&mut self) -> Result<(String, usize), String> {
        let dirty_tiles = self.sync_frame()?;
        if let Some((seq, ref digest)) = self.cached_digest {
            if seq == self.fetched_seq {
                return Ok((digest.clone(), dirty_tiles));
            }
        }
        let digest = hash_frame_rgb8(&self.frame);
        self.cached_digest = Some((self.fetched_seq, digest.clone()));
        Ok((digest, dirty_tiles))
    }

    fn encode_screenshot(&mut self) -> Result<(String, String, usize), String> {
        let (digest, dirty_tiles) = self.compute_digest()?;
        // A repaint can damage every tile without changing the RGB image.
        if let Some((cached_digest, b64)) = &self.cached_png_b64 {
            if cached_digest == &digest {
                return Ok((digest, b64.clone(), dirty_tiles));
            }
        }
        let png_bytes = encode_frame_png(&self.frame)?;
        let b64 = base64_encode(&png_bytes);
        self.cached_png_b64 = Some((digest.clone(), b64.clone()));
        Ok((digest, b64, dirty_tiles))
    }

    fn encode_frame_jpeg_rpc(
        &mut self,
        quality: Option<u8>,
        max_width: Option<u32>,
        since_damage_seq: Option<u64>,
    ) -> Result<OkResponse, String> {
        let dirty_tiles = self.sync_frame()?;
        let (w, h) = self.capture.size();
        if since_damage_seq == Some(self.damage_seq) && dirty_tiles == 0 {
            let mut res = OkResponse::empty();
            res.width = Some(w);
            res.height = Some(h);
            res.damage_seq = Some(self.damage_seq);
            res.dirty_tiles = Some(0);
            res.unchanged = Some(true);
            return Ok(res);
        }
        let q = quality.unwrap_or(72).clamp(30, 95);
        let (dst_w, dst_h) = target_jpeg_size(w, h, max_width);
        if let Some((seq, cw, cq, fw, fh, ref b64)) = self.cached_jpeg_b64 {
            if seq == self.damage_seq && cw == dst_w && cq == q {
                let mut res = OkResponse::empty();
                res.width = Some(w);
                res.height = Some(h);
                res.frame_width = Some(fw);
                res.frame_height = Some(fh);
                res.damage_seq = Some(self.damage_seq);
                res.dirty_tiles = Some(dirty_tiles);
                res.unchanged = Some(false);
                res.jpeg_base64 = Some(b64.clone());
                return Ok(res);
            }
        }
        let pixels: &[u32] = if dst_w == w && dst_h == h {
            &self.frame.pixels
        } else {
            let needs_scaler = self
                .jpeg_scaler
                .as_ref()
                .map(|s| s.src_size() != (w, h) || s.dst_size() != (dst_w, dst_h))
                .unwrap_or(true);
            if needs_scaler {
                self.jpeg_scaler = Some(Scaler::new(w, h, dst_w, dst_h));
            }
            let len = (dst_w as usize).saturating_mul(dst_h as usize);
            if self.jpeg_scaled_buf.len() != len {
                self.jpeg_scaled_buf.resize(len, 0);
            }
            if let Some(scaler) = self.jpeg_scaler.as_mut() {
                scaler.scale_rows(
                    &self.frame.pixels,
                    w as usize,
                    &mut self.jpeg_scaled_buf,
                    dst_w as usize,
                    0..dst_h,
                );
            }
            &self.jpeg_scaled_buf
        };
        let jpeg_bytes = encode_pixels_jpeg(pixels, dst_w, dst_h, q)?;
        let b64 = base64_encode(&jpeg_bytes);
        self.cached_jpeg_b64 = Some((self.damage_seq, dst_w, q, dst_w, dst_h, b64.clone()));
        let mut res = OkResponse::empty();
        res.width = Some(w);
        res.height = Some(h);
        res.frame_width = Some(dst_w);
        res.frame_height = Some(dst_h);
        res.damage_seq = Some(self.damage_seq);
        res.dirty_tiles = Some(dirty_tiles);
        res.unchanged = Some(false);
        res.jpeg_base64 = Some(b64);
        Ok(res)
    }

    fn with_brief_grant<T>(
        &mut self,
        duration: Duration,
        f: impl FnOnce(&mut Injector) -> Result<T, crate::input::InjectError>,
    ) -> Result<T, String> {
        let until = Instant::now() + duration + Duration::from_secs(5);
        self.injector
            .grant("daemon-rpc", until)
            .map_err(|e| e.to_string())?;
        let res = f(&mut self.injector);
        let _ = self.injector.revoke();
        res.map_err(|e| e.to_string())
    }

    fn check_point(&self, x: i32, y: i32) -> Result<(), String> {
        let (w, h) = self.capture.size();
        if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 {
            return Err(format!("point ({x}, {y}) is outside the {w}x{h} screen"));
        }
        Ok(())
    }

    fn handle_request(
        &mut self,
        req: Request,
        client_fd: libc::c_int,
    ) -> Result<OkResponse, (Option<&'static str>, String)> {
        match req {
            Request::Ping => {
                let _ = self.drain_damage();
                let (w, h) = self.capture.size();
                let mut res = OkResponse::empty();
                res.width = Some(w);
                res.height = Some(h);
                res.uses_shm = Some(self.capture.uses_shm());
                res.damage_seq = Some(self.damage_seq);
                Ok(res)
            }
            Request::Size => {
                let (w, h) = self.capture.size();
                let mut res = OkResponse::empty();
                res.width = Some(w);
                res.height = Some(h);
                Ok(res)
            }
            Request::Windows => {
                let windows = list_visible_windows(
                    self.capture.connection(),
                    self.capture.root(),
                    self.net_wm_name_atom,
                )
                .map_err(|e| (None, e))?;
                let mut res = OkResponse::empty();
                res.windows = Some(windows);
                Ok(res)
            }
            Request::Digest => self.digest_rpc().map_err(|e| (None, e)),
            Request::Screenshot => self.screenshot_rpc().map_err(|e| (None, e)),
            Request::FrameJpeg {
                quality,
                max_width,
                since_damage_seq,
            } => self
                .encode_frame_jpeg_rpc(quality, max_width, since_damage_seq)
                .map_err(|e| (None, e)),
            Request::ReleaseAll => self.release_all_rpc().map_err(|e| (None, e)),
            Request::WaitStable {
                stable_ms,
                timeout_ms,
                prior_quiet_ms,
                prior_damage_seq,
            } => self
                .wait_stable(
                    stable_ms,
                    timeout_ms,
                    prior_quiet_ms,
                    prior_damage_seq,
                    client_fd,
                )
                .map_err(|e| (None, e)),
            Request::WaitChanged {
                baseline_digest,
                timeout_ms,
            } => self
                .wait_changed(&baseline_digest, timeout_ms, client_fd)
                .map_err(|e| (None, e)),
            Request::Move { x, y } => {
                self.check_point(x, y)
                    .map_err(|e| (Some("OUT_OF_BOUNDS"), e))?;
                if client_disconnected(client_fd) {
                    return Err((Some("CANCELLED"), "client disconnected".into()));
                }
                self.with_brief_grant(Duration::from_secs(1), |inj| inj.motion(x, y))
                    .map_err(|e| (None, e))?;
                Ok(OkResponse::empty())
            }
            Request::Click { x, y, button } => {
                let btn = validate_button(button.unwrap_or(1)).map_err(|e| (None, e))?;
                self.check_point(x, y)
                    .map_err(|e| (Some("OUT_OF_BOUNDS"), e))?;
                if client_disconnected(client_fd) {
                    return Err((Some("CANCELLED"), "client disconnected".into()));
                }
                self.with_brief_grant(Duration::from_secs(1), |inj| {
                    inj.motion(x, y)?;
                    inj.button_number(btn, true)?;
                    inj.button_number(btn, false)
                })
                .map_err(|e| (None, e))?;
                Ok(OkResponse::empty())
            }
            Request::DoubleClick {
                x,
                y,
                button,
                interval_ms,
            } => {
                let btn = validate_button(button.unwrap_or(1)).map_err(|e| (None, e))?;
                let interval = interval_ms.unwrap_or(100);
                if interval > MAX_DOUBLE_CLICK_INTERVAL_MS {
                    return Err((
                        None,
                        format!("intervalMs exceeds {MAX_DOUBLE_CLICK_INTERVAL_MS}"),
                    ));
                }
                self.check_point(x, y)
                    .map_err(|e| (Some("OUT_OF_BOUNDS"), e))?;
                if client_disconnected(client_fd) {
                    return Err((Some("CANCELLED"), "client disconnected".into()));
                }
                self.with_brief_grant(Duration::from_millis(interval + 1000), |inj| {
                    inj.motion(x, y)?;
                    inj.button_number(btn, true)?;
                    inj.button_number(btn, false)?;
                    if interval > 0
                        && sleep_watching_client(client_fd, Duration::from_millis(interval))
                    {
                        return Err(crate::input::InjectError::Request("cancelled".into()));
                    }
                    inj.button_number(btn, true)?;
                    inj.button_number(btn, false)
                })
                .map_err(|e| (None, e))?;
                Ok(OkResponse::empty())
            }
            Request::Scroll {
                delta_x,
                delta_y,
                x,
                y,
            } => self
                .handle_scroll(delta_x, delta_y, x, y, client_fd)
                .map_err(|e| (None, e)),
            Request::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                button,
                duration_ms,
            } => {
                let btn = validate_button(button.unwrap_or(1)).map_err(|e| (None, e))?;
                let duration = duration_ms.unwrap_or(300);
                if duration > MAX_DRAG_DURATION_MS {
                    return Err((None, format!("durationMs exceeds {MAX_DRAG_DURATION_MS}")));
                }
                self.check_point(from_x, from_y)
                    .map_err(|e| (Some("OUT_OF_BOUNDS"), e))?;
                self.check_point(to_x, to_y)
                    .map_err(|e| (Some("OUT_OF_BOUNDS"), e))?;
                if client_disconnected(client_fd) {
                    return Err((Some("CANCELLED"), "client disconnected".into()));
                }
                let half = Duration::from_millis(duration / 2);
                self.with_brief_grant(Duration::from_millis(duration + 1000), |inj| {
                    inj.motion(from_x, from_y)?;
                    inj.button_number(btn, true)?;
                    if !half.is_zero() && sleep_watching_client(client_fd, half) {
                        // Release at the origin before moving so a cancelled drag never drops on target.
                        let _ = inj.motion(from_x, from_y);
                        let _ = inj.release_all();
                        return Err(crate::input::InjectError::Request("drag cancelled".into()));
                    }
                    inj.motion(to_x, to_y)?;
                    if !half.is_zero() && sleep_watching_client(client_fd, half) {
                        let _ = inj.motion(from_x, from_y);
                        let _ = inj.release_all();
                        return Err(crate::input::InjectError::Request("drag cancelled".into()));
                    }
                    inj.button_number(btn, false)
                })
                .map_err(|e| (Some("CANCELLED"), e))?;
                Ok(OkResponse::empty())
            }
            Request::TypeText { text } => {
                if text.is_empty() {
                    return Err((Some("PREPARE_FAILED"), "text must not be empty".into()));
                }
                if client_disconnected(client_fd) {
                    return Err((Some("CANCELLED"), "client disconnected".into()));
                }
                self.with_brief_grant(Duration::from_secs(60), |inj| inj.bind_text(&text))
                    .map_err(|e| (Some("PREPARE_FAILED"), e))?;
                self.with_brief_grant(Duration::from_secs(60), |inj| {
                    inj.type_text_cancellable(&text, || client_disconnected(client_fd))
                })
                .map_err(|e| (Some("DISPATCH_FAILED"), e))?;
                Ok(OkResponse::empty())
            }
            Request::PressKey { key } => self.handle_press_key(&key, client_fd),
            Request::Shutdown => {
                self.should_exit = true;
                Ok(OkResponse::empty())
            }
        }
    }

    fn handle_scroll(
        &mut self,
        delta_x: i32,
        delta_y: i32,
        x: Option<i32>,
        y: Option<i32>,
        client_fd: libc::c_int,
    ) -> Result<OkResponse, String> {
        if delta_x == 0 && delta_y == 0 {
            return Err("scroll requires non-zero deltaX or deltaY".into());
        }
        if delta_x.abs() > MAX_SCROLL_STEPS || delta_y.abs() > MAX_SCROLL_STEPS {
            return Err(format!("scroll delta exceeds {MAX_SCROLL_STEPS}"));
        }
        if x.is_some() != y.is_some() {
            return Err("scroll requires both x and y, or neither".into());
        }
        if let (Some(px), Some(py)) = (x, y) {
            self.check_point(px, py)?;
        }
        if client_disconnected(client_fd) {
            return Err("client disconnected".into());
        }
        let steps_total = (delta_x.unsigned_abs() + delta_y.unsigned_abs()) as u64;
        let budget = Duration::from_millis(steps_total * 40 + 1000);
        self.with_brief_grant(budget, |inj| {
            if let (Some(px), Some(py)) = (x, y) {
                inj.motion(px, py)?;
            }
            send_wheel_axis(inj, delta_x, 7, 6, client_fd)?;
            send_wheel_axis(inj, delta_y, 5, 4, client_fd)
        })?;
        Ok(OkResponse::empty())
    }

    fn digest_rpc(&mut self) -> Result<OkResponse, String> {
        let (digest, dirty_tiles) = self.compute_digest()?;
        let (w, h) = self.capture.size();
        let mut res = OkResponse::empty();
        res.width = Some(w);
        res.height = Some(h);
        res.digest = Some(digest);
        res.damage_seq = Some(self.damage_seq);
        res.dirty_tiles = Some(dirty_tiles);
        res.tile_size = Some(TILE_SIZE);
        Ok(res)
    }

    fn screenshot_rpc(&mut self) -> Result<OkResponse, String> {
        let (digest, png_b64, dirty_tiles) = self.encode_screenshot()?;
        let (w, h) = self.capture.size();
        let mut res = OkResponse::empty();
        res.width = Some(w);
        res.height = Some(h);
        res.digest = Some(digest);
        res.png_base64 = Some(png_b64);
        res.damage_seq = Some(self.damage_seq);
        res.dirty_tiles = Some(dirty_tiles);
        res.tile_size = Some(TILE_SIZE);
        Ok(res)
    }

    fn release_all_rpc(&mut self) -> Result<OkResponse, String> {
        self.injector.revoke().map_err(|e| e.to_string())?;
        Ok(OkResponse::empty())
    }

    fn handle_press_key(
        &mut self,
        key: &str,
        client_fd: libc::c_int,
    ) -> Result<OkResponse, (Option<&'static str>, String)> {
        if key.is_empty() || key.contains('\0') {
            return Err((None, "invalid key".into()));
        }
        let Some(chord) = parse_key_chord(key) else {
            return Err((Some("UNSUPPORTED_KEY"), format!("unsupported key: {key}")));
        };
        if client_disconnected(client_fd) {
            return Err((Some("CANCELLED"), "client disconnected".into()));
        }
        self.with_brief_grant(Duration::from_secs(2), |inj| {
            for &modifier in &chord.modifiers {
                inj.key(modifier, true)?;
            }
            match chord.main {
                ChordKey::Sym(sym) => {
                    inj.key(sym, true)?;
                    inj.key(sym, false)?;
                }
                ChordKey::Char(c) => {
                    inj.key_char(c, true)?;
                    inj.key_char(c, false)?;
                }
            }
            for &modifier in chord.modifiers.iter().rev() {
                inj.key(modifier, false)?;
            }
            Ok(())
        })
        .map_err(|e| (None, e))?;
        Ok(OkResponse::empty())
    }

    fn wait_stable(
        &mut self,
        stable_ms: u64,
        timeout_ms: u64,
        prior_quiet_ms: u64,
        prior_damage_seq: Option<u64>,
        client_fd: libc::c_int,
    ) -> Result<OkResponse, String> {
        if stable_ms == 0 || stable_ms > MAX_STABLE_MS {
            return Err(format!("stableMs must be in 1..={MAX_STABLE_MS}"));
        }
        if timeout_ms > MAX_WAIT_TIMEOUT_MS {
            return Err(format!("timeoutMs must be in 0..={MAX_WAIT_TIMEOUT_MS}"));
        }
        let started = Instant::now();
        let deadline = started + Duration::from_millis(timeout_ms);
        let stable_dur = Duration::from_millis(stable_ms);
        self.drain_damage()?;
        self.capture.clear_damage().map_err(|e| e.to_string())?;
        // Carry over prior quiet time only if no damage arrived between chunks.
        let mut carried_quiet = match prior_damage_seq {
            Some(seq) if seq == self.damage_seq => Duration::from_millis(prior_quiet_ms),
            _ => Duration::ZERO,
        };
        let mut last_activity = Instant::now();
        let mut damage_events = 0u64;
        loop {
            let now = Instant::now();
            let quiet = carried_quiet + now.duration_since(last_activity);
            if quiet >= stable_dur {
                let mut res = OkResponse::empty();
                res.reason = Some("stable");
                res.elapsed_ms = Some(started.elapsed().as_millis() as u64);
                res.damage_events = Some(damage_events);
                res.damage_seq = Some(self.damage_seq);
                res.quiet_ms = Some(quiet.as_millis() as u64);
                res.samples = Some(damage_events + 1);
                return Ok(res);
            }
            if now >= deadline {
                let mut res = OkResponse::empty();
                res.reason = Some("timeout");
                res.elapsed_ms = Some(started.elapsed().as_millis() as u64);
                res.damage_events = Some(damage_events);
                res.damage_seq = Some(self.damage_seq);
                res.quiet_ms = Some(quiet.as_millis() as u64);
                res.samples = Some(damage_events + 1);
                return Ok(res);
            }
            let until_stable = stable_dur.saturating_sub(quiet);
            let until_deadline = deadline.saturating_duration_since(now);
            let wait = until_stable
                .min(until_deadline)
                .min(Duration::from_millis(250));
            let ev = poll_x11_or_client_hup(self.capture.x11_fd(), client_fd, wait);
            if ev.client_closed || STOP_SIGNALED.load(Ordering::SeqCst) {
                return Err("client disconnected during waitStable".into());
            }
            if !self.xvfb_alive() {
                self.should_exit = true;
                return Err("Xvfb exited during waitStable".into());
            }
            if ev.x11_readable {
                let count = self.drain_damage()?;
                if count > 0 {
                    damage_events = damage_events.saturating_add(count);
                    carried_quiet = Duration::ZERO;
                    last_activity = Instant::now();
                    self.capture.clear_damage().map_err(|e| e.to_string())?;
                }
            }
        }
    }

    fn wait_changed(
        &mut self,
        baseline_digest: &str,
        timeout_ms: u64,
        client_fd: libc::c_int,
    ) -> Result<OkResponse, String> {
        if timeout_ms > MAX_WAIT_TIMEOUT_MS {
            return Err(format!("timeoutMs must be in 0..={MAX_WAIT_TIMEOUT_MS}"));
        }
        let started = Instant::now();
        let deadline = started + Duration::from_millis(timeout_ms);
        let mut samples = 0u64;
        loop {
            let (digest, _) = self.compute_digest()?;
            samples += 1;
            if digest != baseline_digest {
                let mut res = OkResponse::empty();
                res.reason = Some("changed");
                res.elapsed_ms = Some(started.elapsed().as_millis() as u64);
                res.samples = Some(samples);
                res.digest = Some(digest);
                return Ok(res);
            }
            let now = Instant::now();
            if now >= deadline {
                let mut res = OkResponse::empty();
                res.reason = Some("timeout");
                res.elapsed_ms = Some(started.elapsed().as_millis() as u64);
                res.samples = Some(samples);
                res.digest = Some(digest);
                return Ok(res);
            }
            let wait = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(250));
            let ev = poll_x11_or_client_hup(self.capture.x11_fd(), client_fd, wait);
            if ev.client_closed || STOP_SIGNALED.load(Ordering::SeqCst) {
                return Err("client disconnected during waitChanged".into());
            }
            if !self.xvfb_alive() {
                self.should_exit = true;
                return Err("Xvfb exited during waitChanged".into());
            }
        }
    }
}

fn validate_button(button: u8) -> Result<u8, String> {
    if !(1..=9).contains(&button) {
        return Err(format!("invalid button {button}: expected 1..=9"));
    }
    Ok(button)
}

fn send_wheel_axis(
    inj: &mut Injector,
    delta: i32,
    positive_button: u8,
    negative_button: u8,
    client_fd: libc::c_int,
) -> Result<(), crate::input::InjectError> {
    if delta == 0 {
        return Ok(());
    }
    let button = if delta > 0 {
        positive_button
    } else {
        negative_button
    };
    let steps = delta.unsigned_abs();
    for step in 0..steps {
        if step > 0 && sleep_watching_client(client_fd, SCROLL_STEP_DELAY) {
            return Err(crate::input::InjectError::Request(
                "scroll cancelled".into(),
            ));
        }
        inj.button_number(button, true)?;
        inj.button_number(button, false)?;
    }
    Ok(())
}

fn client_disconnected(client_fd: libc::c_int) -> bool {
    if STOP_SIGNALED.load(Ordering::SeqCst) {
        return true;
    }
    let mut pfd = libc::pollfd {
        fd: client_fd,
        events: libc::POLLHUP | libc::POLLRDHUP,
        revents: 0,
    };
    let rc = unsafe { libc::poll(&mut pfd, 1, 0) };
    rc > 0 && (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLRDHUP)) != 0
}

/// Sleeps up to `duration`, returning `true` immediately if the client socket
/// hangs up (for example when human takeover aborts an in-flight drag).
fn sleep_watching_client(client_fd: libc::c_int, duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if STOP_SIGNALED.load(Ordering::SeqCst) {
            return true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return client_disconnected(client_fd);
        }
        let slice = remaining.min(Duration::from_millis(50));
        let ms = slice.as_millis().clamp(1, i32::MAX as u128) as i32;
        let mut pfd = libc::pollfd {
            fd: client_fd,
            events: libc::POLLHUP | libc::POLLRDHUP,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, ms) };
        if rc > 0 && (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLRDHUP)) != 0 {
            return true;
        }
    }
}

struct KeyChord {
    modifiers: Vec<u32>,
    main: ChordKey,
}

enum ChordKey {
    Sym(u32),
    Char(char),
}

fn parse_key_chord(spec: &str) -> Option<KeyChord> {
    let parts: Vec<&str> = spec.split('+').collect();
    if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let mut modifiers = Vec::new();
    for &part in &parts[..parts.len() - 1] {
        modifiers.push(parse_modifier(part)?);
    }
    let main_token = *parts.last()?;
    let main = parse_main_key(main_token)?;
    Some(KeyChord { modifiers, main })
}

fn parse_modifier(token: &str) -> Option<u32> {
    match token.to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "control_l" => Some(named::CONTROL_L),
        "control_r" => Some(named::CONTROL_R),
        "shift" | "shift_l" => Some(named::SHIFT_L),
        "shift_r" => Some(named::SHIFT_R),
        "alt" | "alt_l" | "mod1" => Some(named::ALT_L),
        "alt_r" => Some(named::ALT_R),
        "super" | "super_l" | "meta" | "mod4" => Some(named::SUPER_L),
        "super_r" => Some(named::SUPER_R),
        _ => None,
    }
}

fn parse_main_key(token: &str) -> Option<ChordKey> {
    if let Some(sym) = parse_named_keysym(token) {
        return Some(ChordKey::Sym(sym));
    }
    let mut chars = token.chars();
    let first = chars.next()?;
    if chars.next().is_none() && !first.is_control() {
        return Some(ChordKey::Char(first));
    }
    None
}

fn parse_named_keysym(token: &str) -> Option<u32> {
    let lower = token.to_ascii_lowercase();
    if let Some(num) = lower.strip_prefix('f').and_then(|s| s.parse::<u8>().ok()) {
        if let Some(sym) = function_key(num) {
            return Some(sym);
        }
    }
    match lower.as_str() {
        "return" | "enter" => Some(named::RETURN),
        "tab" => Some(named::TAB),
        "backspace" => Some(named::BACKSPACE),
        "escape" | "esc" => Some(named::ESCAPE),
        "delete" | "del" => Some(named::DELETE),
        "insert" => Some(named::INSERT),
        "home" => Some(named::HOME),
        "end" => Some(named::END),
        "page_up" | "prior" => Some(named::PAGE_UP),
        "page_down" | "next" => Some(named::PAGE_DOWN),
        "left" => Some(named::LEFT),
        "up" => Some(named::UP),
        "right" => Some(named::RIGHT),
        "down" => Some(named::DOWN),
        "space" => Some(codepoint_to_keysym(' ' as u32)),
        "kp_enter" => Some(0xff8d),
        _ => parse_modifier(token),
    }
}

struct PollResult {
    x11_readable: bool,
    client_closed: bool,
}

fn poll_x11_or_client_hup(
    x11_fd: libc::c_int,
    client_fd: libc::c_int,
    timeout: Duration,
) -> PollResult {
    let mut fds = [
        libc::pollfd {
            fd: x11_fd,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: client_fd,
            events: libc::POLLIN | libc::POLLHUP | libc::POLLRDHUP,
            revents: 0,
        },
    ];
    let ms = timeout.as_millis().clamp(0, i32::MAX as u128) as i32;
    let ms = if ms == 0 && !timeout.is_zero() { 1 } else { ms };
    unsafe {
        libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ms);
    }
    let client_closed = (fds[1].revents & (libc::POLLHUP | libc::POLLERR | libc::POLLRDHUP)) != 0;
    PollResult {
        x11_readable: (fds[0].revents & libc::POLLIN) != 0,
        client_closed,
    }
}

fn intern_atom(conn: &x11rb::rust_connection::RustConnection, name: &[u8]) -> Result<u32, String> {
    conn.intern_atom(false, name)
        .map_err(|e| e.to_string())?
        .reply()
        .map(|r| r.atom)
        .map_err(|e| e.to_string())
}

fn list_visible_windows(
    conn: &x11rb::rust_connection::RustConnection,
    root: xproto::Window,
    net_wm_name_atom: u32,
) -> Result<Vec<WindowEntry>, String> {
    let tree = conn
        .query_tree(root)
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| e.to_string())?;
    // Batch get_window_attributes for all top-level windows in one round trip.
    let attr_cookies: Vec<_> = tree
        .children
        .iter()
        .filter_map(|&win| conn.get_window_attributes(win).ok().map(|c| (win, c)))
        .collect();
    let mut viewable = Vec::new();
    for (win, cookie) in attr_cookies {
        if let Ok(attrs) = cookie.reply() {
            if attrs.map_state == MapState::VIEWABLE {
                viewable.push(win);
            }
        }
    }
    // Batch _NET_WM_NAME and WM_NAME queries for all viewable top-level windows.
    let name_cookies: Vec<_> = viewable
        .iter()
        .map(|&win| {
            let net = conn
                .get_property(false, win, net_wm_name_atom, AtomEnum::ANY, 0, 1024)
                .ok();
            let wm = conn
                .get_property(false, win, AtomEnum::WM_NAME, AtomEnum::ANY, 0, 1024)
                .ok();
            (win, net, wm)
        })
        .collect();
    let mut found = Vec::new();
    for (win, net_cookie, wm_cookie) in name_cookies {
        let net_name = net_cookie
            .and_then(|c| c.reply().ok())
            .filter(|r| !r.value.is_empty())
            .map(|r| String::from_utf8_lossy(&r.value).into_owned());
        let name = net_name.or_else(|| {
            wm_cookie
                .and_then(|c| c.reply().ok())
                .filter(|r| !r.value.is_empty())
                .map(|r| String::from_utf8_lossy(&r.value).into_owned())
        });
        if let Some(name) = name {
            found.push(WindowEntry {
                id: win.to_string(),
                name,
            });
        }
    }
    Ok(found)
}

/// Computes the exact SHA-256 RGB8 digest matching `captureX11RgbDigest` and
/// `pngPixelDigest`: `"<width>x<height>\0"` followed by tightly packed RGB8.
pub fn hash_frame_rgb8(frame: &Frame) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{}x{}\0", frame.width, frame.height).as_bytes());
    let mut chunk = Vec::with_capacity(16_384 * 3);
    for pixels in frame.pixels.chunks(16_384) {
        chunk.clear();
        for &px in pixels {
            chunk.push(((px >> 16) & 0xff) as u8);
            chunk.push(((px >> 8) & 0xff) as u8);
            chunk.push((px & 0xff) as u8);
        }
        hasher.update(&chunk);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn encode_frame_png(frame: &Frame) -> Result<Vec<u8>, String> {
    let mut rgb = Vec::with_capacity(frame.pixels.len() * 3);
    for &px in &frame.pixels {
        rgb.push(((px >> 16) & 0xff) as u8);
        rgb.push(((px >> 8) & 0xff) as u8);
        rgb.push((px & 0xff) as u8);
    }
    let mut out = Vec::with_capacity(frame.pixels.len() / 2);
    {
        let mut encoder = png::Encoder::new(&mut out, frame.width, frame.height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.set_filter(png::Filter::Sub);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(&rgb).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

fn target_jpeg_size(width: u32, height: u32, max_width: Option<u32>) -> (u32, u32) {
    let w = width.max(1);
    let h = height.max(1);
    let Some(limit) = max_width.filter(|&mw| mw > 0 && mw < w) else {
        return (w, h);
    };
    let dst_w = limit.clamp(160.min(w), w);
    let dst_h = (((h as u64 * dst_w as u64) + (w as u64 / 2)) / w as u64).clamp(1, h as u64) as u32;
    (dst_w, dst_h)
}

fn encode_pixels_jpeg(
    pixels: &[u32],
    width: u32,
    height: u32,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let mut rgb = Vec::with_capacity(pixels.len().saturating_mul(3));
    for &px in pixels {
        rgb.push(((px >> 16) & 0xff) as u8);
        rgb.push(((px >> 8) & 0xff) as u8);
        rgb.push((px & 0xff) as u8);
    }
    let mut out = Vec::with_capacity(pixels.len() / 8 + 1024);
    let encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder
        .encode(
            &rgb,
            u16::try_from(width).map_err(|_| "frame width exceeds JPEG limit".to_string())?,
            u16::try_from(height).map_err(|_| "frame height exceeds JPEG limit".to_string())?,
            jpeg_encoder::ColorType::Rgb,
        )
        .map_err(|e| e.to_string())?;
    Ok(out)
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64_TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64_TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn bind_private_socket(socket_path: &Path) -> Result<(UnixListener, SocketGuard), String> {
    let parent = socket_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "socket path has no parent directory".to_string())?;
    let file_name = socket_path
        .file_name()
        .ok_or_else(|| "socket path has no file name".to_string())?;
    if let Ok(meta) = fs::symlink_metadata(socket_path) {
        if !meta.file_type().is_socket() {
            return Err(format!(
                "refusing to overwrite non-socket path {}",
                socket_path.display()
            ));
        }
        fs::remove_file(socket_path).map_err(|e| format!("remove stale socket: {e}"))?;
    }
    // Bind through the parent working directory so deeply nested PICKFORGE_HOME
    // paths never hit Linux's 108-byte sun_path limit.
    env::set_current_dir(parent).map_err(|e| format!("chdir {}: {e}", parent.display()))?;
    unsafe {
        libc::umask(0o077);
    }
    let listener = UnixListener::bind(file_name)
        .map_err(|e| format!("bind {}: {e}", socket_path.display()))?;
    fs::set_permissions(file_name, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod socket: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("nonblocking listener: {e}"))?;
    Ok((
        listener,
        SocketGuard {
            path: PathBuf::from(file_name),
        },
    ))
}

fn handle_client(state: &mut DaemonState, stream: UnixStream) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let client_fd = stream.as_raw_fd();
    let Ok(mut writer) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let bytes = match reader
        .by_ref()
        .take(MAX_REQUEST_BYTES as u64)
        .read_line(&mut line)
    {
        Ok(0) | Err(_) => return,
        Ok(n) => n,
    };
    if bytes >= MAX_REQUEST_BYTES && !line.ends_with('\n') {
        let _ = write_err(&mut writer, Some("TOO_LARGE"), "request exceeds byte limit");
        return;
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let req: Request = match serde_json::from_str(trimmed) {
        Ok(r) => r,
        Err(e) => {
            let _ = write_err(&mut writer, Some("BAD_REQUEST"), &e.to_string());
            return;
        }
    };
    match state.handle_request(req, client_fd) {
        Ok(resp) => {
            let _ = write_json(&mut writer, &resp);
        }
        Err((code, msg)) => {
            let _ = write_err(&mut writer, code, &msg);
        }
    }
}

fn write_json(writer: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    let line = serde_json::to_string(value).unwrap_or_else(|_| "{\"ok\":false}".into());
    writer.write_all(line.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_err(writer: &mut impl Write, code: Option<&'static str>, msg: &str) -> io::Result<()> {
    write_json(
        writer,
        &ErrResponse {
            ok: false,
            error: msg.to_string(),
            code,
        },
    )
}

pub fn run(config: DaemonConfig) -> i32 {
    if is_own_display(env::var("DISPLAY").ok().as_deref(), config.display) {
        eprintln!("pickforge-viewer: refusing to attach daemon to the host display");
        return EXIT_USAGE;
    }
    if procstat::read_start_ticks(config.xvfb_pid) != Some(config.xvfb_start_ticks) {
        eprintln!("pickforge-viewer: Xvfb identity does not match");
        return EXIT_DISPLAY;
    }
    install_signal_handlers();
    let mut state = match DaemonState::connect(config.clone()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("pickforge-viewer: daemon connect failed: {e}");
            return EXIT_DISPLAY;
        }
    };
    let (listener, _guard) = match bind_private_socket(Path::new(&config.socket)) {
        Ok(pair) => pair,
        Err(e) => {
            eprintln!("pickforge-viewer: {e}");
            return EXIT_DISPLAY;
        }
    };
    let mut next_proc = Instant::now() + PROC_INTERVAL;
    while !STOP_SIGNALED.load(Ordering::SeqCst) && !state.should_exit {
        let mut fds = [
            libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: state.capture.x11_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        unsafe {
            libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ACCEPT_POLL_MS);
        }
        if (fds[1].revents & libc::POLLIN) != 0 && state.drain_damage().is_err() {
            break;
        }
        if (fds[0].revents & libc::POLLIN) != 0 {
            while let Ok((stream, _)) = listener.accept() {
                handle_client(&mut state, stream);
                if state.should_exit || STOP_SIGNALED.load(Ordering::SeqCst) {
                    break;
                }
            }
        }
        let now = Instant::now();
        if now >= next_proc {
            if !state.xvfb_alive() {
                break;
            }
            next_proc = now + PROC_INTERVAL;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_grid_tracks_bounded_dirty_runs() {
        let mut grid = TileGrid::new(300, 260);
        // Starts fully dirty so the first capture fetches all 3 rows.
        let (initial, count) = grid.take_dirty_runs();
        assert_eq!(count, 9); // 3x3 tiles of 128x128
        assert_eq!(initial.len(), 3);
        assert_eq!(grid.dirty_count(), 0);

        // Two opposite corners must produce two small tile runs, never a full-screen union.
        grid.mark_rect(Rect::new(10, 10, 20, 20));
        grid.mark_rect(Rect::new(260, 256, 20, 4));
        let (runs, count) = grid.take_dirty_runs();
        assert_eq!(count, 2);
        assert_eq!(
            runs,
            vec![Rect::new(0, 0, 128, 128), Rect::new(256, 256, 44, 4)]
        );
    }

    #[test]
    fn hash_frame_rgb8_matches_wire_format() {
        let mut frame = Frame::new(2, 1);
        frame.pixels[0] = 0x0011_2233;
        frame.pixels[1] = 0x00aa_bbcc;
        let mut expected = Sha256::new();
        expected.update(b"2x1\0");
        expected.update([0x11, 0x22, 0x33, 0xaa, 0xbb, 0xcc]);
        let hex: String = expected
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hash_frame_rgb8(&frame), hex);
    }

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn parses_common_key_chords() {
        let chord = parse_key_chord("ctrl+Shift+c").unwrap();
        assert_eq!(chord.modifiers, vec![named::CONTROL_L, named::SHIFT_L]);
        assert!(matches!(chord.main, ChordKey::Char('c')));
        assert!(parse_key_chord("Return").is_some());
        assert!(parse_key_chord("F12").is_some());
        assert!(parse_key_chord("UnknownFancyKey").is_none());
    }

    #[test]
    fn encodes_jpeg_and_scales_aspect() {
        assert_eq!(target_jpeg_size(1280, 800, Some(640)), (640, 400));
        assert_eq!(target_jpeg_size(1280, 800, Some(2000)), (1280, 800));
        assert_eq!(target_jpeg_size(1280, 800, None), (1280, 800));
        let pixels = vec![0x00ff_7a1a; 16 * 8];
        let bytes = encode_pixels_jpeg(&pixels, 16, 8, 75).unwrap();
        assert!(bytes.len() > 32);
        assert_eq!(&bytes[..2], &[0xff, 0xd8]);
        assert_eq!(&bytes[bytes.len() - 2..], &[0xff, 0xd9]);
    }
}
