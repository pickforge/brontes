//! The window: winit events, softbuffer presentation, modes and the stdio
//! host channel.

use crate::args::{self, Config, Placement};
use crate::capture::{Capture, Control, CursorImage, Shared};
use crate::clipboard::{self, PasteStop, Refusal, Secret};
use crate::control::{Controller, Effect, Note};
use crate::data_device::DataDevice;
use crate::geometry::{self, Rect};
use crate::input::{self, InjectError, Injector};
use crate::keysyms::{self, named};
use crate::protocol::{
    self, Backend, Command, Event, HostMode, Line, LineReader, MobileGestureCmd,
    MobileGestureKindCmd, Mode, StatusCode,
};
use crate::scale::Scaler;
use crate::session_copy;
use crate::ui::{
    self, cursor, palette, Banner, Bar, BarKind, BarState, Button, Canvas, Heading, Metrics,
    RequestCard, StripState, StripStatus, Text, TitleStrip, Tooltip,
};
use crate::{procstat, EXIT_DISPLAY, EXIT_NO_WINDOW_SYSTEM};
use pickforge_cursor::{mark, Material, Shape, Step};
use pickforge_ui_tokens::{controls::Indicator, DurationsMs};
use softbuffer::{Context, Surface};
use std::collections::HashMap;
use std::io;
use std::num::NonZeroU32;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalSize};
use winit::event::{
    ElementState, Ime, KeyEvent, Modifiers, MouseButton, MouseScrollDelta, StartCause, WindowEvent,
};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, KeyLocation, NamedKey, PhysicalKey};
use winit::platform::wayland::{ActiveEventLoopExtWayland, WindowAttributesExtWayland};
use winit::platform::x11::WindowAttributesExtX11;
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::{CursorIcon, Fullscreen, Icon, Window, WindowAttributes, WindowId};
use x11rb::protocol::xproto::{ConnectionExt as _, MapState};
use x11rb::rust_connection::RustConnection;

/// Refresh X11 mapping and iconic state even without window events.
const X11_PAUSE_INTERVAL: Duration = Duration::from_millis(250);
/// A redraw waiting this long for a frame callback means capture pauses.
const HIDDEN_AFTER: Duration = Duration::from_millis(500);
/// After stdin closes, the process exits by this deadline even if the
/// event loop is stuck.
const STDIN_EXIT_DEADLINE: Duration = Duration::from_millis(900);
/// Characters a paste types per turn of the event loop, so a revoke that
/// arrives meanwhile stops it within one step.
const PASTE_STEP: usize = 32;
/// A clipboard read without an answer by then is given up.
const PASTE_READ_LIMIT: Duration = Duration::from_secs(2);
/// Duration of the smooth thumbnail hover highlight transition (#535).
const HOVER_ANIM_DURATION: Duration = Duration::from_millis(140);
/// Frame interval while the hover highlight is animating (~60 fps, #535).
const HOVER_ANIM_FRAME: Duration = Duration::from_millis(16);
/// The redraw interval while only the busy mark turns.
const SPIN_FRAME: Duration = Duration::from_millis(33);
/// The redraw interval of a running mobile gesture and a fading badge.
const ANIM_FRAME: Duration = Duration::from_millis(16);
/// How long a thumbnail's activity dot stays lit after a live frame arrives (#535).
const ACTIVITY_WINDOW: Duration = Duration::from_secs(2);
/// A pointer resting this long on an icon button shows its name.
const TOOLTIP_DELAY: Duration = Duration::from_millis(500);

/// The tooltip of the icon button under the pointer.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Tip {
    /// No icon button, or a click dismissed it until the pointer leaves.
    Off,
    Waiting {
        button: Button,
        due: Instant,
    },
    Shown(Button),
}

/// Eased 0.0..=1.0 transition for thumbnail hover highlight and border (#535).
/// Sleeps completely once settled so idle viewers use zero CPU.
#[derive(Debug, Clone, Copy)]
struct HoverAnim {
    from: f32,
    target: f32,
    value: f32,
    started: Option<Instant>,
    next_frame: Option<Instant>,
}

impl HoverAnim {
    const fn settled(value: f32) -> Self {
        Self {
            from: value,
            target: value,
            value,
            started: None,
            next_frame: None,
        }
    }

    fn set_target(&mut self, target: f32, now: Instant) -> bool {
        let target = target.clamp(0.0, 1.0);
        if (self.target - target).abs() < f32::EPSILON {
            return false;
        }
        self.from = self.value;
        self.target = target;
        self.started = Some(now);
        self.next_frame = Some(now);
        true
    }

    fn snap(&mut self, value: f32) {
        let value = value.clamp(0.0, 1.0);
        self.from = value;
        self.target = value;
        self.value = value;
        self.started = None;
        self.next_frame = None;
    }

    fn tick(&mut self, now: Instant) -> (bool, Option<Instant>) {
        let Some(started) = self.started else {
            return (false, None);
        };
        let elapsed = now.saturating_duration_since(started);
        if elapsed >= HOVER_ANIM_DURATION {
            self.value = self.target;
            self.from = self.target;
            self.started = None;
            self.next_frame = None;
            return (true, None);
        }
        if let Some(due) = self.next_frame {
            if now < due {
                return (false, Some(due));
            }
        }
        let t = elapsed.as_secs_f32() / HOVER_ANIM_DURATION.as_secs_f32();
        let eased = 1.0 - (1.0 - t).powi(3);
        self.value = self.from + (self.target - self.from) * eased;
        let next = (now + HOVER_ANIM_FRAME).min(started + HOVER_ANIM_DURATION);
        self.next_frame = Some(next);
        (true, Some(next))
    }
}

#[derive(Debug)]
enum UserEvent {
    Command(Command),
    StdinClosed,
    Capture,
    /// The clipboard read `id` finished.
    Clipboard {
        id: u64,
        result: Result<Secret, Refusal>,
    },
    /// Type the next part of the paste.
    PasteStep,
    /// An app in the session took the CLIPBOARD.
    SessionCopied(session_copy::Owned),
    /// The copy to the host clipboard finished.
    Copied(Result<(), Refusal>),
}

/// Active animated mobile gesture overlay received over the viewer protocol.
struct ActiveMobileGesture {
    cmd: MobileGestureCmd,
    started: Instant,
    duration: Duration,
    next_frame: Instant,
}

/// A completed agent click. The cursor holds it briefly; its ring runs on.
#[derive(Debug, Clone, Copy)]
struct Click {
    pos: (i32, i32),
    start: Instant,
    held: bool,
}

struct MobileOverlayCtx {
    image: Rect,
    session: (u32, u32),
    now: Instant,
    reduced_motion: bool,
}

fn draw_mobile_overlay(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    active: Option<&ActiveMobileGesture>,
    ctx: MobileOverlayCtx,
) {
    let Some(gesture) = active.and_then(|g| g.to_overlay(ctx.session, ctx.image, ctx.now)) else {
        return;
    };
    crate::ui::mobile_cursor::draw(
        canvas,
        text,
        m,
        ctx.image,
        &gesture,
        crate::ui::mobile_cursor::MobileLook {
            reduced_motion: ctx.reduced_motion,
        },
    );
}

impl ActiveMobileGesture {
    fn progress(&self, now: Instant) -> f32 {
        let elapsed = now.saturating_duration_since(self.started).as_secs_f32();
        let total = self.duration.as_secs_f32().max(0.001);
        (elapsed / total).clamp(0.0, 1.0)
    }

    fn done(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.started) >= self.duration
    }

    fn to_overlay(
        &self,
        session: (u32, u32),
        image: Rect,
        now: Instant,
    ) -> Option<crate::ui::mobile_cursor::MobileGesture> {
        use crate::ui::mobile_cursor::{map_device_point, map_device_rect, MobileGesture};
        let center = map_device_point((self.cmd.x as f32, self.cmd.y as f32), session, image)?;
        let progress = self.progress(now);
        let agent = self.cmd.agent;
        Some(match self.cmd.kind {
            MobileGestureKindCmd::Intent => MobileGesture::Intent {
                center,
                bounds: self
                    .cmd
                    .bounds
                    .and_then(|b| map_device_rect(b, session, image)),
                chip: self.cmd.label.clone(),
                agent,
            },
            MobileGestureKindCmd::Tap => MobileGesture::Tap { center, agent },
            MobileGestureKindCmd::LongPress => MobileGesture::LongPress {
                center,
                progress,
                agent,
            },
            MobileGestureKindCmd::Swipe => {
                let to = map_device_point(
                    (
                        self.cmd.to_x.unwrap_or(self.cmd.x) as f32,
                        self.cmd.to_y.unwrap_or(self.cmd.y) as f32,
                    ),
                    session,
                    image,
                )?;
                MobileGesture::Swipe {
                    from: center,
                    to,
                    progress,
                    agent,
                }
            }
            MobileGestureKindCmd::Pinch => {
                let second = map_device_point(
                    (
                        self.cmd.second_x.unwrap_or(self.cmd.x) as f32,
                        self.cmd.second_y.unwrap_or(self.cmd.y) as f32,
                    ),
                    session,
                    image,
                )?;
                MobileGesture::Pinch {
                    first: center,
                    second,
                    agent,
                }
            }
            MobileGestureKindCmd::Focus => {
                let bounds = self
                    .cmd
                    .bounds
                    .and_then(|b| map_device_rect(b, session, image))
                    .unwrap_or_else(|| {
                        Rect::new(
                            center.0.round() as i32 - 20,
                            center.1.round() as i32 - 12,
                            40,
                            24,
                        )
                    });
                MobileGesture::Focus { bounds, agent }
            }
        })
    }
}

/// A paste in progress. Its text never leaves this process.
enum Paste {
    /// A worker thread reads the host clipboard.
    Reading {
        id: u64,
        lease: String,
        until: Instant,
    },
    /// Typing `PASTE_STEP` characters per step from byte `at`.
    Typing {
        lease: String,
        text: Secret,
        at: usize,
    },
}

fn log(message: &str) {
    eprintln!("pickforge-viewer: {message}");
}

fn emit(event: &Event) {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    if let Err(e) = protocol::write_event(&mut out, event) {
        log(&format!("cannot write to the host: {e}"));
    }
}

fn fatal(exit: i32, code: &str, message: &str) -> i32 {
    log(message);
    emit(&Event::Error {
        code: code.into(),
        message: message.into(),
    });
    exit
}

pub fn run(config: Config) -> i32 {
    let own = std::env::var("DISPLAY").ok();
    if args::is_own_display(own.as_deref(), config.display) {
        return fatal(
            EXIT_DISPLAY,
            "display-refused",
            "the session display is the viewer's own DISPLAY",
        );
    }
    if procstat::read_start_ticks(config.xvfb_pid) != Some(config.xvfb_start_ticks) {
        return fatal(
            EXIT_DISPLAY,
            "xvfb-mismatch",
            "the Xvfb process is gone or its start time differs",
        );
    }
    let capture = match Capture::connect(config.display) {
        Ok(capture) => capture,
        Err(e) => return fatal(EXIT_DISPLAY, "display-open", &e.to_string()),
    };
    let session = capture.size();
    if session != (config.width, config.height) {
        log(&format!(
            "the session is {}x{}, not {}x{}; using the real size",
            session.0, session.1, config.width, config.height
        ));
    }

    let event_loop = match EventLoop::<UserEvent>::with_user_event().build() {
        Ok(event_loop) => event_loop,
        Err(e) => {
            return fatal(
                EXIT_NO_WINDOW_SYSTEM,
                "no-window-system",
                &format!("no window system: {e}"),
            )
        }
    };

    let control = match Control::new() {
        Ok(control) => control,
        Err(e) => {
            return fatal(
                1,
                "internal",
                &format!("cannot create the capture control: {e}"),
            )
        }
    };
    let shared = Arc::new(Mutex::new(Shared::new(session.0, session.1)));
    let capture_pending = Arc::new(AtomicBool::new(false));

    let proxy = event_loop.create_proxy();
    thread::spawn(move || read_host(proxy));

    {
        let proxy = event_loop.create_proxy();
        let (shared, control, pending) = (shared.clone(), control.clone(), capture_pending.clone());
        let xvfb = Some((config.xvfb_pid, config.xvfb_start_ticks));
        thread::spawn(move || {
            capture.run(shared, control, xvfb, move || {
                if !pending.swap(true, Ordering::SeqCst) {
                    let _ = proxy.send_event(UserEvent::Capture);
                }
            })
        });
    }

    // Input uses its own connection. Without XTEST or XKB the viewer stays
    // watch only and offers no Take control.
    let injector = match Injector::connect(config.display) {
        Ok(injector) => Some(injector),
        Err(e) => {
            log(&format!("input is unavailable: {e}"));
            None
        }
    };

    // Only a human with control copies out, so a watch-only viewer skips it.
    let copy_marker = injector
        .as_ref()
        .and_then(|_| start_copy_watch(config.display, &event_loop));

    let mut app = App::new(config, session, shared, control, capture_pending, injector);
    app.copy_marker = copy_marker;
    app.proxy = Some(event_loop.create_proxy());
    event_loop.set_control_flow(ControlFlow::Wait);
    if let Err(e) = event_loop.run_app(&mut app) {
        return fatal(
            EXIT_NO_WINDOW_SYSTEM,
            "event-loop",
            &format!("event loop failed: {e}"),
        );
    }
    app.exit.unwrap_or(0)
}

/// Starts the session CLIPBOARD watch and returns its grant marker.
fn start_copy_watch(
    display: u32,
    event_loop: &EventLoop<UserEvent>,
) -> Option<session_copy::Marker> {
    let (watch, marker) = match session_copy::connect(display) {
        Ok(pair) => pair,
        Err(e) => {
            log(&format!("copying to the host is unavailable: {e}"));
            return None;
        }
    };
    let proxy = event_loop.create_proxy();
    thread::spawn(move || {
        let copied = |owned| {
            let _ = proxy.send_event(UserEvent::SessionCopied(owned));
        };
        if let Err(e) = watch.run(copied) {
            log(&format!("copying to the host stopped: {e}"));
        }
    });
    Some(marker)
}

/// Reads host commands until end of file, then makes sure the process
/// exits within one second.
fn read_host(proxy: winit::event_loop::EventLoopProxy<UserEvent>) {
    let stdin = io::stdin();
    let mut reader = LineReader::new(stdin.lock());
    loop {
        match reader.next_line() {
            Ok(Some(Line::Message(bytes))) => {
                if bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                match protocol::parse_command(&bytes) {
                    Ok(Command::Unknown(name)) => log(&format!("ignored unknown command {name:?}")),
                    Ok(command) => {
                        if proxy.send_event(UserEvent::Command(command)).is_err() {
                            return;
                        }
                    }
                    Err(e) => log(&format!("ignored host message: {e}")),
                }
            }
            Ok(Some(Line::TooLong)) => log("ignored host message over 64 KiB"),
            Ok(None) => break,
            Err(e) => {
                log(&format!("cannot read from the host: {e}"));
                break;
            }
        }
    }
    let _ = proxy.send_event(UserEvent::StdinClosed);
    thread::sleep(STDIN_EXIT_DEADLINE);
    std::process::exit(0);
}

struct App {
    config: Config,
    session: (u32, u32),
    shared: Arc<Mutex<Shared>>,
    control: Arc<Control>,
    capture_pending: Arc<AtomicBool>,
    proxy: Option<EventLoopProxy<UserEvent>>,

    window: Option<Rc<Window>>,
    x11_visibility: Option<X11Visibility>,
    next_pause_check: Instant,
    surface: Option<Surface<Rc<Window>, Rc<Window>>>,
    backend: Backend,
    size: PhysicalSize<u32>,
    metrics: Metrics,
    text: Text,
    mode: Mode,

    canvas: Vec<u32>,
    scaled: Vec<u32>,
    scaler: Option<Scaler>,
    image: Rect,
    bar: Option<Bar>,
    rescale_all: bool,
    src_dirty: Option<Rect>,
    damage: Option<(i32, i32)>,

    cursor: Option<Arc<CursorImage>>,
    cursor_pos: (i32, i32),
    cursor_glide: Option<cursor::Glide>,
    /// The session or human cursor on the image.
    sprite: cursor::Sprite,
    /// When the sprite's next frame is due. `None` while it rests.
    cursor_frame: Option<Instant>,
    /// Jump to the next position without a trail.
    cursor_warp: bool,
    reduced_motion: bool,
    snap_next_cursor: bool,
    cursor_moved: Option<Instant>,
    host_cursor_hidden: bool,
    next_badge: Instant,
    next_step: Instant,
    step: u64,
    /// The last completed agent click.
    click: Option<Click>,
    /// Active viewer-side Brontes mobile cursor gesture (never painted on-device).
    mobile_gesture: Option<ActiveMobileGesture>,
    /// The cursor that acts out mobile gestures.
    touch: crate::ui::mobile_cursor::Touch,
    touch_frame: Option<Instant>,

    pointer: Option<(f64, f64)>,
    hover: Option<Button>,
    pressed: Option<Button>,
    thumb_press: bool,

    controller: Controller<Injector>,
    banner: Option<Banner>,
    request_card: Option<RequestCard>,
    /// The activity title from `--title` or `setTitle`.
    title: Option<String>,
    /// The thumbnail's title strip.
    strip: Option<TitleStrip>,
    /// True after a `hover` event with `inside: true` until the one with
    /// `inside: false`.
    hovering: bool,
    /// Set by a pointer entry until the motion that winit reports with it.
    entering: bool,
    /// Where the pointer entered. A window that moves under a still pointer
    /// gets an entry and a motion there, which must not start a hover.
    entry_point: Option<(f64, f64)>,
    ime_allowed: bool,
    modifiers: Modifiers,
    /// What each held physical key sent, so its release matches.
    keys: HashMap<PhysicalKey, Sent>,
    paste: Option<Paste>,
    /// Clipboard reads started, so a late answer cannot match a new read.
    paste_reads: u64,
    /// Set when the paste of the latest read stops, so that read asks for
    /// no more content.
    paste_stop: Arc<PasteStop>,
    /// The latest read's thread. A read that never answered keeps it.
    paste_worker: Option<thread::JoinHandle<()>>,
    /// True from a copy's start until its result is handled. No second
    /// copy starts meanwhile.
    copy_running: bool,
    /// Set when the latest copy must offer nothing, such as after control ends.
    copy_stop: Arc<PasteStop>,
    /// A copy made while another ran. It starts when that one finishes.
    copy_pending: Option<session_copy::Owned>,
    /// Marks each new grant for the session CLIPBOARD watch.
    copy_marker: Option<session_copy::Marker>,
    /// The latest grant mark. Only owner changes after it are copied.
    copy_epoch: u32,
    /// The start of the grant `copy_epoch` marks, while it is live.
    copy_grant: Option<Instant>,
    /// The window's data device, on Wayland without data-control.
    data_device: Option<DataDevice>,
    /// True while the window has keyboard focus, as of the last window
    /// event.
    focused: bool,

    status: Option<StatusCode>,
    ended: bool,
    have_frame: bool,
    ready_sent: bool,

    occluded: bool,
    hidden: bool,
    /// User-toggled PiP hide state (#534): pauses capture and shows a compact restore pill.
    user_hidden: bool,
    /// Collapsed PiP stack state reported by the host (#535).
    stack_count: u32,
    stack_fanned: bool,
    stack_front: bool,
    /// Smooth visual hover highlight progress for thumbnail strip & border (#535).
    hover_anim: HoverAnim,
    /// Timestamp of the last live session frame for the strip activity dot (#535).
    last_frame_at: Option<Instant>,
    activity_active: bool,
    redraw_since: Option<Instant>,
    tip: Tip,
    /// The shown tooltip and its fade in.
    tooltip: Option<Tooltip>,
    tip_fade: HoverAnim,
    /// Visible indicator edges and the start time, initial edges and destination of a slide.
    mode_switch: Indicator,
    mode_slide: Option<(Instant, Indicator, usize)>,
    /// The control the keyboard reaches with Enter or Space while watching.
    focus: Option<Button>,
    /// True after Tab moves the focus, until the next click.
    focus_visible: bool,

    exit: Option<i32>,
}

impl App {
    fn new(
        config: Config,
        session: (u32, u32),
        shared: Arc<Mutex<Shared>>,
        control: Arc<Control>,
        capture_pending: Arc<AtomicBool>,
        injector: Option<Injector>,
    ) -> Self {
        Self {
            title: config.title.clone(),
            config,
            session,
            shared,
            control,
            capture_pending,
            proxy: None,
            window: None,
            x11_visibility: None,
            next_pause_check: Instant::now(),
            surface: None,
            backend: Backend::X11,
            size: PhysicalSize::new(0, 0),
            metrics: Metrics { scale: 1.0 },
            text: Text::new(),
            mode: Mode::Thumbnail,
            canvas: Vec::new(),
            scaled: Vec::new(),
            scaler: None,
            image: Rect::default(),
            bar: None,
            rescale_all: true,
            src_dirty: None,
            damage: None,
            cursor: None,
            cursor_pos: (0, 0),
            cursor_glide: None,
            sprite: cursor::Sprite::new(),
            cursor_frame: None,
            cursor_warp: false,
            reduced_motion: std::env::var("PICKFORGE_VIEWER_REDUCED_MOTION").as_deref() == Ok("1"),
            snap_next_cursor: false,
            cursor_moved: None,
            host_cursor_hidden: false,
            next_badge: Instant::now(),
            next_step: Instant::now(),
            step: 0,
            click: None,
            mobile_gesture: None,
            touch: crate::ui::mobile_cursor::Touch::new(),
            touch_frame: None,
            pointer: None,
            hover: None,
            pressed: None,
            thumb_press: false,
            controller: Controller::new(injector),
            banner: None,
            request_card: None,
            strip: None,
            hovering: false,
            entering: false,
            entry_point: None,
            ime_allowed: false,
            modifiers: Modifiers::default(),
            keys: HashMap::new(),
            paste: None,
            paste_reads: 0,
            paste_stop: Arc::new(PasteStop::stopped()),
            paste_worker: None,
            copy_running: false,
            copy_stop: Arc::new(PasteStop::stopped()),
            copy_pending: None,
            copy_marker: None,
            copy_epoch: 0,
            copy_grant: None,
            data_device: None,
            focused: false,
            status: Some(StatusCode::Connecting),
            ended: false,
            have_frame: false,
            ready_sent: false,
            occluded: false,
            hidden: false,
            user_hidden: false,
            stack_count: 1,
            stack_fanned: false,
            stack_front: true,
            hover_anim: HoverAnim::settled(0.0),
            last_frame_at: None,
            activity_active: false,
            redraw_since: None,
            tip: Tip::Off,
            tooltip: None,
            tip_fade: HoverAnim::settled(0.0),
            mode_switch: Indicator::at(0),
            mode_slide: None,
            focus: None,
            focus_visible: false,
            exit: None,
        }
    }

    fn thumbnail_logical(&self) -> (u32, u32) {
        geometry::thumbnail_size(self.config.thumbnail_width, self.session.0, self.session.1)
    }

    /// The session size, capped to 90 % of the monitor.
    fn expanded_logical(&self) -> (u32, u32) {
        let limit = self
            .window
            .as_ref()
            .and_then(|w| w.current_monitor())
            .map(|m| {
                let size = m.size().to_logical::<f64>(m.scale_factor());
                ((size.width * 0.9) as u32, (size.height * 0.9) as u32)
            });
        let gutter = if self.controller.controlling() {
            ui::CONTROL_GUTTER
        } else {
            0
        };
        geometry::expanded_size(self.session.0, self.session.1, gutter, limit)
    }

    fn create_window(&mut self, event_loop: &ActiveEventLoop) -> Result<(), String> {
        let (w, h) = self.thumbnail_logical();
        let class = self.config.class.clone();
        let icon = Icon::from_rgba(ui::BRONTES_ICON.to_vec(), 64, 64).ok();
        let attributes: WindowAttributes = Window::default_attributes()
            .with_title(self.window_title())
            .with_window_icon(icon)
            .with_decorations(false)
            .with_resizable(true)
            .with_active(false)
            .with_inner_size(LogicalSize::new(w, h))
            .with_min_inner_size(LogicalSize::new(64, ui::STRIP_HEIGHT as u32));
        // Both set the Wayland app_id or the X11 WM_CLASS.
        let attributes = if event_loop.is_wayland() {
            self.backend = Backend::Wayland;
            WindowAttributesExtWayland::with_name(attributes, class.clone(), class)
        } else {
            self.backend = Backend::X11;
            WindowAttributesExtX11::with_name(attributes, class.clone(), class)
        };
        let window = Rc::new(
            event_loop
                .create_window(attributes)
                .map_err(|e| e.to_string())?,
        );
        let context = Context::new(window.clone()).map_err(|e| e.to_string())?;
        let surface = Surface::new(&context, window.clone()).map_err(|e| e.to_string())?;
        window.set_cursor(CursorIcon::Pointer);
        self.metrics = Metrics {
            scale: window.scale_factor(),
        };
        self.size = window.inner_size();
        if let Ok(handle) = window.window_handle() {
            if let RawWindowHandle::Xlib(handle) = handle.as_raw() {
                self.x11_visibility = X11Visibility::connect(handle.window as u32);
            }
        }
        if self.backend == Backend::Wayland {
            self.data_device = DataDevice::new(window.clone());
        }
        self.window = Some(window);
        self.surface = Some(surface);
        self.relayout();
        Ok(())
    }

    fn window_title(&self) -> String {
        args::window_title(self.title.as_deref(), self.config.label.as_deref())
    }

    /// The title and label as the bar and the strip draw them.
    fn heading(&mut self) -> Option<Heading> {
        let title = self.title.as_deref().map(|t| self.text.displayable(t));
        let label = self
            .config
            .label
            .as_deref()
            .map(|l| self.text.displayable(l));
        Heading::new(title.as_deref(), label.as_deref())
    }

    fn set_title(&mut self, title: Option<String>) {
        self.title = title;
        if let Some(window) = &self.window {
            window.set_title(&self.window_title());
        }
        self.relayout();
    }

    /// The `hover` event for the pointer moving inside or leaving the
    /// window, if any. Only a thumbnail hovers, and each change reports
    /// once.
    fn hover_change(&mut self, inside: bool) -> Option<Event> {
        let inside = inside && self.mode == Mode::Thumbnail && !self.user_hidden;
        if inside == self.hovering {
            return None;
        }
        self.hovering = inside;
        self.set_card_hover(inside, Instant::now());
        Some(Event::Hover { inside })
    }

    fn set_card_hover(&mut self, active: bool, now: Instant) {
        let target = if active && self.mode == Mode::Thumbnail {
            1.0
        } else {
            0.0
        };
        if self.hover_anim.set_target(target, now) {
            self.damage_all();
        }
    }

    fn tick_hover(&mut self, now: Instant) -> Option<Instant> {
        let (changed, next) = self.hover_anim.tick(now);
        if changed && self.mode == Mode::Thumbnail {
            self.damage_all();
        }
        next
    }

    fn strip_status(&self) -> StripStatus {
        if self.ended {
            StripStatus::Ended
        } else if self.user_hidden {
            StripStatus::Hidden
        } else if self.controller.attention().is_some() {
            StripStatus::Attention
        } else if self.activity_active {
            StripStatus::Active
        } else {
            StripStatus::Idle
        }
    }

    fn thumbnail_border(&self) -> Option<StripStatus> {
        if self.mode != Mode::Thumbnail {
            return None;
        }
        // A hidden card keeps its hollow dot, but attention still lights its edge.
        if !self.ended && self.controller.attention().is_some() {
            return Some(StripStatus::Attention);
        }
        Some(self.strip_status())
    }

    fn stack_behind(&self) -> u32 {
        if self.stack_front && !self.stack_fanned && self.stack_count > 1 {
            self.stack_count - 1
        } else {
            0
        }
    }

    fn relayout_strip(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        if w == 0 || h == 0 || self.mode != Mode::Thumbnail {
            return;
        }
        let heading = self.heading();
        self.strip = self.layout_strip(Rect::new(0, 0, w, h), heading.as_ref());
        // The floating pill changes width with the count. Clear its old shadow too.
        self.damage_rows(0, self.metrics.round(ui::STRIP_HEIGHT + 8.0) as i32);
        self.update_hover();
    }

    fn set_stack_info(&mut self, count: u32, fanned: bool, front: bool) {
        if self.stack_count == count && self.stack_fanned == fanned && self.stack_front == front {
            return;
        }
        self.stack_count = count;
        self.stack_fanned = fanned;
        self.stack_front = front;
        self.relayout_strip();
    }

    fn note_frame_activity(&mut self, now: Instant) {
        if self.ended {
            return;
        }
        self.last_frame_at = Some(now);
        if !self.activity_active {
            self.activity_active = true;
            self.relayout_strip();
        }
    }

    fn tick_activity(&mut self, now: Instant) -> Option<Instant> {
        if !self.activity_active {
            return None;
        }
        if self.ended {
            self.activity_active = false;
            return None;
        }
        let Some(last) = self.last_frame_at else {
            self.activity_active = false;
            return None;
        };
        let expires = last + ACTIVITY_WINDOW;
        if now >= expires {
            self.activity_active = false;
            self.relayout_strip();
            None
        } else {
            Some(expires)
        }
    }

    /// Winit reports a motion with every pointer entry. Only motion away
    /// from the entry point starts a hover.
    fn pointer_motion(&mut self, point: (f64, f64)) -> Option<Event> {
        if self.entering {
            self.entering = false;
            self.entry_point = Some(point);
            return None;
        }
        if self.entry_point == Some(point) {
            return None;
        }
        self.entry_point = None;
        if self.mode == Mode::Thumbnail && self.user_hidden {
            self.set_card_hover(true, Instant::now());
            return None;
        }
        self.hover_change(true)
    }

    fn on_cursor_entered(&mut self) {
        self.entering = true;
        self.entry_point = None;
    }

    fn on_cursor_moved(&mut self, x: f64, y: f64) {
        self.pointer = Some((x, y));
        if self.controller.forwarding(self.mode) {
            // The person's cursor is the only pointer they see.
            self.cursor_frame = None;
            self.request_redraw();
        }
        self.update_hover();
        self.on_pointer_moved();
        if let Some(event) = self.pointer_motion((x, y)) {
            emit(&event);
        }
    }

    fn on_cursor_left(&mut self) {
        self.pointer = None;
        if self.controller.forwarding(self.mode) {
            self.cursor_frame = None;
            self.request_redraw();
        }
        self.entering = false;
        self.entry_point = None;
        self.update_hover();
        self.set_card_hover(false, Instant::now());
        if let Some(event) = self.hover_change(false) {
            emit(&event);
        }
    }

    fn request_redraw(&mut self) {
        if let Some(window) = &self.window {
            if self.redraw_since.is_none() {
                self.redraw_since = Some(Instant::now());
            }
            window.request_redraw();
        }
    }

    fn add_damage(&mut self, y0: i32, y1: i32) {
        let y0 = y0.max(0);
        let y1 = y1.min(self.size.height as i32);
        if y1 <= y0 {
            return;
        }
        self.damage = Some(
            self.damage
                .map_or((y0, y1), |(a, b)| (a.min(y0), b.max(y1))),
        );
    }

    fn damage_rows(&mut self, y0: i32, y1: i32) {
        let y0 = y0.max(0);
        let y1 = y1.min(self.size.height as i32);
        if y1 <= y0 {
            return;
        }
        self.add_damage(y0, y1);
        self.request_redraw();
    }

    fn damage_all(&mut self) {
        self.damage_rows(0, self.size.height as i32);
    }

    fn layout_overlays(&mut self, content: Rect) {
        let heading = self.heading();
        self.strip = self.layout_strip(content, heading.as_ref());
        let top = self.metrics.round(if self.mode == Mode::Thumbnail {
            ui::STRIP_HEIGHT + 2.0
        } else {
            62.0
        });
        let bottom = self.metrics.round(ui::CONTROL_GUTTER as f64);
        if self.mode == Mode::Thumbnail {
            self.layout_banner(Rect::new(
                0,
                top as i32,
                content.w,
                content.h.saturating_sub(top),
            ));
        } else {
            self.layout_banner(Rect::new(
                0,
                top as i32,
                content.w,
                content.h.saturating_sub(top + bottom),
            ));
        }
        let take = self.controller.can_take();
        let kind = match self.mode {
            mode if self.banner.is_some() => BarKind::Attention {
                thumbnail: mode == Mode::Thumbnail,
            },
            Mode::Thumbnail => BarKind::Thumbnail { take },
            _ if self.controller.controlling() => BarKind::Control,
            _ => BarKind::Watch { take },
        };
        let visible = content.h >= top + bottom || self.mode != Mode::Thumbnail;
        let show_bar = !self.user_hidden
            && visible
            && !(self.mode == Mode::Thumbnail && self.banner.as_ref().is_some_and(|b| b.compact));
        self.bar = show_bar.then(|| {
            Bar::layout(
                content,
                self.metrics,
                self.mode == Mode::Fullscreen,
                kind,
                heading.as_ref(),
                &mut self.text,
            )
        });
        self.request_card = if !self.user_hidden && self.controller.forwarding(self.mode) {
            self.controller.active_request().and_then(|msg| {
                let bar_top = (content
                    .h
                    .saturating_sub(self.metrics.round(ui::CONTROL_GUTTER as f64)))
                    as i32;
                RequestCard::layout(
                    content,
                    bar_top,
                    msg,
                    self.controller.request_open(),
                    self.metrics,
                    &mut self.text,
                )
            })
        } else {
            None
        };
    }

    /// The guest image ends above this strip. Clip all viewer controls,
    /// their shadows and frame rounding to the same bounds.
    fn control_gutter(&self) -> Option<Rect> {
        if !self.controller.forwarding(self.mode) {
            return None;
        }
        let height = self
            .metrics
            .round(ui::CONTROL_GUTTER as f64)
            .min(self.size.height);
        let top = self.size.height - height;
        Some(Rect::new(0, top as i32, self.size.width, height))
    }

    fn relayout(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        self.update_pause();
        self.sync_ime();
        if w == 0 || h == 0 {
            return;
        }
        // Damage from before a resize can extend beyond the new buffer.
        self.damage = None;
        self.canvas.resize((w * h) as usize, palette::SURFACE);
        let content = Rect::new(0, 0, w, h);
        self.layout_overlays(content);
        let area = if let Some(gutter) = self.control_gutter() {
            Rect::new(0, 0, w, gutter.y as u32)
        } else if self.banner.as_ref().is_some_and(|b| !b.compact) {
            Rect::new(
                (w / 50) as i32,
                (h / 50) as i32,
                w - 2 * (w / 50),
                h - 2 * (h / 50),
            )
        } else {
            content
        };
        let image = geometry::fit(self.session.0, self.session.1, area);
        if image != self.image || self.scaler.is_none() {
            self.image = image;
            self.scaler = (!image.is_empty())
                .then(|| Scaler::new(self.session.0, self.session.1, image.w, image.h));
            self.scaled.resize((image.w * image.h) as usize, 0);
            self.rescale_all = true;
            self.touch.forget();
        }
        if let Some(surface) = &mut self.surface {
            if let (Some(nw), Some(nh)) = (NonZeroU32::new(w), NonZeroU32::new(h)) {
                if let Err(e) = surface.resize(nw, nh) {
                    log(&format!("cannot resize the surface: {e}"));
                }
            }
        }
        self.cursor_warp = true;
        self.update_hover();
        let now = Instant::now();
        self.sync_cursor(now);
        self.sync_touch(now);
        self.damage_all();
    }

    fn layout_strip(&mut self, content: Rect, heading: Option<&ui::Heading>) -> Option<TitleStrip> {
        if self.mode != Mode::Thumbnail {
            return None;
        }
        let state = StripState {
            hidden: self.user_hidden,
            status: self.strip_status(),
            stack_behind: self.stack_behind(),
        };
        TitleStrip::layout(content, heading, self.metrics, &mut self.text, state)
    }

    fn sync_ime(&mut self) {
        // IME commits are text for the session, so IME is on only then.
        let ime = self.controller.forwarding(self.mode);
        if ime == self.ime_allowed {
            return;
        }
        if let Some(window) = &self.window {
            window.set_ime_allowed(ime);
            self.ime_allowed = ime;
        }
    }

    fn layout_banner(&mut self, content: Rect) {
        let with_button = self.controller.can_take();
        let showing = self.banner.as_ref().is_some_and(|b| !b.compact);
        self.banner = match self.controller.attention() {
            Some(message) if !self.controller.controlling() && !self.user_hidden => {
                if self.mode == Mode::Thumbnail {
                    Banner::layout_thumbnail(
                        content,
                        message,
                        self.metrics,
                        with_button,
                        &mut self.text,
                    )
                } else {
                    Banner::layout(content, message, self.metrics, with_button, &mut self.text)
                }
            }
            _ => None,
        };
        if !showing && self.banner.as_ref().is_some_and(|b| !b.compact) {
            self.step = if self.reduced_motion {
                ui::radar::LAST
            } else {
                0
            };
            self.next_step = Instant::now() + ui::radar::INTERVAL;
        }
    }

    fn update_pause(&mut self) {
        let zero = self.size.width == 0 || self.size.height == 0;
        let minimized = self
            .window
            .as_ref()
            .and_then(|w| w.is_minimized())
            .unwrap_or(false);
        let x11_hidden = self
            .x11_visibility
            .as_ref()
            .is_some_and(X11Visibility::is_hidden);
        let paused = [
            self.occluded,
            self.hidden,
            self.user_hidden,
            zero,
            minimized,
            x11_hidden,
        ]
        .into_iter()
        .any(|paused| paused);
        if paused {
            // On return the first fresh capture replaces the last visible
            // position. Never animate through work performed off screen.
            self.snap_next_cursor = true;
            self.clear_agent_motion();
        }
        self.control.set_paused(paused);
    }

    fn refresh_x11_pause(&mut self, now: Instant) -> Option<Instant> {
        self.x11_visibility.as_ref()?;
        if now >= self.next_pause_check {
            self.update_pause();
            self.next_pause_check = now + X11_PAUSE_INTERVAL;
        }
        Some(self.next_pause_check)
    }

    fn set_status(&mut self, status: Option<StatusCode>) {
        if self.status != status {
            self.status = status;
            self.damage_all();
        }
    }

    fn end_session(&mut self) {
        if !self.ended {
            self.ended = true;
            self.clear_agent_motion();
            self.control.stop();
            self.controller.end_session();
            self.keys.clear();
            self.stop_paste();
            self.mark_copy_grant();
            self.relayout();
        }
        self.set_status(Some(StatusCode::SessionEnded));
    }

    fn set_mode(&mut self, mode: Mode, logical: Option<(u32, u32)>) {
        let Some(window) = self.window.clone() else {
            return;
        };
        if self.mode == Mode::Fullscreen && mode != Mode::Fullscreen {
            window.set_fullscreen(None);
        }
        let changed = self.mode != mode;
        if mode == Mode::Thumbnail && self.controller.controlling() {
            self.stop_paste();
            self.controller.release_held();
            self.keys.clear();
        }
        self.mode = mode;
        if mode != Mode::Thumbnail {
            self.leave_thumbnail_state();
        }
        window.set_cursor(if mode == Mode::Thumbnail {
            CursorIcon::Pointer
        } else {
            CursorIcon::Default
        });
        if let Some((w, h)) = logical {
            if let Some(size) = window.request_inner_size(LogicalSize::new(w, h)) {
                self.size = size;
            }
        }
        self.pressed = None;
        self.thumb_press = false;
        if changed {
            self.set_tip(Tip::Off);
        }
        self.relayout();
        if changed {
            emit(&Event::Mode { mode });
        }
    }

    fn expand(&mut self) {
        match self.config.placement {
            Placement::Host => emit(&Event::ExpandRequested),
            Placement::SelfPlaced => {
                let size = self.expanded_logical();
                self.set_mode(Mode::Expanded, Some(size));
            }
        }
    }

    fn collapse(&mut self) {
        if self.mode == Mode::Fullscreen {
            self.set_mode(Mode::Expanded, None);
        }
        match self.config.placement {
            Placement::Host => emit(&Event::CollapseRequested),
            Placement::SelfPlaced => {
                let size = self.thumbnail_logical();
                self.set_mode(Mode::Thumbnail, Some(size));
            }
        }
    }

    fn toggle_fullscreen(&mut self) {
        let Some(window) = self.window.clone() else {
            return;
        };
        if self.mode == Mode::Fullscreen {
            self.set_mode(Mode::Expanded, None);
        } else {
            window.set_fullscreen(Some(Fullscreen::Borderless(None)));
            self.set_mode(Mode::Fullscreen, None);
        }
    }

    /// Closing while controlling returns control first.
    fn close(&mut self) {
        self.stop_paste();
        for event in self.controller.close() {
            emit(&event);
        }
        self.mark_copy_grant();
        self.exit = Some(0);
    }

    /// Ends control without asking the host and exits.
    fn quit(&mut self) {
        self.stop_paste();
        self.controller.stop();
        self.mark_copy_grant();
        self.exit = Some(0);
    }

    /// A thumbnail that expands while hovered or hidden ends hover and unhides.
    fn leave_thumbnail_state(&mut self) {
        if let Some(event) = self.hover_change(false) {
            emit(&event);
        }
        self.hover_anim.snap(0.0);
        if self.user_hidden {
            self.user_hidden = false;
        }
    }

    fn resize_self_placed_hidden(&mut self, hidden: bool) {
        if self.config.placement != Placement::SelfPlaced {
            return;
        }
        let Some(window) = self.window.clone() else {
            return;
        };
        let (w, h) = if hidden {
            (self.config.thumbnail_width, ui::STRIP_HEIGHT as u32)
        } else {
            self.thumbnail_logical()
        };
        if let Some(size) = window.request_inner_size(LogicalSize::new(w, h)) {
            self.size = size;
        }
    }

    fn set_user_hidden(&mut self, hidden: bool) {
        self.apply_user_hidden(hidden, true);
    }

    fn apply_user_hidden(&mut self, hidden: bool, emit_event: bool) {
        if hidden
            && (self.mode != Mode::Thumbnail
                || self.controller.controlling()
                || self.controller.taking())
        {
            return;
        }
        if self.user_hidden == hidden {
            return;
        }
        self.user_hidden = hidden;
        if hidden {
            if let Some(event) = self.hover_change(false) {
                emit(&event);
            }
        }
        self.pressed = None;
        self.thumb_press = false;
        self.resize_self_placed_hidden(hidden);
        self.relayout();
        if emit_event {
            emit(&Event::Hidden { hidden });
        }
    }

    fn is_hide_shortcut(&self, event: &KeyEvent) -> bool {
        if self.mode != Mode::Thumbnail || event.state != ElementState::Pressed || event.repeat {
            return false;
        }
        let mods = self.modifiers.state();
        if mods.control_key() || mods.alt_key() || mods.super_key() {
            return false;
        }
        matches!(&event.logical_key, Key::Character(ch) if ch.eq_ignore_ascii_case("h"))
    }

    /// Ctrl+Shift+V or Shift+Insert pastes like the Paste button.
    fn is_paste_shortcut(&self, event: &KeyEvent) -> bool {
        let mods = self.modifiers.state();
        if !mods.shift_key() || mods.alt_key() || mods.super_key() {
            return false;
        }
        match &event.logical_key {
            Key::Named(NamedKey::Insert) => !mods.control_key(),
            Key::Character(ch) => mods.control_key() && ch.eq_ignore_ascii_case("v"),
            _ => false,
        }
    }

    fn activate(&mut self, button: Button) {
        match button {
            Button::Expand => self.expand(),
            Button::Fullscreen => self.toggle_fullscreen(),
            Button::Collapse => self.collapse(),
            Button::Close => self.close(),
            Button::Hide => self.set_user_hidden(true),
            Button::Show => self.set_user_hidden(false),
            Button::TakeControl | Button::BannerTake | Button::ThumbnailTake => {
                if self.mode == Mode::Thumbnail {
                    self.expand();
                }
                if let Some(event) = self.controller.take(Instant::now()) {
                    emit(&event);
                }
            }
            Button::ReturnControl => {
                self.keys.clear();
                if let Some(event) = self.controller.give_back() {
                    emit(&event);
                }
                self.control_changed();
            }
            Button::Paste => self.start_paste(),
            Button::HideRequest | Button::ShowRequest => {
                self.controller.toggle_request();
                self.pressed = None;
                self.relayout();
            }
            Button::Learn => {
                emit(&Event::LearnRequested);
            }
        }
    }

    /// Redraws the bar, banner and status after a control change.
    fn control_changed(&mut self) {
        let lease = self.paste.as_ref().map(Paste::lease);
        if lease.is_some() && lease != self.controller.lease_id() {
            self.stop_paste();
        }
        if !self.controller.controlling() {
            self.keys.clear();
        } else {
            // The human clicks now, so an agent ring would mislead.
            self.clear_agent_motion();
        }
        self.pressed = None;
        self.focus = None;
        self.focus_visible = false;
        self.switch_mode(self.controller.controlling(), Instant::now());
        self.mark_copy_grant();
        self.relayout();
    }

    /// Stops any copy when the grant changes or ends, and marks a new grant
    /// for the watch, so only owner changes made under it are copied.
    fn mark_copy_grant(&mut self) {
        let grant = self
            .controller
            .controlling()
            .then(|| self.controller.grant_started())
            .flatten();
        if grant == self.copy_grant {
            return;
        }
        self.copy_stop.stop();
        self.copy_pending = None;
        self.copy_grant = grant;
        if self.copy_grant.is_some() {
            self.copy_epoch = self.copy_epoch.wrapping_add(1).max(1);
            if let Some(marker) = &self.copy_marker {
                if !marker.mark(self.copy_epoch) {
                    log("copying to the host cannot mark the grant");
                }
            }
        }
    }

    /// Applies a grant that expired since the last loop turn.
    fn sync_control(&mut self) {
        if self.controller.tick(Instant::now()) {
            self.control_changed();
        }
    }

    /// The lease a clipboard read may start under: control is live now, in
    /// an expanded window, and no paste runs.
    fn paste_lease(&mut self) -> Option<String> {
        self.sync_control();
        if self.paste.is_some() || !self.controller.forwarding(self.mode) {
            return None;
        }
        self.controller.lease_id().map(str::to_owned)
    }

    /// The user clicked Paste. A worker thread reads the host clipboard, so
    /// the event loop never waits for it. A click while a paste runs does
    /// nothing. A read that never answered keeps its thread, and no second
    /// read starts while it lives.
    fn start_paste(&mut self) {
        let Some(lease) = self.paste_lease() else {
            return;
        };
        if self.paste_worker.as_ref().is_some_and(|w| !w.is_finished()) {
            return self.show_note(Note::PasteUnavailable);
        }
        let Some(proxy) = self.proxy.clone() else {
            return;
        };
        let deadline = Instant::now() + clipboard::READ_TIMEOUT;
        // A data device offer is valid only while the window has keyboard
        // focus, so a click that ends after focus went reads nothing.
        let focused = self.focused;
        let pipe = self.data_device.as_mut().map(|device| {
            if focused {
                device.receive()
            } else {
                Err(Refusal::Unavailable)
            }
        });
        self.paste_reads += 1;
        let id = self.paste_reads;
        self.paste = Some(Paste::Reading {
            id,
            lease,
            until: Instant::now() + PASTE_READ_LIMIT,
        });
        let stop = Arc::new(PasteStop::default());
        self.paste_stop = Arc::clone(&stop);
        let backend = self.backend;
        self.paste_worker = Some(thread::spawn(move || {
            let result = match pipe {
                Some(pipe) => pipe.and_then(|pipe| clipboard::read_pipe(pipe, deadline, &stop)),
                None => clipboard::read(backend, &stop),
            };
            let _ = proxy.send_event(UserEvent::Clipboard { id, result });
        }));
    }

    /// Ends the paste. A read that still runs asks for no more content.
    fn stop_paste(&mut self) {
        self.paste = None;
        self.paste_stop.stop();
    }

    /// True while the paste under `lease` may type.
    fn paste_allowed(&self, lease: &str) -> bool {
        self.controller.forwarding(self.mode) && self.controller.lease_id() == Some(lease)
    }

    /// Takes the clipboard text, binds every character the session map
    /// lacks, and starts typing. Nothing is typed when the read was
    /// refused, the binding failed, or control changed during the read.
    fn on_clipboard(&mut self, id: u64, result: Result<Secret, Refusal>) {
        self.sync_control();
        let lease = match &self.paste {
            Some(Paste::Reading {
                id: want, lease, ..
            }) if *want == id => lease.clone(),
            _ => return,
        };
        self.stop_paste();
        if !self.paste_allowed(&lease) {
            return;
        }
        let text = match result {
            Ok(text) => text,
            Err(refusal) => return self.show_note(refusal_note(refusal)),
        };
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        match injector.bind_text(text.as_str()) {
            Ok(()) => {
                self.paste = Some(Paste::Typing { lease, text, at: 0 });
                self.paste_step();
            }
            Err(e) => self.paste_failed(e),
        }
    }

    /// Types the next `PASTE_STEP` characters and asks for another step,
    /// so host commands such as a revoke run in between.
    fn paste_step(&mut self) {
        let (lease, text, at) = match self.paste.take() {
            Some(Paste::Typing { lease, text, at }) => (lease, text, at),
            other => {
                self.paste = other;
                return;
            }
        };
        if !self.paste_allowed(&lease) {
            return;
        }
        let rest = &text.as_str()[at..];
        let end = rest
            .char_indices()
            .nth(PASTE_STEP)
            .map_or(rest.len(), |(i, _)| i);
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        if let Err(e) = injector.type_text(&rest[..end]) {
            return self.paste_failed(e);
        }
        let at = at + end;
        if at < text.as_str().len() {
            self.paste = Some(Paste::Typing { lease, text, at });
            if let Some(proxy) = &self.proxy {
                let _ = proxy.send_event(UserEvent::PasteStep);
            }
        }
    }

    /// Ends a paste that the injector refused. The error never holds text.
    fn paste_failed(&mut self, error: InjectError) {
        self.stop_paste();
        match error {
            InjectError::NotGranted => self.sync_control(),
            e => {
                log(&format!("paste stopped: {e}"));
                self.show_note(Note::PasteUnavailable);
            }
        }
    }

    /// An app in the session took the CLIPBOARD. When that happened under
    /// the live grant, a worker thread copies its text to the host
    /// clipboard. A copy made while another runs waits for it.
    fn start_copy(&mut self, owned: session_copy::Owned) {
        self.sync_control();
        // Control can end without `control_changed`, as at session end.
        self.mark_copy_grant();
        if self.copy_grant.is_none() || owned.epoch != self.copy_epoch {
            return;
        }
        if self.copy_running {
            self.copy_pending = Some(owned);
            return;
        }
        let Some(proxy) = self.proxy.clone() else {
            return;
        };
        let stop = Arc::new(PasteStop::default());
        self.copy_stop = Arc::clone(&stop);
        let (display, backend) = (self.config.display, self.backend);
        self.copy_running = true;
        thread::spawn(move || {
            let result = session_copy::copy(display, backend, owned, &stop);
            let _ = proxy.send_event(UserEvent::Copied(result));
        });
    }

    /// Confirms a copy and starts the one that waited for it. A copy
    /// without text, such as an image, says nothing.
    fn on_copied(&mut self, result: Result<(), Refusal>) {
        self.copy_running = false;
        if let Some(next) = self.copy_pending.take() {
            self.start_copy(next);
        }
        let note = match result {
            Ok(()) => Note::Copied,
            Err(Refusal::Empty) => return,
            Err(Refusal::TooLong) => Note::CopyTooLong,
            Err(Refusal::Unavailable) => Note::CopyUnavailable,
        };
        if self.controller.controlling() {
            self.show_note(note);
        }
    }

    fn show_note(&mut self, note: Note) {
        self.controller.show(note, Instant::now());
        self.damage_all();
    }

    /// Gives up a clipboard read that did not answer in time. Returns when
    /// the next check is due.
    fn check_paste_read(&mut self, now: Instant) -> Option<Instant> {
        let Some(Paste::Reading { until, .. }) = &self.paste else {
            return None;
        };
        if now < *until {
            return Some(*until);
        }
        self.stop_paste();
        self.show_note(Note::PasteUnavailable);
        None
    }

    fn hit(&self, x: f64, y: f64) -> Option<Button> {
        let bar = self.bar.as_ref().and_then(|bar| bar.hit(x, y));
        bar.or_else(|| self.request_card.as_ref().and_then(|c| c.hit(x, y)))
            .or_else(|| self.banner.as_ref().and_then(|b| b.hit(x, y)))
            .or_else(|| self.strip.as_ref().and_then(|s| s.hit(x, y)))
    }

    fn on_dock(&self, x: f64, y: f64) -> bool {
        self.bar.as_ref().is_some_and(|bar| bar.on_dock(x, y))
    }

    /// The controls Tab reaches, in reading order: top to bottom, then
    /// left to right.
    fn focusables(&self) -> Vec<(Button, Rect)> {
        let mut all: Vec<(Button, Rect)> = self
            .strip
            .iter()
            .map(|strip| strip.button)
            .chain(self.bar.iter().flat_map(|bar| bar.buttons.iter().copied()))
            .chain(
                self.banner
                    .as_ref()
                    .and_then(|banner| banner.button)
                    .map(|rect| (Button::BannerTake, rect)),
            )
            .collect();
        // A control cut off by a tiny window is no Tab stop.
        let window = Rect::new(0, 0, self.size.width, self.size.height);
        all.retain(|(_, r)| window.intersect(r) == *r);
        all.sort_by_key(|(_, r)| (r.y + r.h as i32 / 2, r.x));
        all
    }

    /// The ring around the focused control, while the keyboard reaches it.
    fn focus_rect(&self) -> Option<Rect> {
        if !self.focus_visible || !self.focused || self.controller.controlling() {
            return None;
        }
        let focus = self.focus?;
        self.focusables()
            .into_iter()
            .find(|(b, _)| *b == focus)
            .map(|(_, r)| r)
    }

    /// Moves the focus to the next control, or the previous one with Shift.
    fn move_focus(&mut self, back: bool) {
        let all = self.focusables();
        if all.is_empty() {
            return;
        }
        let at = self
            .focus
            .and_then(|f| all.iter().position(|(b, _)| *b == f));
        let next = match (at, back) {
            (None, false) => 0,
            (None, true) => all.len() - 1,
            (Some(i), false) => (i + 1) % all.len(),
            (Some(i), true) => (i + all.len() - 1) % all.len(),
        };
        self.focus = Some(all[next].0);
        self.focus_visible = true;
        self.damage_all();
    }

    /// Tab, Shift+Tab, Enter and Space while watching. Returns true when
    /// the key was used.
    fn on_focus_key(&mut self, event: &KeyEvent, synthetic: bool) -> bool {
        if event.state == ElementState::Released {
            // A key that activated a control is up again, so the session
            // may get its next press.
            self.release_kept(event.physical_key);
            return false;
        }
        // X11 repeats held keys as presses when focus returns.
        if synthetic {
            return false;
        }
        let mods = self.modifiers.state();
        if mods.control_key() || mods.alt_key() || mods.super_key() {
            return false;
        }
        match &event.logical_key {
            Key::Named(NamedKey::Tab) => {
                self.move_focus(mods.shift_key());
                true
            }
            Key::Named(NamedKey::Enter | NamedKey::Space) if !event.repeat => {
                let used = self.activate_focus();
                if used {
                    // A grant can arrive before the key is up; its repeats
                    // and release must not reach the session.
                    self.keys.insert(event.physical_key, Sent::Kept);
                }
                used
            }
            _ => false,
        }
    }

    /// Forgets a key the viewer kept from the session once it is up.
    fn release_kept(&mut self, key: PhysicalKey) {
        if matches!(self.keys.get(&key), Some(Sent::Kept)) {
            self.keys.remove(&key);
        }
    }

    /// Activates the control with a visible focus ring.
    fn activate_focus(&mut self) -> bool {
        let Some(button) = self.focus_rect().and(self.focus) else {
            return false;
        };
        self.set_tip(Tip::Off);
        self.activate(button);
        true
    }

    /// Moves the Watch and Control light toward the current mode. It
    /// continues from where it is when the mode changes again mid-way.
    fn switch_mode(&mut self, controlling: bool, now: Instant) {
        let target = usize::from(controlling);
        if !self.reduced_motion && self.mode_slide.is_some_and(|(_, _, to)| to == target) {
            return;
        }
        self.mode_slide = if self.reduced_motion || self.mode_switch == Indicator::at(target) {
            self.mode_switch = Indicator::at(target);
            None
        } else {
            Some((now, self.mode_switch, target))
        };
    }

    fn tick_mode_switch(&mut self, now: Instant) -> Option<Instant> {
        let (start, from, target) = self.mode_slide?;
        let fraction =
            now.saturating_duration_since(start).as_secs_f32() * 1000. / DurationsMs::STATE;
        let bounds = if self.reduced_motion || fraction >= 1. {
            self.mode_slide = None;
            Indicator::at(target)
        } else {
            from.slide(target, fraction)
        };
        if bounds != self.mode_switch {
            self.mode_switch = bounds;
            if let Some(dock) = self
                .bar
                .as_ref()
                .and_then(|bar| bar.modes())
                .map(|m| m.rect)
            {
                self.damage_rows(dock.y, dock.bottom());
            }
        }
        self.mode_slide.map(|_| now + HOVER_ANIM_FRAME)
    }

    fn update_hover(&mut self) {
        let hide = self.session_pointer().is_some();
        if hide != self.host_cursor_hidden {
            self.host_cursor_hidden = hide;
            if let Some(window) = &self.window {
                window.set_cursor_visible(!hide);
            }
        }
        let hover = self.pointer.and_then(|(x, y)| self.hit(x, y));
        if hover != self.hover {
            self.hover = hover;
            if let Some(window) = &self.window {
                window.set_cursor(if hover.is_some() || self.mode == Mode::Thumbnail {
                    CursorIcon::Pointer
                } else {
                    CursorIcon::Default
                });
            }
            self.damage_all();
            let fullscreen = self.mode == Mode::Fullscreen;
            let icon = hover.filter(|&b| ui::tooltip_label(b, fullscreen).is_some());
            self.set_tip(icon.map_or(Tip::Off, |button| Tip::Waiting {
                button,
                due: Instant::now() + TOOLTIP_DELAY,
            }));
        } else if self.tooltip.is_some() {
            // A relayout can move the button under the pointer.
            self.tooltip = self.layout_tooltip();
        }
    }

    /// Hides the tooltip at once and waits for `tip`.
    fn set_tip(&mut self, tip: Tip) {
        self.tip = tip;
        self.tip_fade.snap(0.0);
        if let Some(old) = self.tooltip.take() {
            self.damage_rows(old.rect.y, old.rect.bottom());
        }
    }

    fn layout_tooltip(&mut self) -> Option<Tooltip> {
        let Tip::Shown(button) = self.tip else {
            return None;
        };
        let anchor = self
            .bar
            .iter()
            .flat_map(|bar| bar.buttons.iter())
            .chain(self.strip.iter().map(|strip| &strip.button))
            .find(|(b, _)| *b == button)?
            .1;
        let label = ui::tooltip_label(button, self.mode == Mode::Fullscreen)?;
        let bounds = Rect::new(0, 0, self.size.width, self.size.height);
        Tooltip::layout(anchor, label, bounds, self.metrics, &mut self.text)
    }

    fn tick_tooltip(&mut self, now: Instant) -> Option<Instant> {
        if let Tip::Waiting { button, due } = self.tip {
            if now < due {
                return Some(due);
            }
            self.tip = Tip::Shown(button);
            self.tooltip = self.layout_tooltip();
            if self.tooltip.is_none() {
                self.tip = Tip::Off;
                return None;
            }
            if self.reduced_motion {
                self.tip_fade.snap(1.0);
            } else {
                self.tip_fade.set_target(1.0, now);
            }
            let rect = self.tooltip.as_ref()?.rect;
            self.damage_rows(rect.y, rect.bottom());
        }
        let (changed, next) = self.tip_fade.tick(now);
        if let Some(rect) = self.tooltip.as_ref().map(|t| t.rect).filter(|_| changed) {
            self.damage_rows(rect.y, rect.bottom());
        }
        next
    }

    fn on_mouse(&mut self, state: ElementState, button: MouseButton) {
        if state == ElementState::Pressed {
            self.set_tip(Tip::Off);
            if std::mem::take(&mut self.focus_visible) {
                self.damage_all();
            }
        }
        if self.forward_button(state, button) {
            return;
        }
        if button != MouseButton::Left {
            return;
        }
        let Some((x, y)) = self.pointer else {
            return;
        };
        match (state, self.mode) {
            (ElementState::Pressed, Mode::Thumbnail) => self.press_thumbnail(x, y),
            (ElementState::Released, Mode::Thumbnail) => self.release_thumbnail(),
            (ElementState::Pressed, _) => {
                self.press_bar(x, y);
            }
            (ElementState::Released, _) => {
                self.release_bar();
            }
        }
    }

    fn press_thumbnail(&mut self, x: f64, y: f64) {
        self.set_tip(Tip::Off);
        if self.user_hidden {
            self.thumb_press = true;
            return;
        }
        if let Some(button) = self.hit(x, y) {
            self.pressed = Some(button);
            self.damage_all();
            return;
        }
        if self.on_dock(x, y) {
            return;
        }
        self.thumb_press = true;
    }

    fn release_thumbnail(&mut self) {
        if let Some(pressed) = self.pressed.take() {
            self.damage_all();
            if self.hover == Some(pressed) {
                self.activate(pressed);
            }
            return;
        }
        if std::mem::take(&mut self.thumb_press) {
            if self.user_hidden {
                self.set_user_hidden(false);
            } else {
                self.expand();
            }
        }
    }

    fn press_bar(&mut self, x: f64, y: f64) {
        self.set_tip(Tip::Off);
        if let Some(hit) = self.hit(x, y) {
            self.pressed = Some(hit);
            self.damage_all();
        } else if self.on_dock(x, y) {
            // The dock padding and the selected mode take the click.
        } else if self.bar.as_ref().is_some_and(|bar| bar.on_plate(x, y)) {
            if let Some(window) = &self.window {
                let _ = window.drag_window();
            }
        }
    }

    fn release_bar(&mut self) {
        if let Some(pressed) = self.pressed.take() {
            self.damage_all();
            if self.hover == Some(pressed) {
                self.activate(pressed);
            }
        }
    }

    /// The session pixel under the pointer while input is forwarded. The
    /// bar, the floating request card, the letterbox and the thumbnail map to nothing.
    fn session_pointer(&self) -> Option<(i32, i32)> {
        if !self.controller.forwarding(self.mode) {
            return None;
        }
        let (x, y) = self.pointer?;
        if self
            .request_card
            .as_ref()
            .is_some_and(|card| card.rect.contains(x, y))
            || self.on_dock(x, y)
            || self.bar.as_ref().is_some_and(|bar| bar.on_plate(x, y))
        {
            return None;
        }
        let (sx, sy) = geometry::session_point(self.image, self.session.0, self.session.1, x, y)?;
        Some((sx as i32, sy as i32))
    }

    /// Runs `send` on the injector while input is forwarded. A refused
    /// grant ends control in the window too.
    fn forward(&mut self, send: impl FnOnce(&mut Injector) -> Result<(), InjectError>) {
        if !self.controller.forwarding(self.mode) {
            return;
        }
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        match send(injector) {
            Ok(()) => {}
            Err(InjectError::NotGranted) => {
                if self.controller.tick(Instant::now()) {
                    self.control_changed();
                }
            }
            Err(e) => log(&format!("input not sent: {e}")),
        }
    }

    fn on_pointer_moved(&mut self) {
        if let Some((sx, sy)) = self.session_pointer() {
            self.forward(|injector| injector.motion(sx, sy));
        }
    }

    /// Sends a button to the session. A release always goes out when the
    /// session holds that button, wherever the pointer is. Returns true
    /// when the window must not handle the click itself.
    fn forward_button(&mut self, state: ElementState, button: MouseButton) -> bool {
        if !self.controller.forwarding(self.mode) {
            return false;
        }
        let Some(button) = input_button(button) else {
            return false;
        };
        let held = self
            .controller
            .sink_mut()
            .is_some_and(|injector| injector.held_buttons().any(|b| b == button.number()));
        match state {
            ElementState::Released if held => {
                self.forward(|injector| injector.button(button, false));
                true
            }
            ElementState::Pressed => match self.session_pointer() {
                Some((sx, sy)) => {
                    self.forward(|injector| {
                        injector.motion(sx, sy)?;
                        injector.button(button, true)
                    });
                    true
                }
                None => false,
            },
            ElementState::Released => false,
        }
    }

    fn on_wheel(&mut self, delta: MouseScrollDelta) {
        if self.session_pointer().is_none() {
            return;
        }
        match delta {
            MouseScrollDelta::LineDelta(x, y) => {
                self.forward(|injector| injector.scroll_lines(x as f64, y as f64))
            }
            MouseScrollDelta::PixelDelta(p) => {
                self.forward(|injector| injector.scroll_pixels(p.x, p.y))
            }
        }
    }

    /// Sends a key to the session while controlling. Composed text goes as
    /// text; named keys, modifiers and chords go as keys.
    fn on_key(&mut self, event: KeyEvent) {
        let physical = event.physical_key;
        if event.state == ElementState::Released {
            match self.keys.remove(&physical) {
                Some(Sent::Key(keysym)) => self.forward(|i| i.key(keysym, false)),
                Some(Sent::Char(c)) => self.forward(|i| i.key_char(c, false)),
                Some(Sent::Text | Sent::Kept) | None => {}
            }
            return;
        }
        // The paste shortcut never reaches the session, even when its
        // modifiers change before release, and a repeat starts no second read.
        if matches!(self.keys.get(&physical), Some(Sent::Kept)) {
            return;
        }
        if self.is_paste_shortcut(&event) {
            if !event.repeat {
                self.keys.insert(physical, Sent::Kept);
                self.start_paste();
            }
            return;
        }
        let state = self.modifiers.state();
        let chord = state.control_key() || state.alt_key() || state.super_key();
        let sent = if let Some(keysym) = named_keysym(&event.logical_key, event.location) {
            self.forward(|i| i.key(keysym, true));
            Sent::Key(keysym)
        } else if let Key::Dead(_) = event.logical_key {
            // The host composes dead keys into the next key's text.
            return;
        } else if let Some(text) = event.text.as_ref().filter(|t| !chord && is_text(t)) {
            let text = text.to_string();
            self.forward(|i| i.type_text(&text));
            Sent::Text
        } else if let Some(c) = single_char(&event.logical_key) {
            self.forward(|i| i.key_char(c, true));
            Sent::Char(c)
        } else {
            return;
        };
        self.keys.insert(physical, sent);
    }

    fn on_focus_changed(&mut self, focused: bool) {
        self.focused = focused;
        if !focused {
            self.on_focus_lost();
        }
        // The focus ring shows only in a focused window.
        if self.focus_visible {
            self.damage_all();
        }
    }

    fn on_focus_lost(&mut self) {
        self.keys.clear();
        if self.controller.controlling() {
            self.controller.release_held();
        }
    }

    fn on_command(&mut self, command: Command) {
        match command {
            Command::SetMode { mode, size } => match mode {
                HostMode::Thumbnail => {
                    let size = size.unwrap_or_else(|| self.thumbnail_logical());
                    self.set_mode(Mode::Thumbnail, Some(size));
                }
                HostMode::Expanded => {
                    let size = size.or_else(|| {
                        (self.config.placement == Placement::SelfPlaced)
                            .then(|| self.expanded_logical())
                    });
                    self.set_mode(Mode::Expanded, size);
                }
            },
            Command::Status(code) => self.set_status(Some(code)),
            Command::SessionEnded => self.end_session(),
            Command::Shutdown => self.quit(),
            Command::Pulse { x, y } => self.start_pulse(x, y, Instant::now()),
            Command::MobileGesture(cmd) => self.start_mobile_gesture(cmd, Instant::now()),
            Command::SetTitle { title } => self.set_title(title),
            Command::SetHidden { hidden } => self.apply_user_hidden(hidden, false),
            Command::SetStackInfo {
                count,
                fanned,
                front,
            } => self.set_stack_info(count, fanned, front),
            Command::Unknown(name) => log(&format!("ignored unknown command {name:?}")),
            command @ (Command::Attention { .. }
            | Command::ClearAttention
            | Command::Grant { .. }
            | Command::Revoke { .. }) => {
                let effects = self
                    .controller
                    .on_command(&command, self.mode, Instant::now());
                self.control_changed();
                for effect in effects {
                    match effect {
                        Effect::Emit(event) => emit(&event),
                        Effect::Expand => {
                            if self.mode == Mode::Thumbnail {
                                self.expand();
                            }
                        }
                    }
                }
            }
        }
    }

    fn clear_agent_motion(&mut self) {
        self.click = None;
        if self.mobile_gesture.as_ref().is_some_and(|g| g.cmd.agent) {
            self.mobile_gesture = None;
        }
        self.cursor_moved = None;
        self.cursor_glide = None;
        let touch = self.touch.sprite.drawn();
        for r in [self.sprite.drawn(), touch] {
            self.damage_rows(r.y, r.bottom());
        }
        // Grant renewals and notes come here while the person controls;
        // their own cursor stays. A pause or an end clears it in sync_cursor.
        if !(self.controller.controlling() && self.sprite.material() == Material::Marble) {
            self.sprite.clear();
        }
        if self.mobile_gesture.is_none() {
            self.touch.sprite.clear();
        }
    }

    fn start_mobile_gesture(&mut self, cmd: MobileGestureCmd, now: Instant) {
        if self.ended || self.control.is_paused() || (cmd.agent && self.controller.controlling()) {
            return;
        }
        let duration = Duration::from_millis(cmd.duration_ms as u64);
        self.mobile_gesture = Some(ActiveMobileGesture {
            cmd,
            started: now,
            duration,
            next_frame: now,
        });
        if let Some(gesture) = self.touch_gesture(now) {
            self.touch
                .start(&gesture, duration, now, self.reduced_motion);
        }
        self.drive_touch(now);
        self.sync_touch(now);
        self.damage_rows(self.image.y, self.image.bottom());
    }

    fn touch_gesture(&self, now: Instant) -> Option<crate::ui::mobile_cursor::MobileGesture> {
        self.mobile_gesture
            .as_ref()?
            .to_overlay(self.session, self.image, now)
    }

    fn drive_touch(&mut self, now: Instant) {
        let Some(progress) = self.mobile_gesture.as_ref().map(|g| g.progress(now)) else {
            return;
        };
        if let Some(gesture) = self.touch_gesture(now) {
            let (scale, reduced) = (self.metrics.scale, self.reduced_motion);
            self.touch.drive(&gesture, progress, scale, now, reduced);
        }
    }

    /// Repaints the touch cursor. True while it needs more frames.
    fn sync_touch(&mut self, now: Instant) -> bool {
        let old = self.touch.sprite.drawn();
        if self.image.is_empty() || self.user_hidden || self.ended {
            self.touch.sprite.clear();
            self.damage_rows(old.y, old.bottom());
            return false;
        }
        let (step, changed) = self.touch.sprite.advance(self.image, now);
        if changed {
            for r in [old, self.touch.sprite.drawn()] {
                self.damage_rows(r.y, r.bottom());
            }
        }
        step != Step::Rest
    }

    fn tick_touch(&mut self, now: Instant) -> Option<Instant> {
        if self.touch_frame.is_some_and(|at| now < at) {
            return self.touch_frame;
        }
        self.drive_touch(now);
        let more = self.sync_touch(now);
        self.touch_frame = more.then(|| now + cursor::FRAME);
        self.touch_frame
    }

    fn tick_mobile_gesture(&mut self, now: Instant) -> Option<Instant> {
        let (done, frame_due, next_frame) = {
            let active = self.mobile_gesture.as_mut()?;
            if active.done(now) {
                (true, true, None)
            } else if now >= active.next_frame {
                active.next_frame = (now + ANIM_FRAME).min(active.started + active.duration);
                (false, true, Some(active.next_frame))
            } else {
                (false, false, Some(active.next_frame))
            }
        };
        if done {
            self.drive_touch(now);
            self.mobile_gesture = None;
            self.touch.lift();
            self.touch_frame = None;
        }
        if frame_due {
            self.damage_rows(self.image.y, self.image.bottom());
        }
        next_frame
    }

    /// Presses the cursor at a session pixel and rings there. Away from the
    /// cursor only the ring shows. There is none while the human holds
    /// control or after the session ended.
    fn start_pulse(&mut self, x: u32, y: u32, now: Instant) {
        if self.controller.controlling() || self.ended || self.control.is_paused() {
            return;
        }
        if self.session.0 == 0 || self.session.1 == 0 {
            log("ignored a pulse for a session without pixels");
            return;
        }
        // A point past the edge moves to the edge, as X moves the pointer there.
        let (x, y) = (x.min(self.session.0 - 1), y.min(self.session.1 - 1));
        let pos = (x as i32, y as i32);
        let here = self.cursor.is_some() && pos == self.cursor_pos;
        // A late pulse for an earlier action cannot rewind a newer move.
        if here && self.cursor_glide.take().is_some() {
            self.cursor_warp = true;
        }
        self.sprite.release();
        self.click = Some(Click {
            pos,
            start: now,
            held: here,
        });
        self.cursor_moved = Some(now);
        self.sync_cursor(now);
        if here && self.cursor_hot(now).is_some() {
            self.sprite.press(now);
        } else if !self.image.is_empty() {
            // The middle of the session pixel.
            let at = geometry::view_point(
                self.image,
                self.session.0,
                self.session.1,
                x as f64 + 0.5,
                y as f64 + 0.5,
            );
            self.sprite.ring(at, self.metrics.scale, now);
        }
        self.sync_cursor(now);
        self.cursor_frame = None;
        self.request_redraw();
    }

    /// The status pill text: the host's status first, then a control note.
    fn status_text(&self) -> Option<&'static str> {
        self.status
            .map(StatusCode::text)
            .or_else(|| self.controller.note().map(|note| note.text()))
    }

    /// Takes what the capture thread produced since the last call.
    fn on_capture(&mut self) {
        self.capture_pending.store(false, Ordering::SeqCst);
        let (dirty, cursor, ended) = {
            let mut s = self.shared.lock().unwrap();
            let cursor = std::mem::take(&mut s.cursor_changed)
                .then(|| (s.cursor.clone(), s.cursor_pos, s.dragging));
            (s.dirty.take(), cursor, s.ended)
        };
        if let Some(dirty) = dirty {
            self.src_dirty = Some(self.src_dirty.map_or(dirty, |d| d.union(&dirty)));
            let was_connected = self.have_frame;
            self.have_frame = true;
            if self.status == Some(StatusCode::Connecting) {
                self.set_status(None);
            }
            if was_connected {
                self.note_frame_activity(Instant::now());
            }
            self.request_redraw();
        }
        if let Some((image, pos, dragging)) = cursor {
            // A drag already contains a sampled trajectory. Keep the tip
            // aligned with the object even across dropped capture frames.
            if dragging {
                self.cursor_glide = None;
                self.snap_next_cursor = true;
            }
            self.update_cursor(image, pos);
        }
        if let Some(reason) = ended {
            if !self.ended {
                emit(&Event::SessionEnded { reason });
                self.end_session();
            }
        }
    }

    fn update_cursor(&mut self, image: Option<Arc<CursorImage>>, pos: (i32, i32)) {
        let watching = !self.control.is_paused() && !self.controller.controlling() && !self.ended;
        if !watching || image.is_none() || self.banner.is_some() {
            self.cursor_glide = None;
        } else if self.cursor.is_some() && self.cursor_pos != pos {
            let now = Instant::now();
            self.cursor_moved = Some(now);
            // Host events can also arrive before the matching X11 capture.
            let clicked = self
                .click
                .is_some_and(|c| c.pos == pos && now < c.start + cursor::RING);
            self.cursor_warp |= clicked;
            self.cursor_glide = if self.reduced_motion || self.snap_next_cursor || clicked {
                None
            } else {
                cursor::Glide::new(self.displayed_cursor(now), pos, now)
            };
        }
        self.snap_next_cursor = self.control.is_paused();
        self.cursor = image;
        self.cursor_pos = pos;
        self.sync_cursor(Instant::now());
        self.cursor_frame = None;
    }

    fn displayed_cursor(&self, now: Instant) -> (f64, f64) {
        let pos = self.cursor_pos;
        self.cursor_glide
            .as_ref()
            .map_or((pos.0 as f64, pos.1 as f64), |g| g.position(pos, now))
    }

    /// Where the cursor's tip is in the window, if one shows.
    fn cursor_hot(&self, now: Instant) -> Option<(f64, f64)> {
        if self.image.is_empty() || self.user_hidden || self.banner.is_some() || self.ended {
            return None;
        }
        if self.session_pointer().is_some() {
            return self.pointer;
        }
        self.cursor.as_ref()?;
        let (x, y) = self.displayed_cursor(now);
        Some(geometry::view_point(
            self.image,
            self.session.0,
            self.session.1,
            x,
            y,
        ))
    }

    fn is_halted(&self) -> bool {
        self.ended || self.control.is_paused()
    }

    /// The agent's hotspot and how long ago it moved there, while the name shows.
    fn cursor_badge(&self, now: Instant) -> Option<((f64, f64), Duration)> {
        self.cursor_hot(now)
            .and(self.sprite.hot())
            .zip(self.cursor_moved)
            .filter(|_| !self.controller.controlling())
            .map(|(hot, at)| (hot, now.saturating_duration_since(at)))
    }

    /// Feeds the sprite and repaints it. True while it needs more frames.
    fn sync_cursor(&mut self, now: Instant) -> bool {
        if let Some(click) = &mut self.click {
            if click.held && now >= click.start + cursor::PRESS {
                click.held = false;
                self.sprite.release();
            }
        }
        let old = self.sprite.drawn();
        let covered = self.user_hidden || self.banner.is_some();
        if self.image.is_empty() || covered || self.is_halted() {
            self.sprite.clear();
            self.damage_rows(old.y, old.bottom());
            return false;
        }
        if let Some(hot) = self.cursor_hot(now) {
            // The agent's kite has the dark core, the person's the marble one.
            let material = if self.controller.controlling() {
                Material::Marble
            } else {
                Material::Obsidian
            };
            self.sprite.style(material, self.reduced_motion);
            let shape = self
                .cursor
                .as_ref()
                .and_then(|c| mark::read(&c.pixels, c.width as usize))
                .unwrap_or_default();
            let warp = std::mem::take(&mut self.cursor_warp);
            self.sprite.place(hot, self.metrics.scale, shape, warp, now);
        } else {
            self.sprite.hide();
        }
        let (step, changed) = self.sprite.advance(self.image, now);
        if changed {
            for r in [old, self.sprite.drawn()] {
                self.damage_rows(r.y, r.bottom());
            }
        }
        step != Step::Rest
    }

    fn tick_cursor(&mut self, now: Instant) -> Option<Instant> {
        let release = self
            .click
            .filter(|c| c.held)
            .map(|c| c.start + cursor::PRESS);
        let due = release.is_some_and(|at| now >= at);
        if !due && self.cursor_frame.is_some_and(|at| now < at) {
            return [self.cursor_frame, release].into_iter().flatten().min();
        }
        if self.cursor_glide.as_ref().is_some_and(|g| now >= g.end()) {
            self.cursor_glide = None;
        }
        let more = self.sync_cursor(now);
        let spinning = self.cursor_glide.is_none()
            && !self.controller.controlling()
            && self.sprite.shape() == Shape::Busy
            && !self.sprite.has_clicks();
        self.cursor_frame = (more || self.cursor_glide.is_some())
            .then(|| now + if spinning { SPIN_FRAME } else { cursor::FRAME });
        let release = release.filter(|_| !due);
        [self.cursor_frame, release].into_iter().flatten().min()
    }

    fn tick_badge(&mut self, now: Instant) -> Option<Instant> {
        let start = self.cursor_moved? + cursor::HOLD;
        if now < start {
            return Some(start);
        }
        if now >= self.next_badge {
            let r = self.sprite.drawn();
            self.damage_rows(r.y, r.bottom());
            self.next_badge = now + ANIM_FRAME;
            if now >= start + cursor::FADE {
                self.cursor_moved = None;
                return None;
            }
        }
        Some(self.next_badge)
    }

    fn tick_presence(&mut self, now: Instant) -> Option<Instant> {
        if self.control.is_paused() || (!self.controller.controlling() && self.banner.is_none()) {
            return None;
        }
        if let Some(b) = &self.banner {
            if b.compact || self.step >= ui::radar::LAST {
                return None;
            }
            if now >= self.next_step {
                // Radar's 1820 ms gesture, sampled at 30 intervals.
                let interval = ui::radar::INTERVAL;
                let steps =
                    1 + now.duration_since(self.next_step).as_micros() / interval.as_micros();
                self.step = (self.step + steps as u64).min(ui::radar::LAST);
                self.next_step += interval * steps as u32;
                self.damage_rows(b.rect.y, b.rect.bottom());
            }
        } else if now >= self.next_step {
            self.next_step = now + Duration::from_millis(125);
            let h = self.size.height as i32;
            self.damage_rows(h - self.metrics.round(72.0) as i32, h);
        }
        Some(self.next_step)
    }

    fn draw(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        if w == 0 || h == 0 || self.canvas.len() < (w * h) as usize {
            return;
        }

        self.rescale_dirty_rows();

        let (y0, y1) = self.damage.take().unwrap_or((0, h as i32));
        self.compose(y0, y1);

        let Some(surface) = self.surface.as_mut() else {
            return;
        };
        let mut buffer = match surface.buffer_mut() {
            Ok(buffer) => buffer,
            Err(e) => {
                log(&format!("cannot get the window buffer: {e}"));
                return;
            }
        };
        let (y0, y1) = if buffer.age() == 1 {
            (y0, y1)
        } else {
            (0, h as i32)
        };
        let range = (y0 as usize * w as usize)..(y1 as usize * w as usize);
        buffer[range.clone()].copy_from_slice(&self.canvas[range]);
        if let Some(window) = &self.window {
            window.pre_present_notify();
        }
        let damage = softbuffer::Rect {
            x: 0,
            y: y0 as u32,
            width: NonZeroU32::new(w).expect("nonzero"),
            height: NonZeroU32::new((y1 - y0) as u32).expect("nonzero"),
        };
        if let Err(e) = buffer.present_with_damage(&[damage]) {
            log(&format!("cannot present: {e}"));
            return;
        }

        if !self.ready_sent && (self.have_frame || self.ended) {
            self.ready_sent = true;
            emit(&Event::Ready {
                version: args::VERSION.into(),
                pid: std::process::id(),
                backend: self.backend,
                scale: self.metrics.scale,
            });
        }
    }

    fn rescale_dirty_rows(&mut self) {
        // Rescale only the session rectangle that changed.
        if let Some(scaler) = &mut self.scaler {
            let (cols, rows) = if self.rescale_all {
                (0..self.image.w, 0..self.image.h)
            } else if let Some(d) = self.src_dirty {
                (
                    scaler.dst_cols_for(d.x.max(0) as u32..d.right().max(0) as u32),
                    scaler.dst_rows_for(d.y.max(0) as u32..d.bottom().max(0) as u32),
                )
            } else {
                (0..0, 0..0)
            };
            if !cols.is_empty() && !rows.is_empty() {
                let shared = self.shared.clone();
                let s = shared.lock().unwrap();
                scaler.scale_rect(
                    &s.frame.pixels,
                    s.frame.width as usize,
                    &mut self.scaled,
                    self.image.w as usize,
                    cols,
                    rows.clone(),
                );
                drop(s);
                let top = self.image.y;
                self.add_damage(top + rows.start as i32, top + rows.end as i32);
            }
        }
        self.rescale_all = false;
        self.src_dirty = None;
    }

    fn bar_state(&self, elapsed: Option<u64>) -> BarState {
        BarState {
            hover: self.hover,
            pressed: self.pressed,
            elapsed,
            mode: self.mode_switch,
        }
    }

    /// Repaint only damaged rows, including the overlays above them.
    fn compose(&mut self, y0: i32, y1: i32) {
        let (w, h) = (self.size.width, self.size.height);
        let frame = Rect::new(0, 0, w, h);
        let clip = Rect::new(0, y0, w, (y1 - y0) as u32);
        let now = Instant::now();
        let status = self.status_text().filter(|_| !self.user_hidden);
        let border_status = self.thumbnail_border();
        let hover_t = self.hover_anim.value;
        let m = self.metrics;
        let badge = self.cursor_badge(now);
        let gutter = self.control_gutter();
        let hold = gutter.and_then(|_| self.controller.hold_display(now));
        let focus_ring = self.focus_rect();
        let bar_state = self.bar_state(hold.map(|c| c.0));
        let mut canvas = Canvas::new(&mut self.canvas, w, h, clip);
        canvas.fill(
            clip,
            if self.user_hidden {
                palette::SURFACE_1
            } else {
                palette::SURFACE
            },
        );
        if !self.user_hidden {
            canvas.blit(self.image, &self.scaled, self.image.w as usize);
            canvas.clip = clip.intersect(&self.image);
            self.sprite.draw(&mut canvas);
            if let Some((hot, age)) = badge {
                let shape = self.sprite.shape();
                cursor::label(
                    &mut canvas,
                    &mut self.text,
                    m,
                    (hot, self.image),
                    (age, shape),
                );
            }
            draw_mobile_overlay(
                &mut canvas,
                &mut self.text,
                m,
                self.mobile_gesture.as_ref(),
                MobileOverlayCtx {
                    image: self.image,
                    session: self.session,
                    now,
                    reduced_motion: self.reduced_motion,
                },
            );
            self.touch.sprite.draw(&mut canvas);
        }
        // Hidden cards have no banner or control bar.
        let control_clip = gutter.map_or(clip, |area| clip.intersect(&area));
        canvas.clip = control_clip;
        if let Some(banner) = &self.banner {
            draw_banner(
                &mut canvas,
                banner,
                self.image,
                &mut self.text,
                (m, self.hover, self.pressed, self.step),
            );
        }
        if let Some(card) = &self.request_card {
            canvas.clip = clip;
            card.draw(&mut canvas, m, &mut self.text, self.hover, self.pressed);
            canvas.clip = control_clip;
        }
        if let Some(bar) = &self.bar {
            bar.draw(&mut canvas, m, &mut self.text, bar_state);
        }
        if let Some(label) = status {
            let rect = ui::status_rect(frame, label, m, &mut self.text);
            // Float transient messages without moving the guest under the pointer.
            canvas.clip = clip;
            ui::draw_status(&mut canvas, rect, label, m, &mut self.text);
            canvas.clip = control_clip;
        }
        if let Some(strip) = &self.strip {
            strip.draw(
                &mut canvas,
                self.metrics,
                &mut self.text,
                self.hover,
                self.pressed,
                hover_t,
            );
        }
        if let Some(status) = border_status {
            ui::draw_thumbnail_border(&mut canvas, frame, m, status, hover_t);
        }
        draw_lease_fuse(&mut canvas, frame, m, hold.map(|(_, f)| f));
        if let Some(rect) = focus_ring {
            canvas.clip = clip;
            ui::draw_focus_ring(&mut canvas, rect, m);
        }
        if let Some(tooltip) = &self.tooltip {
            canvas.clip = clip;
            tooltip.draw(&mut canvas, m, &mut self.text, self.tip_fade.value);
        }
        canvas.round_frame(frame, m.px(22.0));
    }
}

fn draw_banner(
    canvas: &mut Canvas<'_>,
    banner: &Banner,
    image: Rect,
    text: &mut Text,
    (m, hover, pressed, step): (Metrics, Option<Button>, Option<Button>, u64),
) {
    if !banner.compact {
        canvas.round_frame(image, m.px(22.0));
        canvas.blend_fill(image, palette::SURFACE, 207);
    }
    banner.draw(canvas, m, text, hover, pressed, step);
}

fn draw_lease_fuse(canvas: &mut Canvas<'_>, frame: Rect, m: Metrics, fraction: Option<f32>) {
    if let Some(fraction) = fraction {
        let width = (fraction * frame.w as f32).round() as u32;
        let height = m.round(2.0).max(2);
        canvas.fill(
            Rect::new(0, frame.h as i32 - height as i32, width, height),
            palette::EMBER,
        );
    }
}

impl ApplicationHandler<UserEvent> for App {
    fn new_events(&mut self, _event_loop: &ActiveEventLoop, cause: StartCause) {
        if let StartCause::ResumeTimeReached { .. } = cause {
            if self
                .redraw_since
                .is_some_and(|t| t.elapsed() >= HIDDEN_AFTER)
                && !self.hidden
            {
                self.hidden = true;
                self.update_pause();
            }
        }
    }

    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        if let Err(e) = self.create_window(event_loop) {
            self.exit = Some(fatal(
                EXIT_NO_WINDOW_SYSTEM,
                "window",
                &format!("cannot open the viewer window: {e}"),
            ));
            event_loop.exit();
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::Command(command) => self.on_command(command),
            UserEvent::Capture => self.on_capture(),
            UserEvent::StdinClosed => self.quit(),
            UserEvent::Clipboard { id, result } => self.on_clipboard(id, result),
            UserEvent::PasteStep => self.paste_step(),
            UserEvent::SessionCopied(owned) => self.start_copy(owned),
            UserEvent::Copied(result) => self.on_copied(result),
        }
        if self.exit.is_some() {
            event_loop.exit();
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => self.close(),
            WindowEvent::Resized(size) => {
                if size != self.size {
                    self.size = size;
                    self.relayout();
                }
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.metrics = Metrics {
                    scale: scale_factor,
                };
                self.relayout();
            }
            WindowEvent::Occluded(occluded) => {
                self.occluded = occluded;
                self.update_pause();
            }
            WindowEvent::RedrawRequested => {
                self.redraw_since = None;
                if self.hidden {
                    self.hidden = false;
                    self.update_pause();
                }
                self.draw();
            }
            WindowEvent::CursorEntered { .. } => self.on_cursor_entered(),
            WindowEvent::CursorMoved { position, .. } => {
                self.on_cursor_moved(position.x, position.y)
            }
            WindowEvent::CursorLeft { .. } => self.on_cursor_left(),
            WindowEvent::MouseInput { state, button, .. } => self.on_mouse(state, button),
            WindowEvent::MouseWheel { delta, .. } => self.on_wheel(delta),
            WindowEvent::ModifiersChanged(modifiers) => self.modifiers = modifiers,
            WindowEvent::Focused(focused) => self.on_focus_changed(focused),
            WindowEvent::Ime(Ime::Commit(text)) => {
                if is_text(&text) {
                    self.forward(|i| i.type_text(&text));
                }
            }
            // All keys, Esc too, go to the session while controlling.
            WindowEvent::KeyboardInput { event, .. } if self.controller.controlling() => {
                self.on_key(event)
            }
            WindowEvent::KeyboardInput {
                event:
                    KeyEvent {
                        logical_key: Key::Named(NamedKey::Escape),
                        state: ElementState::Pressed,
                        repeat: false,
                        ..
                    },
                ..
            } => match self.mode {
                Mode::Fullscreen => self.toggle_fullscreen(),
                Mode::Expanded => self.collapse(),
                Mode::Thumbnail => {}
            },
            WindowEvent::KeyboardInput {
                ref event,
                is_synthetic,
                ..
            } if self.on_focus_key(event, is_synthetic) => {}
            WindowEvent::KeyboardInput { ref event, .. } if self.is_hide_shortcut(event) => {
                if self.modifiers.state().shift_key() {
                    emit(&Event::StackHiddenRequested {
                        hidden: !self.user_hidden,
                    });
                } else {
                    self.set_user_hidden(!self.user_hidden);
                }
            }
            _ => {}
        }
        if self.exit.is_some() {
            event_loop.exit();
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if let Some(device) = &mut self.data_device {
            device.track();
        }
        let now = Instant::now();
        if self.controller.tick(now) {
            self.control_changed();
        }
        let mut deadline = self
            .redraw_since
            .filter(|_| !self.hidden)
            .map(|t| t + HIDDEN_AFTER);
        for next in [
            self.refresh_x11_pause(now),
            self.check_paste_read(now),
            self.controller.deadline(),
            self.tick_mobile_gesture(now),
            self.tick_cursor(now),
            self.tick_touch(now),
            self.tick_hover(now),
            self.tick_tooltip(now),
            self.tick_activity(now),
            self.tick_presence(now),
            self.tick_badge(now),
            self.tick_mode_switch(now),
        ]
        .into_iter()
        .flatten()
        {
            deadline = Some(deadline.map_or(next, |t| t.min(next)));
        }
        event_loop.set_control_flow(deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }
}

impl Paste {
    fn lease(&self) -> &str {
        match self {
            Paste::Reading { lease, .. } | Paste::Typing { lease, .. } => lease,
        }
    }
}

fn refusal_note(refusal: Refusal) -> Note {
    match refusal {
        Refusal::Empty => Note::NothingToPaste,
        Refusal::TooLong => Note::PasteTooLong,
        Refusal::Unavailable => Note::PasteUnavailable,
    }
}

/// What a held physical key sent, so its release matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sent {
    Key(u32),
    Char(char),
    /// Text is typed on press; its release sends nothing.
    Text,
    /// The paste shortcut: its repeats and release send nothing.
    Kept,
}

fn input_button(button: MouseButton) -> Option<input::Button> {
    Some(match button {
        MouseButton::Left => input::Button::Left,
        MouseButton::Middle => input::Button::Middle,
        MouseButton::Right => input::Button::Right,
        MouseButton::Back => input::Button::Back,
        MouseButton::Forward => input::Button::Forward,
        MouseButton::Other(_) => return None,
    })
}

fn is_text(text: &str) -> bool {
    !text.is_empty() && !text.chars().any(char::is_control)
}

fn single_char(key: &Key) -> Option<char> {
    let Key::Character(s) = key else {
        return None;
    };
    let mut chars = s.chars();
    let c = chars.next()?;
    (chars.next().is_none() && !c.is_control()).then_some(c)
}

/// The keysym of a named or modifier key.
fn named_keysym(key: &Key, location: KeyLocation) -> Option<u32> {
    let Key::Named(key) = key else {
        return None;
    };
    let right = location == KeyLocation::Right;
    let pick = |left, right_sym| if right { right_sym } else { left };
    Some(match key {
        NamedKey::Enter => named::RETURN,
        NamedKey::Tab => named::TAB,
        NamedKey::Space => 0x20,
        NamedKey::Backspace => named::BACKSPACE,
        NamedKey::Escape => named::ESCAPE,
        NamedKey::Delete => named::DELETE,
        NamedKey::Insert => named::INSERT,
        NamedKey::Home => named::HOME,
        NamedKey::End => named::END,
        NamedKey::PageUp => named::PAGE_UP,
        NamedKey::PageDown => named::PAGE_DOWN,
        NamedKey::ArrowLeft => named::LEFT,
        NamedKey::ArrowRight => named::RIGHT,
        NamedKey::ArrowUp => named::UP,
        NamedKey::ArrowDown => named::DOWN,
        NamedKey::Shift => pick(named::SHIFT_L, named::SHIFT_R),
        NamedKey::Control => pick(named::CONTROL_L, named::CONTROL_R),
        NamedKey::Alt => pick(named::ALT_L, named::ALT_R),
        NamedKey::Super | NamedKey::Meta => pick(named::SUPER_L, named::SUPER_R),
        NamedKey::AltGraph => named::ISO_LEVEL3_SHIFT,
        NamedKey::CapsLock => named::CAPS_LOCK,
        NamedKey::NumLock => named::NUM_LOCK,
        NamedKey::F1 => keysyms::function_key(1)?,
        NamedKey::F2 => keysyms::function_key(2)?,
        NamedKey::F3 => keysyms::function_key(3)?,
        NamedKey::F4 => keysyms::function_key(4)?,
        NamedKey::F5 => keysyms::function_key(5)?,
        NamedKey::F6 => keysyms::function_key(6)?,
        NamedKey::F7 => keysyms::function_key(7)?,
        NamedKey::F8 => keysyms::function_key(8)?,
        NamedKey::F9 => keysyms::function_key(9)?,
        NamedKey::F10 => keysyms::function_key(10)?,
        NamedKey::F11 => keysyms::function_key(11)?,
        NamedKey::F12 => keysyms::function_key(12)?,
        _ => return None,
    })
}

// X11 can unmap or iconify without a winit resize or occlusion event.
struct X11Visibility {
    conn: RustConnection,
    window: u32,
    wm_state: u32,
}

impl X11Visibility {
    fn connect(window: u32) -> Option<Self> {
        let (conn, _) = x11rb::connect(None).ok()?;
        Self::new(conn, window)
    }

    fn new(conn: RustConnection, window: u32) -> Option<Self> {
        let wm_state = conn
            .intern_atom(false, b"WM_STATE")
            .ok()?
            .reply()
            .ok()?
            .atom;
        Some(Self {
            conn,
            window,
            wm_state,
        })
    }

    fn is_hidden(&self) -> bool {
        let attrs = self
            .conn
            .get_window_attributes(self.window)
            .ok()
            .and_then(|c| c.reply().ok());
        if attrs.is_some_and(|a| a.map_state != MapState::VIEWABLE) {
            return true;
        }
        self.conn
            .get_property(false, self.window, self.wm_state, self.wm_state, 0, 2)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|p| p.value32().and_then(|mut values| values.next()))
            == Some(3)
    }
}

#[cfg(test)]
#[path = "app_tests.rs"]
mod tests;
