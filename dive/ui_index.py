"""Continuously updated, versioned UI control index (Phase 2).

Combines live controls in strict priority order:
1. Helium MV3 Extension (DOM/ARIA interactive controls + exact Chromium tab list) over
   owner-only Unix socket ($XDG_RUNTIME_DIR/brontes-browser.sock) -> 0 ms at utterance time.
2. Hyprland IPC open windows & workspaces (surface='desktop').
3. AT-SPI2 native desktop controls (with Wayland window-origin correction).
4. Native-resolution tiled OCR fallback (cached per active window/title and refreshed
   asynchronously in the background).

Also writes top visible screen labels to $XDG_RUNTIME_DIR/brontes-dive-vocab.txt so
whisper-server receives a live per-turn prompt ("Feed, Home, Painel, Jira, ...").
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time
import uuid
from dataclasses import dataclass, replace
from pathlib import Path

from a11y import Control, list_atspi_controls_with_diag, ocr_scan_region
from matcher import norm
from motion import HyprIPC

RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
BROWSER_SOCK = RUNTIME_DIR / "brontes-browser.sock"
VOCAB_FILE = RUNTIME_DIR / "brontes-dive-vocab.txt"

BROWSER_CLASSES = {"helium", "chromium", "chrome", "google-chrome", "brave", "zen", "firefox"}


@dataclass(frozen=True)
class UISnapshot:
    generation: int
    ts: float
    window_addr: str
    window_class: str
    window_title: str
    workspace_id: int | None
    window_region: tuple[int, int, int, int] | None
    tab_id: int | None
    tab_url: str
    controls: tuple[Control, ...]
    browser_connected: bool
    sources: tuple[str, ...]
    active_overlay: str = ""
    has_secret_field: bool | None = False  # None: an older browser extension did not say.

    def by_id(self, control_id: str) -> Control | None:
        cid = control_id.strip()
        for c in self.controls:
            if c.control_id == cid:
                return c
        return None

    def for_surface(self, surface: str = "any") -> list[Control]:
        if surface == "page":
            return [c for c in self.controls if c.surface in ("page", "browser_tabs")]
        if surface == "browser_tabs":
            return [c for c in self.controls if c.surface == "browser_tabs"]
        if surface == "desktop":
            return [c for c in self.controls if c.surface == "desktop"]
        return list(self.controls)


class BrowserBridgeServer:
    """Owner-only Unix socket server talking to brontes_native_host.py (Helium MV3 extension)."""

    def __init__(self, sock_path: Path = BROWSER_SOCK) -> None:
        self.sock_path = sock_path
        self._lock = threading.RLock()
        self._conn: socket.socket | None = None
        self._server: socket.socket | None = None
        self._stop = threading.Event()
        self._pending: dict[str, tuple[threading.Event, list[dict]]] = {}
        self.dom_snapshot: dict = {}
        self.tabs_snapshot: list[dict] = []
        self.last_rx_ts: float = 0.0
        self.generation: int = 0
        self.on_update = None

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._conn is not None and (time.monotonic() - self.last_rx_ts) < 90.0

    def has_secret_field(self) -> bool | None:
        with self._lock:
            return self.dom_snapshot.get("hasSecretField")

    def start(self) -> None:
        try:
            self.sock_path.unlink(missing_ok=True)
        except OSError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old_umask = os.umask(0o177)
        try:
            srv.bind(str(self.sock_path))
            os.chmod(self.sock_path, 0o600)
        finally:
            os.umask(old_umask)
        srv.listen(4)
        srv.settimeout(0.5)
        self._server = srv
        threading.Thread(target=self._accept_loop, daemon=True, name="brontes-ext-accept").start()

    def stop(self) -> None:
        self._stop.set()
        bound = self._server is not None
        if self._server:
            try:
                self._server.close()
            except OSError:
                pass
            self._server = None
        with self._lock:
            if self._conn:
                try:
                    self._conn.close()
                except OSError:
                    pass
                self._conn = None
        if bound:
            try:
                self.sock_path.unlink(missing_ok=True)
            except OSError:
                pass

    def _accept_loop(self) -> None:
        assert self._server is not None
        while not self._stop.is_set():
            try:
                conn, _ = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self._lock:
                if self._conn is not None:
                    try:
                        self._conn.close()
                    except OSError:
                        pass
                self._conn = conn
                self.last_rx_ts = time.monotonic()
            threading.Thread(target=self._reader_loop, args=(conn,), daemon=True, name="brontes-ext-rx").start()

    def _reader_loop(self, conn: socket.socket) -> None:
        buf = b""
        try:
            while not self._stop.is_set():
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except json.JSONDecodeError:
                        continue
                    self._handle_msg(msg)
        except OSError:
            pass
        finally:
            with self._lock:
                if self._conn is conn:
                    self._conn = None
            try:
                conn.close()
            except OSError:
                pass

    def _handle_msg(self, msg: dict) -> None:
        mtype = msg.get("type", "")
        with self._lock:
            self.last_rx_ts = time.monotonic()
            if mtype == "dom_snapshot":
                self.dom_snapshot = msg
                self.generation += 1
            elif mtype == "tabs_snapshot":
                tabs = msg.get("tabs")
                if isinstance(tabs, list):
                    self.tabs_snapshot = tabs
                    self.generation += 1
            elif mtype == "hello":
                self.generation += 1
            elif mtype == "rpc_reply" and msg.get("reqId"):
                entry = self._pending.pop(str(msg["reqId"]), None)
                if entry is not None:
                    ev, box = entry
                    box.append(msg)
                    ev.set()
                return
        if callable(self.on_update):
            try:
                self.on_update()
            except Exception:
                pass

    def rpc(self, cmd: str, payload: dict | None = None, *, timeout: float = 1.6) -> dict:
        req_id = uuid.uuid4().hex[:10]
        ev = threading.Event()
        box: list[dict] = []
        msg = {"type": "rpc", "reqId": req_id, "cmd": cmd}
        if payload:
            msg.update(payload)
        raw = (json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8")
        with self._lock:
            conn = self._conn
            if conn is None:
                return {"ok": False, "error": "browser_extension_disconnected"}
            self._pending[req_id] = (ev, box)
        try:
            conn.sendall(raw)
        except OSError as exc:
            with self._lock:
                self._pending.pop(req_id, None)
            return {"ok": False, "error": f"send_failed:{exc}"}
        if not ev.wait(timeout):
            with self._lock:
                self._pending.pop(req_id, None)
            return {"ok": False, "error": "browser_rpc_timeout"}
        return box[0] if box else {"ok": False, "error": "empty_reply"}


def _dom_item_to_control(
    item: dict,
    origin: tuple[int, int],
    win_class: str,
    tab_id: int | None,
) -> Control | None:
    lbl = str(item.get("label") or "").strip()
    if not lbl:
        return None
    vp_ox, vp_oy = origin
    checked = item.get("checked")
    return Control(
        label=lbl[:90],
        role=str(item.get("role") or "dom"),
        x=vp_ox + int(item.get("x", 0)),
        y=vp_oy + int(item.get("y", 0)),
        width=max(8, int(item.get("w", 24))),
        height=max(8, int(item.get("h", 20))),
        app=win_class or "helium",
        source="helium_ext",
        surface="page",
        dom_ref=str(item.get("domRef") or ""),
        tab_id=tab_id,
        href=str(item.get("href") or ""),
        selected=bool(item.get("selected", False)),
        enabled=bool(item.get("enabled", True)),
        in_overlay=bool(item.get("inOverlay", False)),
        checked=checked if isinstance(checked, bool) else None,
    )


def _tab_item_to_control(
    tab: dict,
    win_rect: tuple[int, int, int, int],
    win_class: str,
) -> Control | None:
    title = str(tab.get("title") or "").strip()
    if not title:
        return None
    wx, wy, ww, _wh = win_rect
    raw_tid = tab.get("tabId")
    return Control(
        label=title[:90],
        role="browser-tab",
        x=wx + max(0, ww - 160),
        y=wy + 100,
        width=140,
        height=24,
        app=win_class or "helium",
        source="helium_ext",
        surface="browser_tabs",
        tab_id=int(raw_tid) if raw_tid is not None else None,
        href=str(tab.get("url") or ""),
        selected=bool(tab.get("active", False)),
    )


def _capture_region_hash(region: tuple[int, int, int, int]) -> bytes:
    import hashlib
    import subprocess as _sp
    from a11y import _wayland_env

    rx, ry, rw, rh = region
    try:
        raw = _sp.check_output(
            ["grim", "-t", "ppm", "-s", "0.05", "-g", f"{rx},{ry} {rw}x{rh}", "-"],
            env=_wayland_env(),
            timeout=1.5,
            stderr=_sp.DEVNULL,
        )
        return hashlib.blake2b(raw, digest_size=12).digest()
    except Exception:
        return b""


def _assign_control_ids(raw_controls: list[Control]) -> list[Control]:
    c_idx = t_idx = w_idx = 0
    numbered: list[Control] = []
    for c in raw_controls:
        if c.surface == "browser_tabs":
            t_idx += 1
            cid = f"t{t_idx}"
        elif c.surface == "desktop":
            w_idx += 1
            cid = f"w{w_idx}"
        else:
            c_idx += 1
            cid = f"c{c_idx}"
        numbered.append(replace(c, control_id=cid))
    return numbered


class UIIndex:
    """Versioned live screen control index feeding both resolution and Whisper dynamic prompts."""

    def __init__(self, hypr: HyprIPC, screen_size_fn) -> None:
        self.hypr = hypr
        self._screen_size_fn = screen_size_fn
        self.bridge = BrowserBridgeServer()
        self.bridge.on_update = self._write_vocab_from_bridge
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._generation = 0
        self._ocr_cache_key: tuple[str, str] | None = None
        self._ocr_cache_ts: float = 0.0
        self._ocr_cache_controls: list[Control] = []
        self._last_vocab_ts: float = 0.0

    def start(self) -> None:
        self.bridge.start()
        threading.Thread(target=self._bg_refresh_loop, daemon=True, name="brontes-ui-index").start()

    def stop(self) -> None:
        self._stop.set()
        self.bridge.stop()

    def invalidate_ocr(self) -> None:
        with self._lock:
            self._ocr_cache_key = None
            self._ocr_cache_ts = 0.0
            self._ocr_cache_controls = []

    def _active_window_info(self) -> tuple[dict, tuple[int, int, int, int] | None]:
        if not self.hypr.available:
            return {}, None
        try:
            win = self.hypr.active_window()
            at = win.get("at")
            size = win.get("size")
            region = None
            if at and size and size[0] >= 120 and size[1] >= 120:
                region = (max(0, int(at[0])), max(0, int(at[1])), int(size[0]), int(size[1]))
            return win, region
        except Exception:
            return {}, None

    def _controls_from_browser_bridge(
        self,
        win_region: tuple[int, int, int, int] | None,
        win_class: str,
    ) -> tuple[list[Control], int | None, str, str]:
        with self.bridge._lock:
            dom = dict(self.bridge.dom_snapshot) if self.bridge.dom_snapshot else {}
            tabs = list(self.bridge.tabs_snapshot)
        raw_tab_id = dom.get("tabId")
        tab_id = int(raw_tab_id) if raw_tab_id is not None else None
        tab_url = str(dom.get("url") or "")
        active_overlay = str(dom.get("activeOverlay") or "")
        win_rect = win_region if win_region else (0, 0, 1920, 1080)
        wx, wy, ww, wh = win_rect
        # Estimate viewport origin inside browser window using viewport size vs window size.
        vp_h = int(dom.get("viewportH") or wh)
        chrome_top = max(0, min(140, wh - vp_h)) if vp_h > 0 and wh >= vp_h else 0
        # Helium vertical sidebar sits on right when ww > vp_w, so viewport starts at wx.
        origin = (wx, wy + chrome_top)

        controls: list[Control] = []
        for item in (dom.get("controls") or [])[:180]:
            ctrl = _dom_item_to_control(item, origin, win_class, tab_id)
            if ctrl is not None:
                controls.append(ctrl)
        for tab in tabs[:40]:
            ctrl = _tab_item_to_control(tab, win_rect, win_class)
            if ctrl is not None:
                controls.append(ctrl)
        return controls, tab_id, tab_url, active_overlay

    def _controls_from_hyprland(self) -> list[Control]:
        if not self.hypr.available:
            return []
        out: list[Control] = []
        try:
            for c in self.hypr.clients()[:24]:
                cls = str(c.get("class") or "").strip()
                title = str(c.get("title") or "").strip()
                addr = str(c.get("address") or "")
                at = c.get("at") or [0, 0]
                sz = c.get("size") or [100, 100]
                label = title if title else cls
                if not label:
                    continue
                out.append(
                    Control(
                        label=label[:90],
                        role="window",
                        x=int(at[0]),
                        y=int(at[1]),
                        width=max(10, int(sz[0])),
                        height=max(10, int(sz[1])),
                        app=cls,
                        source="hyprland",
                        surface="desktop",
                        win_addr=addr,
                    )
                )
        except Exception:
            pass
        return out

    def _write_vocab(self, controls: list[Control]) -> None:
        now = time.monotonic()
        if now - self._last_vocab_ts < 1.2:
            return
        self._last_vocab_ts = now
        seen: set[str] = set()
        words: list[str] = []
        for c in controls:
            if c.surface not in ("page", "browser_tabs"):
                continue
            lbl = c.label.strip()
            if not lbl or len(lbl) > 36 or len(lbl.split()) > 4:
                continue
            k = norm(lbl)
            if not k or k in seen:
                continue
            seen.add(k)
            words.append(lbl)
            if len(words) >= 34:
                break
        if not words:
            return
        try:
            tmp = VOCAB_FILE.with_suffix(".tmp")
            tmp.write_text(", ".join(words), encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(VOCAB_FILE)
        except OSError:
            pass

    def _write_vocab_from_bridge(self) -> None:
        win, region = self._active_window_info()
        ctrls, _, _, _ = self._controls_from_browser_bridge(region, str(win.get("class") or "helium"))
        if ctrls:
            self._write_vocab(ctrls)

    def _refresh_ocr_cache_timestamp(self, key: tuple[str, str]) -> None:
        with self._lock:
            if self._ocr_cache_key == key and self._ocr_cache_controls:
                self._ocr_cache_ts = time.monotonic()

    def _bg_refresh_step(
        self,
        last_key: tuple[str, str] | None,
        last_hash: bytes,
    ) -> tuple[tuple[str, str] | None, bytes]:
        win, region = self._active_window_info()
        addr = str(win.get("address") or "")
        cls = str(win.get("class") or "").lower()
        title = str(win.get("title") or "")
        key = (addr, title)
        if not addr or region is None:
            return last_key, last_hash
        is_browser = any(b in cls for b in BROWSER_CLASSES)
        if is_browser and self.bridge.connected:
            self._write_vocab_from_bridge()
            return key, b""

        # ~10 ms tiny downscaled perceptual capture to detect visual changes without running OCR
        cur_hash = _capture_region_hash(region)
        if key == last_key and cur_hash and cur_hash == last_hash:
            # Screen pixels are unchanged -> keep existing OCR cache permanently hot at 0% CPU!
            self._refresh_ocr_cache_timestamp(key)
            return last_key, last_hash

        cands = ocr_scan_region(
            region=region,
            screen_size=self._screen_size_fn(),
            is_browser=is_browser,
        )
        with self._lock:
            self._ocr_cache_key = key
            self._ocr_cache_ts = time.monotonic()
            self._ocr_cache_controls = cands
        self._write_vocab(cands)
        return key, cur_hash

    def _bg_refresh_loop(self) -> None:
        """Proactive perceptual screen-diff watchdog: keeps OCR cache 0ms-warm while idle and pre-indexes changes."""
        last_key: tuple[str, str] | None = None
        last_hash: bytes = b""
        while not self._stop.is_set():
            time.sleep(0.9)
            try:
                last_key, last_hash = self._bg_refresh_step(last_key, last_hash)
            except Exception:
                continue

    def _get_cached_ocr(self, key: tuple[str, str]) -> list[Control] | None:
        with self._lock:
            if self._ocr_cache_key == key and (time.monotonic() - self._ocr_cache_ts) < 8.0:
                return list(self._ocr_cache_controls)
        return None

    def _collect_ocr_controls(
        self,
        key: tuple[str, str],
        display: str | None,
        region: tuple[int, int, int, int] | None,
        is_browser: bool,
        force_ocr_refresh: bool,
    ) -> tuple[list[Control], str]:
        if not display and not force_ocr_refresh:
            cached = self._get_cached_ocr(key)
            if cached is not None:
                return cached, "ocr_cached"
        ocr_ctrls = ocr_scan_region(
            display=display,
            region=region,
            screen_size=None if display else self._screen_size_fn(),
            dual_theme=is_browser,
            is_browser=is_browser,
        )
        if not display:
            with self._lock:
                self._ocr_cache_key = key
                self._ocr_cache_ts = time.monotonic()
                self._ocr_cache_controls = list(ocr_ctrls)
        return ocr_ctrls, "ocr_live"

    def _collect_browser_or_atspi(
        self,
        display: str | None,
        win: dict,
        region: tuple[int, int, int, int] | None,
        is_browser: bool,
    ) -> tuple[list[Control], list[str], int | None, str, str, bool]:
        if display:
            return [], [], None, "", "", False
        cls = str(win.get("class") or "")
        # The bridge describes Helium only. Another browser in front must not borrow its page and URL.
        if "helium" in cls.lower() and self.bridge.connected:
            ext_ctrls, tab_id, tab_url, active_overlay = self._controls_from_browser_bridge(region, cls)
            if ext_ctrls:
                return ext_ctrls, ["helium_ext"], tab_id, tab_url, active_overlay, True
        atspi_ctrls, _ = list_atspi_controls_with_diag(
            app_hint=cls,
            window_region=region,
            is_wayland=not bool(win.get("xwayland", False)),
        )
        if atspi_ctrls:
            return atspi_ctrls, ["atspi"], None, "", "", False
        return [], [], None, "", "", False

    def snapshot(
        self,
        *,
        display: str | None = None,
        allow_ocr: bool = True,
        force_ocr_refresh: bool = False,
    ) -> UISnapshot:
        """Build a versioned UISnapshot with sequential IDs (c1.., t1.., w1..)."""
        win, region = ({}, None) if display else self._active_window_info()
        addr = str(win.get("address") or "")
        cls = str(win.get("class") or "")
        title = str(win.get("title") or "")
        ws_id = (win.get("workspace") or {}).get("id")
        is_browser = any(b in cls.lower() for b in BROWSER_CLASSES)

        # 1-2. Helium MV3 Extension (0ms DOM + tabs) or AT-SPI2 for native apps
        raw_controls, sources, tab_id, tab_url, active_overlay, ext_live = self._collect_browser_or_atspi(
            display, win, region, is_browser
        )

        # 3. Native-Res Tiled OCR (if extension didn't already give us live DOM, or forced)
        if allow_ocr and (not ext_live or force_ocr_refresh):
            ocr_ctrls, ocr_src = self._collect_ocr_controls(
                (addr, title), display, region, is_browser, force_ocr_refresh
            )
            raw_controls.extend(ocr_ctrls)
            sources.append(ocr_src)

        # 4. Hyprland desktop windows (always included in surface='desktop')
        if not display:
            win_ctrls = self._controls_from_hyprland()
            if win_ctrls:
                raw_controls.extend(win_ctrls)
                sources.append("hyprland")

        numbered = _assign_control_ids(raw_controls)
        self._write_vocab(numbered)
        with self._lock:
            self._generation += 1
            gen = self._generation

        return UISnapshot(
            generation=gen,
            ts=time.monotonic(),
            window_addr=addr,
            window_class=cls,
            window_title=title,
            workspace_id=ws_id,
            window_region=region,
            tab_id=tab_id,
            tab_url=tab_url,
            controls=tuple(numbered),
            browser_connected=ext_live,
            sources=tuple(sources),
            active_overlay=active_overlay,
            has_secret_field=self.bridge.has_secret_field() if ext_live else False,
        )
