"""AX + Native-Resolution Tiled OCR + High-Res Vision capture for Linux Wayland/Hyprland.

Addresses every grounding failure identified by the architecture council:
- Wayland AT-SPI2 window-origin coordinate correction + structured diagnostics
- Native-resolution 1:1 tiled OCR on 4K displays (never shrinking 14px sidebar labels into 7px)
- Parallel per-tile local dark-mode high-pass preprocessing (handles dark pages + gray sidebars)
- Top-center Brontes Dive overlay exclusion in screen coordinates
- Phonetic + fuzzy bilingual matching via matcher.py (zero hardcoded typo whack-a-mole)
- Higher-resolution Vision crops (1440px default, plus numbered candidate annotation)
"""

from __future__ import annotations

import base64
import concurrent.futures
import io
import os
import re
import subprocess as sp
import tempfile
import time
from dataclasses import dataclass, replace
from pathlib import Path

from matcher import PersonalAliasStore, RankedMatch, norm, rank_controls

INTERACTIVE_ROLES = {
    "push button",
    "toggle button",
    "link",
    "menu item",
    "check menu item",
    "radio menu item",
    "page tab",
    "check box",
    "radio button",
    "combo box",
    "text",
    "entry",
    "search",
    "list item",
    "tree item",
    "icon",
    "spin button",
    "slider",
}


@dataclass(frozen=True)
class Control:
    label: str
    role: str
    x: int
    y: int
    width: int
    height: int
    app: str
    source: str = "atspi"
    surface: str = "page"
    control_id: str = ""
    dom_ref: str = ""
    tab_id: int | None = None
    win_addr: str = ""
    href: str = ""
    selected: bool = False
    enabled: bool = True
    in_overlay: bool = False
    checked: bool | None = None

    @property
    def center(self) -> tuple[int, int]:
        return (self.x + self.width // 2, self.y + self.height // 2)

    def to_dict(self) -> dict:
        cx, cy = self.center
        out = {
            "id": self.control_id,
            "label": self.label,
            "role": self.role,
            "x": cx,
            "y": cy,
            "box": [self.x, self.y, self.width, self.height],
            "app": self.app,
            "source": self.source,
            "surface": self.surface,
        }
        if self.dom_ref:
            out["dom_ref"] = self.dom_ref
        if self.tab_id is not None:
            out["tab_id"] = self.tab_id
        if self.win_addr:
            out["win_addr"] = self.win_addr
        if self.href:
            out["href"] = self.href
        if self.selected:
            out["selected"] = True
        if self.in_overlay:
            out["in_overlay"] = True
        if self.checked is not None:
            out["checked"] = self.checked
        return out


def _atspi_bus_available() -> tuple[bool, str]:
    """Verify the AT-SPI2 bus is actively listening before calling libatspi."""
    import socket

    rt = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        bus_sock = rt / "bus"
        if bus_sock.exists():
            os.environ["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus_sock}"
        else:
            return False, "no_session_dbus"
    addr = os.environ.get("AT_SPI_BUS_ADDRESS", "")
    if not addr:
        try:
            import dbus

            bus = dbus.SessionBus()
            proxy = bus.get_object("org.a11y.Bus", "/org/a11y/bus")
            addr = str(proxy.GetAddress(dbus_interface="org.a11y.Bus"))
        except Exception as exc:
            return False, f"dbus_error:{type(exc).__name__}"
    if not addr.startswith("unix:path="):
        return False, "unsupported_bus_addr"
    sock_path = addr.split("unix:path=", 1)[1].split(",", 1)[0]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(0.25)
            s.connect(sock_path)
        return True, "ok"
    except OSError as exc:
        return False, f"socket_connect_failed:{exc.errno}"


def _import_atspi():
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        return Atspi, "ok"
    except Exception as exc:
        return None, f"gi_import_failed:{type(exc).__name__}"


def _match_atspi_apps(desktop, hint_norm: str) -> tuple[list[tuple[str, object]], int, int]:
    app_count = desktop.get_child_count()
    apps: list[tuple[str, object]] = []
    errors = 0
    for i in range(app_count):
        try:
            app = desktop.get_child_at_index(i)
            if app is None:
                continue
            aname = (app.get_name() or "").strip()
            anorm = norm(aname)
            matched = bool(hint_norm and (hint_norm in anorm or anorm in hint_norm))
            if hint_norm and not matched:
                continue
            apps.append((aname, app))
        except Exception:
            errors += 1
    return apps, app_count, errors


class _AtspiWalker:
    def __init__(self, atspi, max_nodes: int, max_controls: int, deadline: float) -> None:
        self._atspi = atspi
        self._max_nodes = max_nodes
        self._max_controls = max_controls
        self._deadline = deadline
        self.controls: list[Control] = []
        self.visited = 0
        self.errors = 0

    def _budget_exhausted(self) -> bool:
        if self.visited >= self._max_nodes or len(self.controls) >= self._max_controls:
            return True
        return time.monotonic() > self._deadline

    def _collect_node(self, node, app_name: str, role: str, name: str) -> None:
        try:
            states = node.get_state_set()
            visible = states.contains(self._atspi.StateType.SHOWING) and states.contains(
                self._atspi.StateType.VISIBLE
            )
            if not visible:
                return
            comp = node.get_component_iface()
            if comp is None:
                return
            ext = comp.get_extents(self._atspi.CoordType.SCREEN)
            if ext.width < 6 or ext.height < 6 or ext.x < 0 or ext.y < 0:
                return
            self.controls.append(
                Control(
                    label=name[:100],
                    role=role,
                    x=int(ext.x),
                    y=int(ext.y),
                    width=int(ext.width),
                    height=int(ext.height),
                    app=app_name,
                    source="atspi",
                    surface="page",
                )
            )
        except Exception:
            self.errors += 1

    def walk(self, node, app_name: str, depth: int) -> None:
        if depth > 14 or self._budget_exhausted():
            return
        self.visited += 1
        try:
            role = (node.get_role_name() or "").lower()
            name = (node.get_name() or "").strip()
        except Exception:
            self.errors += 1
            return

        if name and role in INTERACTIVE_ROLES:
            self._collect_node(node, app_name, role, name)

        try:
            count = min(node.get_child_count(), 60)
        except Exception:
            self.errors += 1
            return
        for i in range(count):
            if self._budget_exhausted():
                break
            try:
                child = node.get_child_at_index(i)
            except Exception:
                self.errors += 1
                continue
            if child is not None:
                self.walk(child, app_name, depth + 1)


def list_atspi_controls_with_diag(
    app_hint: str | None = None,
    *,
    window_region: tuple[int, int, int, int] | None = None,
    is_wayland: bool = False,
    max_controls: int = 200,
    timeout_s: float = 1.2,
) -> tuple[list[Control], dict]:
    """Walk AT-SPI2 tree with Wayland window-origin correction and explicit diagnostics."""
    bus_ok, bus_reason = _atspi_bus_available()
    if not bus_ok:
        return [], {"status": bus_reason, "apps": 0, "visited": 0, "controls": 0}
    atspi, status = _import_atspi()
    if atspi is None:
        return [], {"status": status, "apps": 0, "visited": 0, "controls": 0}

    desktop = atspi.get_desktop(0)
    if desktop is None:
        return [], {"status": "desktop_none", "apps": 0, "visited": 0, "controls": 0}

    hint_norm = norm(app_hint) if app_hint else ""
    apps, app_count, match_errors = _match_atspi_apps(desktop, hint_norm)
    deadline = time.monotonic() + timeout_s
    max_nodes = max(450, max_controls * 5)
    walker = _AtspiWalker(atspi, max_nodes, max_controls, deadline)
    walker.errors = match_errors

    for aname, app in apps:
        if time.monotonic() > deadline or len(walker.controls) >= max_controls:
            break
        walker.walk(app, aname, 0)

    # Decide Wayland window-origin offset ONCE per window (never double-shifting XWayland windows!).
    controls = apply_wayland_window_offset(walker.controls, window_region, is_xwayland=not is_wayland)

    diag = {
        "status": "ok" if controls else ("empty_tree" if apps else "app_not_exposed"),
        "apps_total": app_count,
        "apps_matched": len(apps),
        "visited": walker.visited,
        "controls": len(controls),
        "errors": walker.errors,
    }
    return controls, diag


def apply_wayland_window_offset(
    controls: list[Control],
    window_region: tuple[int, int, int, int] | None,
    *,
    is_xwayland: bool = False,
) -> list[Control]:
    """Shift window-relative native Wayland AT-SPI coordinates once per window (never XWayland!)."""
    if not controls or window_region is None or is_xwayland:
        return controls
    win_x, win_y, win_w, win_h = window_region
    if win_x <= 0 and win_y <= 0:
        return controls
    max_x = max(c.x + c.width for c in controls)
    max_y = max(c.y + c.height for c in controls)
    min_x = min(c.x for c in controls)
    min_y = min(c.y for c in controls)
    all_fit_local = max_x <= win_w + 24 and max_y <= win_h + 24
    any_before_origin = min_x < win_x or min_y < win_y
    is_wayland = bool(_wayland_env().get("WAYLAND_DISPLAY"))
    if all_fit_local and (any_before_origin or is_wayland):
        return [replace(c, x=c.x + win_x, y=c.y + win_y) for c in controls]
    return controls


def list_atspi_controls(
    *,
    app_hint: str | None = None,
    window_region: tuple[int, int, int, int] | None = None,
    max_nodes: int = 450,
    max_controls: int = 90,
    timeout_ms: int = 220,
) -> list[Control]:
    _ = max_nodes
    ctrls, _ = list_atspi_controls_with_diag(
        app_hint=app_hint,
        window_region=window_region,
        is_wayland=bool(_wayland_env().get("WAYLAND_DISPLAY")),
        max_controls=max_controls,
        timeout_s=timeout_ms / 1000.0,
    )
    return ctrls


def rank_control(
    query: str,
    controls: list[Control],
    *,
    scope: str = "",
    aliases: PersonalAliasStore | None = None,
    min_score: float = 0.56,
) -> RankedMatch | None:
    return rank_controls(query, controls, scope=scope, aliases=aliases, min_score=min_score)


def find_control(query: str, controls: list[Control], *, min_score: float = 0.64) -> Control | None:
    ranked = rank_controls(query, controls, min_score=min_score)
    if ranked is None:
        return None
    return ranked.control  # type: ignore[return-value]


def _overlay_mask_box(
    *,
    img_w: int,
    img_h: int,
    offset_x: int = 0,
    offset_y: int = 0,
    screen_size: tuple[int, int] | None = None,
) -> tuple[int, int, int, int] | None:
    """Return local pixel box overlapping the top-center Brontes Dive pill, or None."""
    sw, sh = screen_size if screen_size else (img_w + offset_x, img_h + offset_y)
    if sw <= 0 or sh <= 0:
        return None
    ov_x0 = int(sw * 0.28)
    ov_x1 = int(sw * 0.72)
    ov_y0 = 0
    ov_y1 = int(min(250, sh * 0.16))
    lx0 = max(0, ov_x0 - offset_x)
    ly0 = max(0, ov_y0 - offset_y)
    lx1 = min(img_w, ov_x1 - offset_x)
    ly1 = min(img_h, ov_y1 - offset_y)
    if lx1 > lx0 + 8 and ly1 > ly0 + 8:
        return (lx0, ly0, lx1, ly1)
    return None


def _prep_tile_for_ocr(
    gray,
    *,
    mode: str = "auto",
    max_width: int | None = None,
    max_height: int | None = None,
    mask_box: tuple[int, int, int, int] | None = None,
):
    """Prepare a tile for sharp OCR (1:1 native on sidebars/bars, local dark high-pass)."""
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps, ImageStat

    orig_w, orig_h = gray.size
    scale = 1.0
    if max_width and orig_w > max_width:
        scale = min(scale, max_width / float(orig_w))
    if max_height and orig_h > max_height:
        scale = min(scale, max_height / float(orig_h))
    if scale < 1.0:
        gray = gray.resize(
            (max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))),
            Image.BILINEAR,
        )

    luma = ImageStat.Stat(gray).mean[0]
    use_dark = (mode == "dark") or (mode == "auto" and luma < 128.0)
    if use_dark:
        # Local high-pass neutralizes both near-black pages AND medium-gray sidebars at once.
        blur_r = max(12, min(22, int(round(18 * (max(gray.width, 1200) / 2000.0)))))
        bg = gray.filter(ImageFilter.BoxBlur(blur_r))
        diff = ImageChops.subtract(gray, bg)
        proc = ImageOps.invert(diff.point(lambda p: min(255, int(p * 3.0))))
    else:
        proc = gray.copy()

    if mask_box is not None:
        x0, y0, x1, y1 = mask_box
        ImageDraw.Draw(proc).rectangle(
            [
                int(round(x0 * scale)),
                int(round(y0 * scale)),
                int(round(x1 * scale)),
                int(round(y1 * scale)),
            ],
            fill=255,
        )
    return proc, (1.0 / scale), luma


FAST_TESSDATA = Path.home() / ".local" / "share" / "brontes-tessdata"


def _tesseract_cmd(img_path: Path, *, psm: str = "11") -> list[str]:
    cmd = ["tesseract", str(img_path), "stdout", "-l", "eng", "--psm", psm]
    if (FAST_TESSDATA / "eng.traineddata").exists() and (FAST_TESSDATA / "configs").exists():
        cmd.extend(["--tessdata-dir", str(FAST_TESSDATA)])
    cmd.append("tsv")
    return cmd


@dataclass(frozen=True)
class _OcrTileSpec:
    offset: tuple[int, int]
    surface: str = "page"
    mode: str = "auto"
    max_size: tuple[int | None, int | None] = (None, None)
    screen_size: tuple[int, int] | None = None
    mask_overlay: bool = True


def _run_tesseract_tsv(proc, *, psm: str = "11", timeout: int = 10) -> str:
    with tempfile.NamedTemporaryFile(suffix=".bmp", delete=False) as tmpf:
        tmp_path = Path(tmpf.name)
    try:
        proc.save(tmp_path)
        env = dict(os.environ, OMP_THREAD_LIMIT="1")
        return sp.check_output(
            _tesseract_cmd(tmp_path, psm=psm),
            text=True,
            timeout=timeout,
            stderr=sp.DEVNULL,
            env=env,
        )
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _parse_tsv_lines(
    tsv: str,
    *,
    scale_factor: float,
    min_conf: float,
) -> dict[tuple[str, str, str, str], list[tuple[int, int, int, int, str]]]:
    lines: dict[tuple[str, str, str, str], list[tuple[int, int, int, int, str]]] = {}
    for row in tsv.splitlines()[1:]:
        cols = row.split("\t", 11)
        if len(cols) != 12 or cols[0] != "5" or not cols[11].strip():
            continue
        try:
            conf = float(cols[10])
        except ValueError:
            conf = 0.0
        if conf < min_conf:
            continue
        x = int(round(int(cols[6]) * scale_factor))
        y = int(round(int(cols[7]) * scale_factor))
        w = max(4, int(round(int(cols[8]) * scale_factor)))
        h = max(4, int(round(int(cols[9]) * scale_factor)))
        key = (cols[1], cols[2], cols[3], cols[4])
        lines.setdefault(key, []).append((x, y, w, h, cols[11].strip()))
    return lines


def _extract_word_controls(
    words: list[tuple[int, int, int, int, str]],
    offset: tuple[int, int],
    surface: str,
) -> list[Control]:
    ox, oy = offset
    line_len = len(words)
    # Only 1-2 word standalone labels get "ocr-label"; single words extracted from 3+ word sentences
    # are "ocr-body-word" so chat text like "Confirm: click_and_type search" never ties with the real "Search" box!
    word_role = "ocr-label" if line_len <= 2 else "ocr-body-word"
    out: list[Control] = []
    for x, y, w, h, word in words:
        if len(word) < 2:
            continue
        # Extract clean PR/issue/tag link badges even when Tesseract glues an adjacent icon (e.g. "T#467,", "E#611,").
        m_hash = re.search(r"#(\d{1,6})\b", word)
        if m_hash:
            tag = "#" + m_hash.group(1)
            lead_ratio = m_hash.start() / max(1, len(word))
            tx = x + int(round(w * lead_ratio))
            tw = max(12, w - int(round(w * lead_ratio)))
            is_badge_link = (line_len <= 6) or (m_hash.start() > 0)
            out.append(
                Control(
                    label=tag,
                    role="ocr-link" if is_badge_link else "ocr-body-word",
                    x=tx + ox,
                    y=y + oy,
                    width=tw,
                    height=h,
                    app="screen",
                    source="ocr",
                    surface=surface,
                )
            )
        clean_w = word.strip("_,;:|[]")
        if len(clean_w) >= 2 and (not m_hash or clean_w != ("#" + m_hash.group(1))):
            out.append(
                Control(
                    label=clean_w[:60],
                    role=word_role,
                    x=x + ox,
                    y=y + oy,
                    width=w,
                    height=h,
                    app="screen",
                    source="ocr",
                    surface=surface,
                )
            )
    return out


def _cluster_line_words(
    words: list[tuple[int, int, int, int, str]],
) -> list[list[tuple[int, int, int, int, str]]]:
    # Split horizontally distant UI clusters on the same visual row (e.g. header title | Filter | Delete repository)
    # so separate buttons never merge into one wide line whose center falls between them!
    avg_h = sum(w[3] for w in words) / max(1, len(words))
    gap_thresh = max(28.0, avg_h * 1.9)
    clusters: list[list[tuple[int, int, int, int, str]]] = [[words[0]]]
    for w_item in words[1:]:
        prev = clusters[-1][-1]
        if (w_item[0] - (prev[0] + prev[2])) > gap_thresh:
            clusters.append([w_item])
        else:
            clusters[-1].append(w_item)
    return clusters


def _make_line_control(
    words: list[tuple[int, int, int, int, str]],
    offset: tuple[int, int],
    surface: str,
    role: str,
) -> Control:
    ox, oy = offset
    text = " ".join(w[4].strip("_,;:|[]") or w[4] for w in words).strip()
    x0 = min(w[0] for w in words) + ox
    y0 = min(w[1] for w in words) + oy
    x1 = max(w[0] + w[2] for w in words) + ox
    y1 = max(w[1] + w[3] for w in words) + oy
    return Control(
        label=text[:100],
        role=role,
        x=x0,
        y=y0,
        width=max(4, x1 - x0),
        height=max(4, y1 - y0),
        app="screen",
        source="ocr",
        surface=surface,
    )


def _extract_line_controls(
    words: list[tuple[int, int, int, int, str]],
    offset: tuple[int, int],
    surface: str,
) -> list[Control]:
    out = _extract_word_controls(words, offset, surface)
    if len(words) <= 1:
        return out
    clusters = _cluster_line_words(words)
    for cl in clusters:
        if len(cl) > 1:
            role = "ocr-label" if len(cl) <= 4 else "ocr-line"
            out.append(_make_line_control(cl, offset, surface, role))
    if len(clusters) > 1:
        out.append(_make_line_control(words, offset, surface, "ocr-line"))
    return out


def _tesseract_tsv_on_pil(tile_gray, spec: _OcrTileSpec) -> tuple[list[Control], float]:
    tw, th = tile_gray.size
    ox, oy = spec.offset
    mask_box = (
        _overlay_mask_box(
            img_w=tw,
            img_h=th,
            offset_x=ox,
            offset_y=oy,
            screen_size=spec.screen_size,
        )
        if spec.mask_overlay
        else None
    )
    proc, inv_scale, luma = _prep_tile_for_ocr(
        tile_gray,
        mode=spec.mode,
        max_width=spec.max_size[0],
        max_height=spec.max_size[1],
        mask_box=mask_box,
    )
    tsv = _run_tesseract_tsv(proc, psm="11", timeout=10)
    lines = _parse_tsv_lines(tsv, scale_factor=inv_scale, min_conf=20.0)
    candidates: list[Control] = []
    for words in lines.values():
        candidates.extend(_extract_line_controls(words, spec.offset, spec.surface))
    return candidates, luma


def ocr_extract_controls(
    image_path: Path,
    offset: tuple[int, int] = (0, 0),
    screen_size: tuple[int, int] | None = None,
    mode: str = "auto",
    mask_overlay: bool = True,
    is_browser: bool = True,
) -> tuple[list[Control], float]:
    """Extract UI controls with native-res 1:1 tiling for 4K windows so small sidebar labels stay crisp."""
    from PIL import Image, ImageStat

    offset_x, offset_y = offset
    with Image.open(image_path) as raw_im:
        gray = raw_im.convert("L")
        orig_w, orig_h = gray.size
        overall_luma = ImageStat.Stat(gray).mean[0]

        # Small/medium image (<= 2200x1300): single native 1:1 pass is already razor sharp!
        if orig_w <= 2200 and orig_h <= 1300:
            spec = _OcrTileSpec(
                offset=(offset_x, offset_y),
                surface="page",
                mode=mode,
                screen_size=screen_size,
                mask_overlay=mask_overlay,
            )
            return _tesseract_tsv_on_pil(gray, spec)

        # Large / 4K window: run parallel native 1:1 tiles for left sidebar, right tab bar,
        # top nav bar, and center content so 14px labels are NEVER shrunk to 7px!
        left_w = min(640, max(380, int(orig_w * 0.22)))
        right_w = min(640, max(380, int(orig_w * 0.22)))
        top_h = min(240, max(140, int(orig_h * 0.14)))

        right_surface = "browser_tabs" if is_browser else "page"
        tiles: list[tuple[tuple[int, int, int, int], str, int | None, int | None]] = [
            # Left sidebar (native 1:1, e.g. GitHub Home / Feed / Repos / Got it)
            ((0, 0, left_w, orig_h), "page", None, None),
            # Right sidebar (native 1:1; tagged browser_tabs only for browsers, page for native apps)
            ((max(left_w, orig_w - right_w), 0, orig_w, orig_h), right_surface, None, None),
            # Top nav bar (native 1:1, overlay masked)
            ((left_w, 0, max(left_w + 1, orig_w - right_w), top_h), "page", None, None),
        ]
        # Center main viewport at 1:1 native resolution (split vertically if taller than 1500px so 13px links stay crisp!)
        cx0 = left_w
        cx1 = max(left_w + 1, orig_w - right_w)
        if orig_h - top_h > 1500:
            mid_y = top_h + (orig_h - top_h) // 2
            tiles.append(((cx0, top_h, cx1, min(orig_h, mid_y + 40)), "page", None, None))
            tiles.append(((cx0, max(top_h, mid_y - 40), cx1, orig_h), "page", None, None))
        else:
            tiles.append(((cx0, top_h, cx1, orig_h), "page", None, None))

        crops = [
            (
                gray.crop(box),
                _OcrTileSpec(
                    offset=(offset_x + box[0], offset_y + box[1]),
                    surface=surf,
                    mode=mode,
                    max_size=(mw, mh),
                    screen_size=screen_size,
                    mask_overlay=mask_overlay,
                ),
            )
            for box, surf, mw, mh in tiles
            if box[2] > box[0] + 16 and box[3] > box[1] + 16
        ]

    all_cands: list[Control] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        futs = [pool.submit(_tesseract_tsv_on_pil, crop_im, spec) for crop_im, spec in crops]
        for fut in futs:
            cands, _ = fut.result()
            all_cands.extend(cands)
    return all_cands, overall_luma


def _wayland_env() -> dict[str, str]:
    env = dict(os.environ)
    if not env.get("WAYLAND_DISPLAY"):
        rt = Path(env.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
        wl = sorted(p.name for p in rt.glob("wayland-*") if not p.name.endswith(".lock"))
        if wl:
            env["WAYLAND_DISPLAY"] = wl[0]
    return env


def capture_region_png(
    out_path: Path,
    *,
    display: str | None = None,
    region: tuple[int, int, int, int] | None = None,
) -> None:
    if display:
        env = dict(os.environ, DISPLAY=display)
        cmd = ["import", "-window", "root"]
        if region:
            rx, ry, rw, rh = region
            cmd.extend(["-crop", f"{rw}x{rh}+{rx}+{ry}"])
        cmd.append(str(out_path))
        sp.run(cmd, env=env, check=True, timeout=6)
    else:
        env = _wayland_env()
        cmd = ["grim"]
        if out_path.suffix.lower() == ".ppm":
            cmd.extend(["-t", "ppm"])
        if region:
            rx, ry, rw, rh = region
            cmd.extend(["-g", f"{rx},{ry} {rw}x{rh}"])
        cmd.append(str(out_path))
        sp.run(cmd, env=env, check=True, timeout=6)


def _popup_lines_to_controls(
    lines: dict[tuple[str, str, str, str], list[tuple[int, int, int, int, str]]],
    origin: tuple[int, int],
) -> list[Control]:
    x0, y0 = origin
    out: list[Control] = []
    for words in lines.values():
        text = " ".join(it[4] for it in words).strip()
        if len(text) < 3:
            continue
        lx0 = min(it[0] for it in words) + x0
        ly0 = min(it[1] for it in words) + y0
        lx1 = max(it[0] + it[2] for it in words) + x0
        ly1 = max(it[1] + it[3] for it in words) + y0
        out.append(
            Control(
                label=text[:64],
                role="menu-item",
                x=lx0,
                y=ly0,
                width=max(8, lx1 - lx0),
                height=max(8, ly1 - ly0),
                app="screen",
                source="ocr_popup",
                surface="page",
                in_overlay=True,
            )
        )
    out.sort(key=lambda c: c.y)
    return out


def ocr_scan_popup(
    cx: int,
    cy: int,
    *,
    display: str | None = None,
    screen_size: tuple[int, int] | None = None,
    box: tuple[int, int, int, int] = (24, 24, 340, 260),
) -> list[Control]:
    """Ultra-fast (~120 ms) 2x-upscaled OCR specifically for context menus / popovers around (cx, cy)."""
    from PIL import Image, ImageOps, ImageStat

    sw, sh = screen_size or (3840, 2160)
    pad_left, pad_top, width, height = box
    x0 = max(0, cx - pad_left)
    y0 = max(0, cy - pad_top)
    w = min(sw - x0, width)
    h = min(sh - y0, height)
    if w < 40 or h < 40:
        return []
    scale = 2.0
    with tempfile.TemporaryDirectory(prefix="brontes-pop-") as tmp:
        os.chmod(tmp, 0o700)
        shot = Path(tmp) / ("pop.bmp" if display else "pop.ppm")
        capture_region_png(shot, display=display, region=(x0, y0, w, h))
        with Image.open(shot) as raw_im:
            gray = raw_im.convert("L")
            if ImageStat.Stat(gray).mean[0] < 128.0:
                gray = ImageOps.invert(gray)
            gray = ImageOps.autocontrast(gray, cutoff=1)
            up = gray.resize((int(gray.width * scale), int(gray.height * scale)), Image.Resampling.BILINEAR)
        tsv = _run_tesseract_tsv(up, psm="6", timeout=6)

    lines = _parse_tsv_lines(tsv, scale_factor=1.0 / scale, min_conf=25.0)
    return _popup_lines_to_controls(lines, (x0, y0))


def capture_region_jpeg_b64(
    region: tuple[int, int, int, int] | None = None,
    *,
    max_width: int = 1440,
    screen_size: tuple[int, int] | None = None,
    annotate_controls: list[Control] | None = None,
    display: str | None = None,
) -> tuple[str, tuple[int, int, int, int], list[Control]]:
    """Capture region as JPEG (1440px default, overlay masked, optional numbered SoM tags) plus its own OCR text."""
    from PIL import Image, ImageDraw

    with tempfile.TemporaryDirectory(prefix="brontes-shot-") as tmp:
        shot = Path(tmp) / ("screen.bmp" if display else "screen.ppm")
        capture_region_png(shot, display=display, region=region)
        img = Image.open(io.BytesIO(shot.read_bytes())).convert("RGB")
        origin_x, origin_y = (region[0], region[1]) if region else (0, 0)
        # Same origin as the mask below, so OCR reads every pixel that will be sent.
        texts, _ = ocr_extract_controls(shot, (origin_x, origin_y), screen_size=screen_size, mask_overlay=not display)
    orig_w, orig_h = img.size

    mask_box = None if display else _overlay_mask_box(
        img_w=orig_w,
        img_h=orig_h,
        offset_x=origin_x,
        offset_y=origin_y,
        screen_size=screen_size,
    )
    if mask_box is not None:
        ImageDraw.Draw(img).rectangle(list(mask_box), fill=(18, 20, 24))

    scale = 1.0
    if orig_w > max_width:
        scale = max_width / float(orig_w)
        img = img.resize((max_width, max(1, int(round(orig_h * scale)))), Image.BILINEAR)

    if annotate_controls:
        draw = ImageDraw.Draw(img)
        for idx, ctrl in enumerate(annotate_controls[:24], start=1):
            lx = int(round((ctrl.x - origin_x) * scale))
            ly = int(round((ctrl.y - origin_y) * scale))
            lw = max(8, int(round(ctrl.width * scale)))
            lh = max(8, int(round(ctrl.height * scale)))
            if 0 <= lx < img.width and 0 <= ly < img.height:
                draw.rectangle([lx, ly, min(img.width - 1, lx + lw), min(img.height - 1, ly + lh)], outline=(255, 122, 26), width=2)
                tag_x = max(0, lx - 2)
                tag_y = max(0, ly - 14)
                draw.rectangle([tag_x, tag_y, tag_x + 22, tag_y + 13], fill=(255, 122, 26))
                draw.text((tag_x + 2, tag_y + 1), str(idx), fill=(16, 16, 20))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=82)
    return base64.b64encode(buf.getvalue()).decode("ascii"), (origin_x, origin_y, orig_w, orig_h), texts


def ocr_scan_region(
    *,
    display: str | None = None,
    region: tuple[int, int, int, int] | None = None,
    screen_size: tuple[int, int] | None = None,
    dual_theme: bool = False,
    is_browser: bool = True,
) -> list[Control]:
    """Capture active window or screen and return all native-res OCR Controls."""
    offset = (region[0], region[1]) if (region and not display) else (0, 0)
    with tempfile.TemporaryDirectory(prefix="brontes-ocr-") as tmp:
        os.chmod(tmp, 0o700)
        shot = Path(tmp) / ("screen.bmp" if display else "screen.ppm")
        capture_region_png(shot, display=display, region=region)
        mask_overlay = display is None
        cands, luma = ocr_extract_controls(
            shot,
            offset,
            screen_size=screen_size,
            mode="auto",
            mask_overlay=mask_overlay,
            is_browser=is_browser,
        )
        if dual_theme and luma >= 128.0:
            dark_cands, _ = ocr_extract_controls(
                shot,
                offset,
                screen_size=screen_size,
                mode="dark",
                mask_overlay=mask_overlay,
                is_browser=is_browser,
            )
            cands.extend(dark_cands)
    return cands


def capture_patch_hash(cx: int, cy: int, *, half_w: int = 70, half_h: int = 45, screen_size: tuple[int, int] = (3840, 2160)) -> bytes | None:
    """Fast ~15ms local crop around click point for honest post-click visual verification."""
    sw, sh = screen_size
    x0 = max(0, cx - half_w)
    y0 = max(0, cy - half_h)
    w = min(sw - x0, half_w * 2)
    h = min(sh - y0, half_h * 2)
    if w < 16 or h < 16:
        return None
    try:
        return sp.check_output(["grim", "-t", "ppm", "-g", f"{x0},{y0} {w}x{h}", "-"], env=_wayland_env(), timeout=2)
    except Exception:
        return None


def ocr_find_text(
    target: str,
    *,
    region: tuple[int, int, int, int] | None = None,
    display: str | None = None,
    screen_size: tuple[int, int] | None = None,
    min_score: float = 0.55,
) -> RankedMatch | None:
    """Fast native-resolution OCR + phonetic fuzzy matcher."""
    if not norm(target):
        return None
    offset = (region[0], region[1]) if (region and not display) else (0, 0)
    with tempfile.TemporaryDirectory(prefix="brontes-ocr-") as tmp:
        os.chmod(tmp, 0o700)
        shot = Path(tmp) / ("screen.bmp" if display else "screen.ppm")
        capture_region_png(shot, display=display, region=region)
        mask_overlay = display is None
        candidates, luma = ocr_extract_controls(
            shot,
            offset,
            screen_size=screen_size,
            mode="auto",
            mask_overlay=mask_overlay,
        )
        ranked = rank_controls(target, candidates, min_score=min_score)
        if ranked is None and luma >= 128.0:
            dark_cands, _ = ocr_extract_controls(
                shot,
                offset,
                screen_size=screen_size,
                mode="dark",
                mask_overlay=mask_overlay,
            )
            ranked = rank_controls(target, dark_cands, min_score=min_score)
    return ranked
