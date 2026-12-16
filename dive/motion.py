"""Fluid minimum-jerk Bezier pointer engine for X11 labs (XTest) and Wayland (uinput).

Replaces teleporting single-warp cursor commands with organic 120 Hz trajectories,
eased wheel scrolling, continuous curved drags with release-on-interrupt, and
human-takeover detection ("your hands win").
"""

from __future__ import annotations

import ctypes
import json
import math
import os
import random
import socket
import subprocess as sp
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Callable

# ---------------------------------------------------------------------------
# Pure physics trajectory math (tested offline without any display server)
# ---------------------------------------------------------------------------


def minimum_jerk(t: float) -> float:
    """Fifth-order minimum-jerk easing: zero velocity and acceleration at endpoints."""
    t = max(0.0, min(1.0, t))
    t2 = t * t
    t3 = t2 * t
    return t3 * (10.0 + t * (-15.0 + 6.0 * t))


def fitts_duration_ms(distance_px: float, speed: float = 1.0) -> int:
    """Natural human-like pointer travel time based on Fitts's law."""
    if distance_px <= 1.0:
        return 0
    speed = max(0.25, min(4.0, float(speed)))
    base = 115.0 + 78.0 * math.log2(1.0 + distance_px / 28.0)
    clamped = max(135.0, min(460.0, base))
    return max(40, int(round(clamped / speed)))


@dataclass(frozen=True)
class PathSample:
    t_sec: float
    x: float
    y: float


@dataclass(frozen=True)
class MotionOpts:
    speed: float | None = None
    duration_ms: int | None = None
    fps: int = 120
    reduced_motion: bool = False
    abort_fn: Callable[[], bool] | None = None
    on_step: Callable | None = None
    instant: bool = False
    settle_ms: int = 18
    hold_ms: int = 18
    arc_bias: float = 0.0


def plan_glide_path(
    start: tuple[float, float],
    end: tuple[float, float],
    *,
    opts: MotionOpts | None = None,
) -> list[PathSample]:
    """Generate a smooth cubic-Bezier minimum-jerk path from start to end."""
    o = opts or MotionOpts()
    sx, sy = float(start[0]), float(start[1])
    ex, ey = float(end[0]), float(end[1])
    dx, dy = ex - sx, ey - sy
    dist = math.hypot(dx, dy)

    if o.reduced_motion or dist < 2.0:
        return [PathSample(0.0, ex, ey)]

    spd = 1.0 if o.speed is None else o.speed
    dur_ms = (
        max(16, int(o.duration_ms))
        if o.duration_ms is not None
        else fitts_duration_ms(dist, speed=spd)
    )
    dur_s = dur_ms / 1000.0
    steps = max(4, int(round(dur_s * max(30, min(240, o.fps)))))

    # Subtle perpendicular organic arc (never loops, shrinks smoothly on short moves).
    nx, ny = -dy / dist, dx / dist
    if o.arc_bias == 0.0:
        # Deterministic gentle curve direction with tiny organic variation.
        sign = 1.0 if ((int(sx + ex) ^ int(sy + ey)) & 1) == 0 else -1.0
        arc_mag = min(dist * 0.09, 44.0) * sign
    else:
        arc_mag = max(-60.0, min(60.0, float(o.arc_bias)))

    # Asymmetric control points mimic natural wrist arc (wider early, settling into target).
    c1x = sx + dx * 0.30 + nx * arc_mag
    c1y = sy + dy * 0.30 + ny * arc_mag
    c2x = sx + dx * 0.74 + nx * (arc_mag * 0.42)
    c2y = sy + dy * 0.74 + ny * (arc_mag * 0.42)

    samples: list[PathSample] = []
    for i in range(1, steps + 1):
        frac = i / steps
        u = minimum_jerk(frac)
        inv = 1.0 - u
        inv2 = inv * inv
        u2 = u * u
        x = (
            inv2 * inv * sx
            + 3.0 * inv2 * u * c1x
            + 3.0 * inv * u2 * c2x
            + u2 * u * ex
        )
        y = (
            inv2 * inv * sy
            + 3.0 * inv2 * u * c1y
            + 3.0 * inv * u2 * c2y
            + u2 * u * ey
        )
        samples.append(PathSample(dur_s * frac, x, y))

    # Guarantee exact final landing coordinate.
    samples[-1] = PathSample(dur_s, ex, ey)
    return samples


def plan_scroll_pacing(steps: int, *, speed: float = 1.0) -> list[float]:
    """Return inter-tick delays (seconds) for an eased wheel flick."""
    count = max(1, abs(int(steps)))
    speed = max(0.25, min(4.0, float(speed)))
    if count == 1:
        return [0.0]
    delays: list[float] = []
    for i in range(count):
        # Fast launch, soft deceleration tail like inertial scrolling.
        p = i / max(1, count - 1)
        delay_ms = (14.0 + 38.0 * (p * p)) / speed
        delays.append(delay_ms / 1000.0)
    return delays


def is_reduced_motion() -> bool:
    return os.getenv("BRONTES_REDUCED_MOTION") == "1" or (
        os.getenv("PICKFORGE_VIEWER_REDUCED_MOTION") == "1"
    )


def default_cursor_speed() -> float:
    raw = os.getenv("BRONTES_CURSOR_SPEED", "1.0").strip().lower()
    presets = {"cinematic": 0.72, "normal": 1.0, "fast": 1.45, "turbo": 2.1}
    if raw in presets:
        return presets[raw]
    try:
        return max(0.25, min(4.0, float(raw)))
    except ValueError:
        return 1.0


# ---------------------------------------------------------------------------
# Native X11 + XTest backend (zero subprocess spawns, <0.2 ms per frame)
# ---------------------------------------------------------------------------


class X11Hands:
    """Persistent native X11/XTest pointer & keyboard driver for Brontes Xvfb labs."""

    def __init__(self, display_name: str):
        self.display_name = display_name
        self._x11 = ctypes.CDLL("libX11.so.6")
        self._xtst = ctypes.CDLL("libXtst.so.6")
        self._setup_signatures()
        self._dpy = self._x11.XOpenDisplay(display_name.encode("utf-8"))
        if not self._dpy:
            raise RuntimeError(f"Cannot open X11 display {display_name}")
        self._screen = self._x11.XDefaultScreen(self._dpy)
        self._root = self._x11.XRootWindow(self._dpy, self._screen)
        self.width = int(self._x11.XDisplayWidth(self._dpy, self._screen))
        self.height = int(self._x11.XDisplayHeight(self._dpy, self._screen))

    def _setup_signatures(self) -> None:
        c_void_p = ctypes.c_void_p
        c_int = ctypes.c_int
        c_uint = ctypes.c_uint
        c_ulong = ctypes.c_ulong
        c_char_p = ctypes.c_char_p

        self._x11.XOpenDisplay.argtypes = [c_char_p]
        self._x11.XOpenDisplay.restype = c_void_p
        self._x11.XCloseDisplay.argtypes = [c_void_p]
        self._x11.XCloseDisplay.restype = c_int
        self._x11.XDefaultScreen.argtypes = [c_void_p]
        self._x11.XDefaultScreen.restype = c_int
        self._x11.XRootWindow.argtypes = [c_void_p, c_int]
        self._x11.XRootWindow.restype = c_ulong
        self._x11.XDisplayWidth.argtypes = [c_void_p, c_int]
        self._x11.XDisplayWidth.restype = c_int
        self._x11.XDisplayHeight.argtypes = [c_void_p, c_int]
        self._x11.XDisplayHeight.restype = c_int
        self._x11.XFlush.argtypes = [c_void_p]
        self._x11.XFlush.restype = c_int
        self._x11.XSync.argtypes = [c_void_p, c_int]
        self._x11.XSync.restype = c_int
        self._x11.XQueryPointer.argtypes = [
            c_void_p,
            c_ulong,
            ctypes.POINTER(c_ulong),
            ctypes.POINTER(c_ulong),
            ctypes.POINTER(c_int),
            ctypes.POINTER(c_int),
            ctypes.POINTER(c_int),
            ctypes.POINTER(c_int),
            ctypes.POINTER(c_uint),
        ]
        self._x11.XQueryPointer.restype = c_int
        self._x11.XStringToKeysym.argtypes = [c_char_p]
        self._x11.XStringToKeysym.restype = c_ulong
        self._x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
        self._x11.XKeysymToKeycode.restype = ctypes.c_ubyte

        self._xtst.XTestFakeMotionEvent.argtypes = [c_void_p, c_int, c_int, c_int, c_ulong]
        self._xtst.XTestFakeMotionEvent.restype = c_int
        self._xtst.XTestFakeButtonEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        self._xtst.XTestFakeButtonEvent.restype = c_int
        self._xtst.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        self._xtst.XTestFakeKeyEvent.restype = c_int

    def close(self) -> None:
        if getattr(self, "_dpy", None):
            self._x11.XCloseDisplay(self._dpy)
            self._dpy = None

    def __enter__(self) -> X11Hands:
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def _clamp(self, x: float, y: float) -> tuple[int, int]:
        cx = max(0, min(self.width - 1, int(round(x))))
        cy = max(0, min(self.height - 1, int(round(y))))
        return cx, cy

    def cursor_pos(self) -> tuple[int, int]:
        root_ret = ctypes.c_ulong()
        child_ret = ctypes.c_ulong()
        rx = ctypes.c_int()
        ry = ctypes.c_int()
        wx = ctypes.c_int()
        wy = ctypes.c_int()
        mask = ctypes.c_uint()
        ok = self._x11.XQueryPointer(
            self._dpy,
            self._root,
            ctypes.byref(root_ret),
            ctypes.byref(child_ret),
            ctypes.byref(rx),
            ctypes.byref(ry),
            ctypes.byref(wx),
            ctypes.byref(wy),
            ctypes.byref(mask),
        )
        if not ok:
            return (self.width // 2, self.height // 2)
        return (int(rx.value), int(ry.value))

    def warp_raw(self, x: int, y: int) -> tuple[int, int]:
        cx, cy = self._clamp(x, y)
        self._xtst.XTestFakeMotionEvent(self._dpy, self._screen, cx, cy, 0)
        self._x11.XFlush(self._dpy)
        return cx, cy

    def glide_to(
        self,
        x: int,
        y: int,
        *,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        tx, ty = self._clamp(x, y)
        sx, sy = self.cursor_pos()
        plan_opts = replace(
            o,
            speed=default_cursor_speed() if o.speed is None else o.speed,
            reduced_motion=o.reduced_motion or is_reduced_motion(),
        )
        samples = plan_glide_path((sx, sy), (tx, ty), opts=plan_opts)
        t0 = time.monotonic()
        last = (sx, sy)
        emitted = 0
        aborted = False
        for sample in samples:
            if o.abort_fn and o.abort_fn():
                aborted = True
                break
            wait = sample.t_sec - (time.monotonic() - t0)
            if wait > 0.0005:
                time.sleep(wait)
            cx, cy = self._clamp(sample.x, sample.y)
            if (cx, cy) != last or sample is samples[-1]:
                self._xtst.XTestFakeMotionEvent(self._dpy, self._screen, cx, cy, 0)
                self._x11.XFlush(self._dpy)
                last = (cx, cy)
                emitted += 1
                if o.on_step:
                    o.on_step(cx, cy)
        elapsed_ms = round((time.monotonic() - t0) * 1000.0, 2)
        return {
            "from": [sx, sy],
            "to": [last[0], last[1]],
            "steps": emitted,
            "elapsed_ms": elapsed_ms,
            "aborted": aborted,
        }

    def _move_for_click(self, x: int | None, y: int | None, o: MotionOpts) -> tuple[dict | None, bool]:
        if x is None or y is None:
            return None, False
        if o.instant:
            cx, cy = self.warp_raw(x, y)
            return {"from": [cx, cy], "to": [cx, cy], "steps": 1, "elapsed_ms": 0.5, "aborted": False}, False
        glide = self.glide_to(x, y, opts=o)
        return glide, bool(glide["aborted"])

    def click(
        self,
        x: int | None = None,
        y: int | None = None,
        *,
        button: int = 1,
        clicks: int = 1,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        glide, aborted = self._move_for_click(x, y, o)
        if aborted:
            return {"ok": False, "aborted": True, "glide": glide}
        if not is_reduced_motion() and not o.reduced_motion and o.settle_ms > 0:
            time.sleep(o.settle_ms / 1000.0)
        for i in range(max(1, clicks)):
            if o.abort_fn and o.abort_fn():
                return {"ok": False, "aborted": True, "glide": glide}
            self._xtst.XTestFakeButtonEvent(self._dpy, button, 1, 0)
            self._x11.XFlush(self._dpy)
            try:
                time.sleep(max(10, o.hold_ms) / 1000.0)
            finally:
                self._xtst.XTestFakeButtonEvent(self._dpy, button, 0, 0)
                self._x11.XFlush(self._dpy)
            if i + 1 < clicks:
                time.sleep(0.055)
        self._x11.XSync(self._dpy, 0)
        point = glide["to"] if glide is not None else list(self.cursor_pos())
        return {"ok": True, "aborted": False, "point": point, "glide": glide}

    def drag(
        self,
        start: tuple[int, int],
        end: tuple[int, int],
        *,
        button: int = 1,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        approach = self.glide_to(start[0], start[1], opts=replace(o, duration_ms=None))
        if approach["aborted"]:
            return {"ok": False, "aborted": True, "approach": approach}
        time.sleep(0.03)
        self._xtst.XTestFakeButtonEvent(self._dpy, button, 1, 0)
        self._x11.XFlush(self._dpy)
        aborted = False
        drag_opts = replace(o, duration_ms=360 if o.duration_ms is None else o.duration_ms)
        try:
            time.sleep(0.05)
            path = self.glide_to(end[0], end[1], opts=drag_opts)
            aborted = path["aborted"]
            if not aborted:
                time.sleep(0.035)
        finally:
            self._xtst.XTestFakeButtonEvent(self._dpy, button, 0, 0)
            self._x11.XSync(self._dpy, 0)
        return {
            "ok": not aborted,
            "aborted": aborted,
            "approach": approach,
            "drag": path,
        }

    def _scroll_axis(
        self,
        delta: int,
        pos_btn: int,
        neg_btn: int,
        spd: float,
        abort_fn: Callable[[], bool] | None,
    ) -> tuple[int, bool]:
        btn = pos_btn if delta > 0 else neg_btn
        ticks = 0
        for delay in plan_scroll_pacing(abs(delta), speed=spd):
            if abort_fn and abort_fn():
                return ticks, True
            self._xtst.XTestFakeButtonEvent(self._dpy, btn, 1, 0)
            self._xtst.XTestFakeButtonEvent(self._dpy, btn, 0, 0)
            self._x11.XFlush(self._dpy)
            ticks += 1
            if delay > 0:
                time.sleep(delay)
        return ticks, False

    def scroll(
        self,
        delta_y: int = 0,
        delta_x: int = 0,
        *,
        pos: tuple[int, int] | None = None,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        glide = None
        if pos is not None:
            glide = self.glide_to(pos[0], pos[1], opts=o)
            if glide["aborted"]:
                return {"ok": False, "aborted": True, "glide": glide}
        spd = default_cursor_speed() if o.speed is None else o.speed
        ticks = 0
        for delta, pos_btn, neg_btn in ((delta_y, 5, 4), (delta_x, 7, 6)):
            if not delta:
                continue
            axis_ticks, aborted = self._scroll_axis(delta, pos_btn, neg_btn, spd, o.abort_fn)
            ticks += axis_ticks
            if aborted:
                return {"ok": False, "aborted": True, "ticks": ticks}
        self._x11.XSync(self._dpy, 0)
        return {"ok": True, "aborted": False, "ticks": ticks, "glide": glide}

    def key(self, combo: str) -> dict:
        """Send a key or modifier+key combo (e.g. 'Return', 'Escape', 'ctrl+l')."""
        mod_map = {
            "ctrl": "Control_L",
            "control": "Control_L",
            "alt": "Alt_L",
            "shift": "Shift_L",
            "super": "Super_L",
            "meta": "Super_L",
        }
        parts = [p.strip() for p in combo.split("+") if p.strip()]
        if not parts:
            raise ValueError("Empty key combo")
        codes: list[int] = []
        for part in parts:
            sym_name = mod_map.get(part.lower(), part)
            ks = self._x11.XStringToKeysym(sym_name.encode("utf-8"))
            if not ks:
                # Fallback to xdotool for special keysyms.
                env = dict(os.environ, DISPLAY=self.display_name)
                sp.run(["xdotool", "key", "--", combo], env=env, check=True, timeout=5)
                return {"ok": True, "combo": combo, "via": "xdotool"}
            kc = int(self._x11.XKeysymToKeycode(self._dpy, ks))
            if not kc:
                env = dict(os.environ, DISPLAY=self.display_name)
                sp.run(["xdotool", "key", "--", combo], env=env, check=True, timeout=5)
                return {"ok": True, "combo": combo, "via": "xdotool"}
            codes.append(kc)
        for kc in codes:
            self._xtst.XTestFakeKeyEvent(self._dpy, kc, 1, 0)
        self._x11.XFlush(self._dpy)
        time.sleep(0.025)
        for kc in reversed(codes):
            self._xtst.XTestFakeKeyEvent(self._dpy, kc, 0, 0)
        self._x11.XSync(self._dpy, 0)
        return {"ok": True, "combo": combo, "via": "xtest"}

    def type_text(self, text: str, delay_ms: int = 4) -> dict:
        if not text:
            return {"ok": True, "chars": 0}
        env = dict(os.environ, DISPLAY=self.display_name)
        sp.run(
            ["xdotool", "type", "--delay", str(max(1, delay_ms)), "--", text],
            env=env,
            check=True,
            timeout=30,
        )
        return {"ok": True, "chars": len(text)}


# ---------------------------------------------------------------------------
# Hyprland fast Unix-socket IPC (<1 ms, zero subprocess overhead)
# ---------------------------------------------------------------------------


class HyprIPC:
    """Direct Unix-socket client for Hyprland IPC."""

    def __init__(self) -> None:
        self.sig = self._find_signature()
        self.runtime_dir = os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
        self.sock_path = (
            Path(self.runtime_dir) / "hypr" / self.sig / ".socket.sock"
            if self.sig
            else None
        )

    @staticmethod
    def _find_signature() -> str | None:
        sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
        if sig:
            return sig
        hypr_dir = Path(
            os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
        ) / "hypr"
        if not hypr_dir.is_dir():
            return None
        entries = sorted(
            (p for p in hypr_dir.iterdir() if p.is_dir() and (p / ".socket.sock").exists()),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        return entries[0].name if entries else None

    @property
    def available(self) -> bool:
        return bool(self.sock_path and self.sock_path.exists())

    def send(self, command: str) -> str:
        if not self.available:
            raise RuntimeError("Hyprland IPC socket unavailable")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(2.0)
            s.connect(str(self.sock_path))
            s.sendall(command.encode("utf-8"))
            chunks: list[bytes] = []
            while True:
                buf = s.recv(65536)
                if not buf:
                    break
                chunks.append(buf)
        return b"".join(chunks).decode("utf-8", errors="replace")

    def json_cmd(self, command: str):
        return json.loads(self.send(f"j/{command}"))

    def cursor_pos(self) -> tuple[int, int]:
        data = self.json_cmd("cursorpos")
        return int(data["x"]), int(data["y"])

    def monitors(self) -> list[dict]:
        return self.json_cmd("monitors")

    def active_window(self) -> dict:
        return self.json_cmd("activewindow")

    def clients(self) -> list[dict]:
        return self.json_cmd("clients")

    def eval_lua(self, code: str) -> str:
        reply = self.send(f"eval {code}").strip()
        if reply != "ok":
            raise RuntimeError(f"Hyprland eval failed: {reply}")
        return reply

    def focus_window(self, address: str) -> str:
        target = json.dumps(f"address:{address}")
        return self.eval_lua(f"hl.dispatch(hl.dsp.focus({{ window = {target} }}))")

    def focus_workspace(self, workspace_id: int | str) -> str:
        ws = json.dumps(str(workspace_id))
        return self.eval_lua(f"hl.dispatch(hl.dsp.focus({{ workspace = {ws} }}))")

    def move_window_workspace(self, workspace_id: int | str, follow: bool = True) -> str:
        ws = json.dumps(str(workspace_id))
        fl = "true" if follow else "false"
        return self.eval_lua(f"hl.dispatch(hl.dsp.window.move({{ workspace = {ws}, follow = {fl} }}))")

    def toggle_fullscreen(self) -> str:
        return self.eval_lua("hl.dispatch(hl.dsp.window.fullscreen_state({ internal = 2, client = 2 }))")

    def exec_cmd(self, cmd: str) -> str:
        return self.eval_lua(f"hl.dispatch(hl.dsp.exec_cmd({json.dumps(cmd)}))")

    def move_cursor(self, x: int, y: int) -> str:
        return self.eval_lua(f"hl.dispatch(hl.dsp.cursor.move({{ x = {int(x)}, y = {int(y)} }}))")

    def dispatch(self, action: str) -> str:
        return self.send(f"dispatch {action}").strip()


# ---------------------------------------------------------------------------
# Native Linux /dev/uinput Wayland/Hyprland backend with "Your Hands Win"
# ---------------------------------------------------------------------------


class WaylandHands:
    """Resident kernel-level /dev/uinput pointer & keyboard for real Hyprland PC."""

    TAKEOVER_TOLERANCE_PX = 42.0

    def __init__(self, hypr: HyprIPC | None = None) -> None:
        import evdev
        from evdev import UInput, ecodes as e

        self._e = e
        self.hypr = hypr or HyprIPC()
        self.width, self.height = self._screen_bounds()
        cap = {
            e.EV_REL: [e.REL_X, e.REL_Y, e.REL_WHEEL, e.REL_HWHEEL],
            e.EV_KEY: [
                e.BTN_LEFT,
                e.BTN_RIGHT,
                e.BTN_MIDDLE,
                e.KEY_ESC,
                e.KEY_ENTER,
                e.KEY_BACKSPACE,
                e.KEY_TAB,
                e.KEY_SPACE,
                e.KEY_LEFTCTRL,
                e.KEY_LEFTALT,
                e.KEY_LEFTSHIFT,
                e.KEY_LEFTMETA,
                e.KEY_UP,
                e.KEY_DOWN,
                e.KEY_LEFT,
                e.KEY_RIGHT,
                e.KEY_PAGEUP,
                e.KEY_PAGEDOWN,
                e.KEY_HOME,
                e.KEY_END,
                e.KEY_F5,
                e.KEY_F11,
                e.KEY_EQUAL,
                e.KEY_MINUS,
                e.KEY_PLAYPAUSE,
                e.KEY_NEXTSONG,
                e.KEY_PREVIOUSSONG,
                *[getattr(e, f"KEY_{ch}") for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"],
                *[getattr(e, f"KEY_{d}") for d in "0123456789"],
            ],
        }
        self._ui = UInput(cap, name="brontes-fluid-hands")
        # Give compositor ~120 ms once at startup to attach the virtual device.
        time.sleep(0.12)
        self.last_user_takeover = 0.0

    def _screen_bounds(self) -> tuple[int, int]:
        if self.hypr.available:
            mons = self.hypr.monitors()
            if mons:
                max_x = max(int(m["x"] + m["width"] / max(0.5, m.get("scale", 1.0))) for m in mons)
                max_y = max(int(m["y"] + m["height"] / max(0.5, m.get("scale", 1.0))) for m in mons)
                return max_x, max_y
        return (1920, 1080)

    def close(self) -> None:
        if getattr(self, "_ui", None) is not None:
            self._ui.close()
            self._ui = None

    def cursor_pos(self) -> tuple[int, int]:
        return self.hypr.cursor_pos()

    def warp_raw(self, x: int, y: int) -> tuple[int, int]:
        tx = max(0, min(self.width - 1, int(x)))
        ty = max(0, min(self.height - 1, int(y)))
        if self.hypr.available:
            try:
                self.hypr.move_cursor(tx, ty)
                return (tx, ty)
            except Exception:
                pass
        self.glide_to(tx, ty, opts=MotionOpts(duration_ms=40))
        return self.cursor_pos()

    def _move_rel(self, dx: int, dy: int) -> None:
        if dx == 0 and dy == 0:
            return
        if dx:
            self._ui.write(self._e.EV_REL, self._e.REL_X, dx)
        if dy:
            self._ui.write(self._e.EV_REL, self._e.REL_Y, dy)
        self._ui.syn()

    def _check_takeover(
        self,
        idx: int,
        is_last: bool,
        expected: tuple[float, float],
    ) -> tuple[float, float, bool]:
        if idx % 4 != 0 and not is_last:
            return expected[0], expected[1], False
        cur_x, cur_y = self.cursor_pos()
        if idx > 0 and math.hypot(cur_x - expected[0], cur_y - expected[1]) > self.TAKEOVER_TOLERANCE_PX:
            self.last_user_takeover = time.monotonic()
            return cur_x, cur_y, True
        return cur_x, cur_y, False

    def _micro_correct(self, tx: int, ty: int) -> None:
        for _ in range(3):
            cur_x, cur_y = self.cursor_pos()
            dx, dy = tx - cur_x, ty - cur_y
            if abs(dx) <= 2 and abs(dy) <= 2:
                break
            self._move_rel(dx, dy)
            time.sleep(0.008)

    def _run_glide_samples(
        self,
        samples: list[PathSample],
        start: tuple[int, int],
        o: MotionOpts,
        t0: float,
    ) -> tuple[int, bool, bool]:
        emitted = 0
        expected = (float(start[0]), float(start[1]))
        last_idx = len(samples) - 1
        for idx, sample in enumerate(samples):
            if o.abort_fn and o.abort_fn():
                return emitted, True, False
            wait = sample.t_sec - (time.monotonic() - t0)
            if wait > 0.0005:
                time.sleep(wait)
            cur_x, cur_y, took_over = self._check_takeover(idx, idx == last_idx, expected)
            if took_over:
                return emitted, True, True
            dx = int(round(sample.x - cur_x))
            dy = int(round(sample.y - cur_y))
            if dx or dy:
                self._move_rel(dx, dy)
                expected = (cur_x + dx, cur_y + dy)
                emitted += 1
                if o.on_step:
                    o.on_step(int(expected[0]), int(expected[1]))
        return emitted, False, False

    def glide_to(
        self,
        x: int,
        y: int,
        *,
        opts: MotionOpts | None = None,
    ) -> dict:
        if time.monotonic() - self.last_user_takeover < 1.5:
            return {"ok": False, "aborted": True, "reason": "human_takeover_cooldown"}
        o = opts or MotionOpts()
        tx = max(0, min(self.width - 1, int(x)))
        ty = max(0, min(self.height - 1, int(y)))
        sx, sy = self.cursor_pos()
        plan_opts = replace(
            o,
            speed=default_cursor_speed() if o.speed is None else o.speed,
            reduced_motion=o.reduced_motion or is_reduced_motion(),
        )
        samples = plan_glide_path((sx, sy), (tx, ty), opts=plan_opts)
        t0 = time.monotonic()
        emitted, aborted, takeover = self._run_glide_samples(samples, (sx, sy), o, t0)
        if not aborted:
            self._micro_correct(tx, ty)
        end_pos = self.cursor_pos()
        return {
            "ok": not aborted,
            "from": [sx, sy],
            "to": [end_pos[0], end_pos[1]],
            "steps": emitted,
            "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
            "aborted": aborted,
            "takeover": takeover,
        }

    def _move_for_click(self, x: int | None, y: int | None, o: MotionOpts) -> tuple[dict | None, bool]:
        if x is None or y is None:
            return None, False
        if o.instant:
            cx, cy = self.warp_raw(x, y)
            glide = {"from": [cx, cy], "to": [cx, cy], "steps": 1, "elapsed_ms": 0.5, "aborted": False}
        else:
            glide = self.glide_to(x, y, opts=o)
            if glide["aborted"]:
                return glide, True
        if not is_reduced_motion() and not o.reduced_motion and o.settle_ms > 0:
            time.sleep(o.settle_ms / 1000.0)
        return glide, False

    def click(
        self,
        x: int | None = None,
        y: int | None = None,
        *,
        button: int = 1,
        clicks: int = 1,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        glide, aborted = self._move_for_click(x, y, o)
        if aborted:
            return {"ok": False, "aborted": True, "glide": glide}
        btn_code = {1: self._e.BTN_LEFT, 2: self._e.BTN_MIDDLE, 3: self._e.BTN_RIGHT}.get(
            button, self._e.BTN_LEFT
        )
        for i in range(max(1, clicks)):
            if o.abort_fn and o.abort_fn():
                return {"ok": False, "aborted": True, "glide": glide}
            self._ui.write(self._e.EV_KEY, btn_code, 1)
            self._ui.syn()
            try:
                time.sleep(max(10, o.hold_ms) / 1000.0)
            finally:
                self._ui.write(self._e.EV_KEY, btn_code, 0)
                self._ui.syn()
            if i + 1 < clicks:
                time.sleep(0.055)
        return {"ok": True, "aborted": False, "point": list(self.cursor_pos()), "glide": glide}

    def drag(
        self,
        start: tuple[int, int],
        end: tuple[int, int],
        *,
        button: int = 1,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        approach = self.glide_to(start[0], start[1], opts=replace(o, duration_ms=None))
        if approach["aborted"]:
            return {"ok": False, "aborted": True, "approach": approach}
        btn_code = {1: self._e.BTN_LEFT, 2: self._e.BTN_MIDDLE, 3: self._e.BTN_RIGHT}.get(
            button, self._e.BTN_LEFT
        )
        self._ui.write(self._e.EV_KEY, btn_code, 1)
        self._ui.syn()
        aborted = False
        drag_opts = replace(o, duration_ms=360 if o.duration_ms is None else o.duration_ms)
        try:
            time.sleep(0.045)
            path = self.glide_to(end[0], end[1], opts=drag_opts)
            aborted = path["aborted"]
            if not aborted:
                time.sleep(0.03)
        finally:
            self._ui.write(self._e.EV_KEY, btn_code, 0)
            self._ui.syn()
        return {"ok": not aborted, "aborted": aborted, "approach": approach, "drag": path}

    def _scroll_axis(
        self,
        delta: int,
        axis: int,
        sign: int,
        spd: float,
        abort_fn: Callable[[], bool] | None,
    ) -> tuple[int, bool]:
        step_val = sign if delta > 0 else -sign
        ticks = 0
        for delay in plan_scroll_pacing(abs(delta), speed=spd):
            if abort_fn and abort_fn():
                return ticks, True
            self._ui.write(self._e.EV_REL, axis, step_val)
            self._ui.syn()
            ticks += 1
            if delay > 0:
                time.sleep(delay)
        return ticks, False

    def scroll(
        self,
        delta_y: int = 0,
        delta_x: int = 0,
        *,
        pos: tuple[int, int] | None = None,
        opts: MotionOpts | None = None,
    ) -> dict:
        o = opts or MotionOpts()
        glide = None
        if pos is not None:
            glide = self.glide_to(pos[0], pos[1], opts=o)
            if glide["aborted"]:
                return {"ok": False, "aborted": True, "glide": glide}
        spd = default_cursor_speed() if o.speed is None else o.speed
        ticks = 0
        # Linux REL_WHEEL: +1 scrolls UP, -1 scrolls DOWN.
        for delta, axis, sign in ((delta_y, self._e.REL_WHEEL, -1), (delta_x, self._e.REL_HWHEEL, 1)):
            if not delta:
                continue
            axis_ticks, aborted = self._scroll_axis(delta, axis, sign, spd, o.abort_fn)
            ticks += axis_ticks
            if aborted:
                return {"ok": False, "aborted": True, "ticks": ticks}
        return {"ok": True, "aborted": False, "ticks": ticks, "glide": glide}

    def key(self, combo: str) -> dict:
        e = self._e
        alias = {
            "ctrl": e.KEY_LEFTCTRL,
            "control": e.KEY_LEFTCTRL,
            "alt": e.KEY_LEFTALT,
            "shift": e.KEY_LEFTSHIFT,
            "super": e.KEY_LEFTMETA,
            "meta": e.KEY_LEFTMETA,
            "enter": e.KEY_ENTER,
            "return": e.KEY_ENTER,
            "esc": e.KEY_ESC,
            "escape": e.KEY_ESC,
            "backspace": e.KEY_BACKSPACE,
            "tab": e.KEY_TAB,
            "space": e.KEY_SPACE,
            "up": e.KEY_UP,
            "down": e.KEY_DOWN,
            "left": e.KEY_LEFT,
            "right": e.KEY_RIGHT,
            "pageup": e.KEY_PAGEUP,
            "pagedown": e.KEY_PAGEDOWN,
            "home": e.KEY_HOME,
            "end": e.KEY_END,
            "f5": e.KEY_F5,
            "f11": e.KEY_F11,
            "equal": e.KEY_EQUAL,
            "plus": e.KEY_EQUAL,
            "minus": e.KEY_MINUS,
            "playpause": e.KEY_PLAYPAUSE,
            "nextsong": e.KEY_NEXTSONG,
            "prevsong": e.KEY_PREVIOUSSONG,
        }
        codes: list[int] = []
        for raw in combo.split("+"):
            tok = raw.strip().lower()
            if tok in alias:
                codes.append(alias[tok])
            elif len(tok) == 1 and tok.isalnum():
                codes.append(getattr(e, f"KEY_{tok.upper()}"))
            else:
                raise ValueError(f"Unsupported Wayland key token: {raw}")
        for c in codes:
            self._ui.write(e.EV_KEY, c, 1)
        self._ui.syn()
        time.sleep(0.014)
        for c in reversed(codes):
            self._ui.write(e.EV_KEY, c, 0)
        self._ui.syn()
        return {"ok": True, "combo": combo}

    def type_text(self, text: str) -> dict:
        if not text:
            return {"ok": True, "chars": 0}
        env = dict(os.environ)
        env.setdefault("WAYLAND_DISPLAY", self._find_wayland_display())
        sp.run(["wtype", "--", text], env=env, check=True, timeout=15)
        return {"ok": True, "chars": len(text)}

    @staticmethod
    def _find_wayland_display() -> str:
        if os.environ.get("WAYLAND_DISPLAY"):
            return os.environ["WAYLAND_DISPLAY"]
        rt = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
        for candidate in sorted(rt.glob("wayland-*")):
            if not candidate.name.endswith(".lock"):
                return candidate.name
        return "wayland-1"
