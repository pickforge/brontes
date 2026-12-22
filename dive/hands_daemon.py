"""Resident fast hands daemon (brontes-handsd) with live UI index & closed-world ID resolver.

Architecture (post-council redesign):
- Live UIIndex (Helium MV3 extension DOM + tabs, Hyprland windows, AT-SPI2 with Wayland
  origin correction, native-res tiled OCR cache) + dynamic Whisper screen vocabulary
- Closed-world bilingual phonetic+fuzzy matcher with confidence bands & runner-up margin
- Closed-world cloud ID picker (structurally forbids downgrading an admitted command into
  'chatter') + 1440px SoM-annotated vision fallback for icons/layouts. No local model.
- Target-bound safety policy evaluated on the resolved UI element (not raw speech), with
  window/document-bound confirmations
- Utterance-scoped abort flag for true instant barge-in
- Closed-loop verification (semantic DOM/tab state or post-click window/title check)
"""

from __future__ import annotations

import json
import os
import re
import shlex
import signal
import socket
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

from a11y import Control, list_atspi_controls_with_diag
from cloud_planner import CloudPlanner, PlannerCancelled, PlannerUnavailable
from earcons import play as play_earcon
from hands_actions import (
    ActionOpts,
    ActivateOpts,
    CandidateQuery,
    PickQuery,
    activate_control,
    activate_multiple,
    clean_typed_value,
    collect_pick_ids,
    execute_action,
    format_compact_cands,
    pick_id,
    resolve_and_activate_control,
    select_candidates_for_llm,
)
from hands_goals import (
    STEP_FILE,
    apply_live_steers,
    maybe_resume_active_task,
    needs_goal_loop,
    read_clipboard_text,
    run_goal_loop,
    set_live_step,
)
from matcher import PersonalAliasStore, norm, rank_controls
from motion import HyprIPC, WaylandHands, X11Hands
from panteao_bridge import agents_status, list_routines, panteao_status
from policy import (
    SECRET_FIELD_RE,
    Ledger,
    cloud_block_reason,
    cloud_safe_controls,
    cloud_safe_text,
    redact_for_cloud,
)
from reflex import ReflexContext, match_reflex, strip_wake_word
from session_memory import SessionMemory, canonical_app_name, parse_steering_cue
from ui_index import BROWSER_CLASSES, UIIndex, UISnapshot

DEFAULT_SOCK = (
    Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    / "brontes-hands.sock"
)
CURSOR_SOCK = (
    Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    / "brontes-cursor.sock"
)

DESKTOP_STOP_WORDS = {
    "on", "in", "at", "to", "my", "the", "no", "na", "do", "da", "de", "em", "pro", "pra", "for", "with",
}
WINDOW_STOP_WORDS = {
    "on", "in", "at", "to", "my", "the", "no", "na", "do", "da", "de", "em", "pro", "pra",
}
INPUT_FOCUS_HINTS = (
    "search", "busca", "pesquisa", "filter", "filtro", "input", "textbox",
    "entry", "chat", "prompt", "ask", "message", "url", "address",
)

FOLLOW_UP_WINDOW_S = 12.0
COMMAND_HINT_RE = re.compile(
    r"\b(?:open|abr(?:e|a|ir)|clic\w*|cliq\w*|click|cleek|teak|tick\w*|step on|tap|toca|toque|go|vai (?:pro|pra|para)|digit\w+|"
    r"escrev\w+|type|vai (?:la )?(?:no|na|em)|delet\w*|apag\w*|exclu\w*|remov\w*|envia\w*|send|submit|toggle|ativar?|"
    r"desativar?|check|uncheck|hide|escond\w*|filtr\w*|filter|press|apert\w*|hit|switch|button|icone|icon|"
    r"scroll|rola|foca|focus|fech\w+|close|selecion\w+|select|marca|desmarca|muda (?:pro|pra|para)|"
    r"switch to|mostra|show me|procura|pesquisa|busca|search|(?:quero|queria|preciso|pode|poderia) (?:ver|abrir|ir|voltar)|"
    r"volta (?:pro|pra|para)|entra (?:em|no|na)|prs?|pull requests?|browser|navegador|aba|janela|botao|menu|link)\b"
)

_set_live_step = set_live_step
_read_clipboard_text = read_clipboard_text


def _read_desktop_name(entry: Path) -> str:
    try:
        for line in entry.read_text(encoding="utf-8", errors="ignore").splitlines()[:40]:
            if line.startswith("Name="):
                return line.split("=", 1)[1].strip().casefold()
    except OSError:
        return ""
    return ""


def _score_desktop_entry(q_clean: str, q_tokens: list[str], entry: Path) -> int:
    stem = entry.stem.casefold()
    name = _read_desktop_name(entry)
    if q_clean == stem or q_clean == name:
        return 100
    words = set(re.findall(r"[a-z0-9]+", f"{stem} {name}"))
    if all(t in words for t in q_tokens):
        return 80 - min(20, max(0, len(words) - len(q_tokens)) * 4)
    return 0


def _score_window_client(q: str, tokens: list[str], client: dict) -> int:
    cls = (client.get("class") or "").casefold()
    title = (client.get("title") or "").casefold()
    if q and (q == cls or q in cls):
        return 100
    if q and q in title:
        return 85
    if not tokens:
        return 0
    win_words = set(re.findall(r"[a-z0-9]+", f"{cls} {title}"))
    if all(t in win_words or t in cls for t in tokens):
        return 75
    return 0


def _parse_focused_monitor_size(mons: list[dict]) -> tuple[int, int] | None:
    if not mons:
        return None
    focused = next((m for m in mons if m.get("focused")), mons[0])
    scale = float(focused.get("scale") or 1.0)
    w = int(round(int(focused["width"]) / scale))
    h = int(round(int(focused["height"]) / scale))
    return (w, h) if w > 0 and h > 0 else None


class CursorBroadcaster:
    """Owner-only Unix socket pushing custom Brontes ghost-cursor animations to IslandService.qml."""

    def __init__(self, sock_path: Path = CURSOR_SOCK) -> None:
        self.sock_path = sock_path
        self._lock = threading.Lock()
        self._clients: list[socket.socket] = []
        self._server: socket.socket | None = None
        self._stop = threading.Event()
        self._seq = 0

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
        srv.listen(8)
        srv.settimeout(0.5)
        self._server = srv
        threading.Thread(target=self._accept_loop, daemon=True, name="brontes-cursor-accept").start()

    def _accept_loop(self) -> None:
        assert self._server is not None
        while not self._stop.is_set():
            try:
                conn, _ = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            conn.setblocking(False)
            with self._lock:
                self._clients.append(conn)

    def emit(self, event: str, x: int, y: int, label: str = "", duration_ms: int = 240) -> None:
        with self._lock:
            self._seq += 1
            payload = {
                "seq": self._seq,
                "event": event,
                "x": int(x),
                "y": int(y),
                "label": str(label or "")[:32],
                "durationMs": int(duration_ms),
                "ts": round(time.time(), 3),
            }
            line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
            alive: list[socket.socket] = []
            for client in self._clients:
                try:
                    client.sendall(line)
                    alive.append(client)
                except OSError:
                    try:
                        client.close()
                    except OSError:
                        pass
            self._clients = alive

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
            for client in self._clients:
                try:
                    client.close()
                except OSError:
                    pass
            self._clients.clear()
        if bound:
            try:
                self.sock_path.unlink(missing_ok=True)
            except OSError:
                pass


class HandsEngine:
    """Resident actuation + live UI index + closed-world ID resolver + verification engine."""

    def __init__(self, *, start_ui_index: bool = True) -> None:
        self.hypr = HyprIPC()
        self._wayland: WaylandHands | None = None
        self._x11: dict[str, X11Hands] = {}
        self._lock = threading.RLock()
        self._abort_gen = 0
        self._run_gen = 0
        self.ledger = Ledger()
        self.aliases = PersonalAliasStore()
        self.pending_confirmation: dict | None = None
        self.pending_clarify: dict | None = None
        self.last_reversible: dict | None = None
        self.recent_history: list[dict] = []
        self.last_search_box: tuple[int, int, float] | None = None
        self.memory = SessionMemory()
        self.context_switcher = None  # Optional test hook for simulated workspace/window switches in isolated Xvfb
        self.context_info_fn = None  # Optional test hook returning {"window_addr", "window_class", "workspace_id"} in Xvfb
        self.planner = CloudPlanner()
        self._cached_screen_size: tuple[int, int] | None = None
        self.ui_index = UIIndex(self.hypr, self._screen_size)
        self.cursor = CursorBroadcaster()
        if start_ui_index:
            self.ui_index.start()
            self.cursor.start()

    def close(self) -> None:
        self.planner.close()
        self.ui_index.stop()
        self.cursor.stop()
        with self._lock:
            if self._wayland is not None:
                try:
                    self._wayland.close()
                except Exception:
                    pass
                self._wayland = None
            for dpy in list(self._x11.values()):
                try:
                    dpy.close()
                except Exception:
                    pass
            self._x11.clear()

    def _get_wayland(self) -> WaylandHands:
        with self._lock:
            if self._wayland is None:
                self._wayland = WaylandHands(self.hypr)
            return self._wayland

    def _get_x11(self, display: str) -> X11Hands:
        with self._lock:
            hands = self._x11.get(display)
            if hands is None:
                hands = X11Hands(display)
                self._x11[display] = hands
            return hands

    def _drop_x11(self, display: str) -> None:
        with self._lock:
            hands = self._x11.pop(display, None)
            if hands is not None:
                try:
                    hands.close()
                except Exception:
                    pass

    def _hands(self, display: str | None = None):
        return self._get_x11(display) if display else self._get_wayland()

    def _abort_check(self) -> bool:
        return self._abort_gen != self._run_gen

    def trigger_abort(self) -> dict:
        with self._lock:
            self._abort_gen += 1
        self.pending_confirmation = None
        self.pending_clarify = None
        self.memory.clear_active_task("cancelled")
        play_earcon("stop")
        self.ledger.append("abort", abort_gen=self._abort_gen)
        return {"ok": True, "aborted": True}

    def _screen_size(self) -> tuple[int, int]:
        if self._cached_screen_size is not None:
            return self._cached_screen_size
        if self.hypr.available:
            try:
                size = _parse_focused_monitor_size(json.loads(self.hypr.send("j/monitors")))
                if size is not None:
                    self._cached_screen_size = size
                    return size
            except Exception:
                pass
        return (3840, 2160)

    def _active_window_is_browser(self) -> bool:
        if not self.hypr.available:
            return False
        try:
            cls = str(self.hypr.active_window().get("class") or "").lower()
            return any(b in cls for b in BROWSER_CLASSES)
        except Exception:
            return False

    def _discover_desktop_app(self, query: str) -> str | None:
        q_clean = query.casefold().strip()
        q_tokens = [w for w in re.findall(r"[a-z0-9]+", q_clean) if len(w) >= 3 and w not in DESKTOP_STOP_WORDS]
        if not q_tokens:
            return None
        dirs = (
            Path.home() / ".local" / "share" / "applications",
            Path("/usr/share/applications"),
        )
        best: tuple[int, str] | None = None
        for app_dir in dirs:
            if not app_dir.is_dir():
                continue
            for entry in app_dir.glob("*.desktop"):
                score = _score_desktop_entry(q_clean, q_tokens, entry)
                if score > 0 and (best is None or score > best[0]):
                    best = (score, entry.name)
        return best[1] if best else None

    def _focus_window_only(self, query: str) -> dict:
        if not self.hypr.available:
            return {"ok": False, "error": "Hyprland unavailable"}
        prev_addr = self._safe_active_window_addr()
        q = query.casefold().strip()
        tokens = [w for w in re.findall(r"[a-z0-9]+", q) if len(w) >= 3 and w not in WINDOW_STOP_WORDS]
        best_client = None
        best_score = 0
        for client in self.hypr.clients():
            score = _score_window_client(q, tokens, client)
            if score > best_score:
                best_score = score
                best_client = client
        if not best_client or not best_client.get("address"):
            return {"ok": False, "error": f"Janela '{query}' não encontrada"}
        addr = best_client["address"]
        self.hypr.focus_window(addr)
        if prev_addr and prev_addr != addr:
            self.last_reversible = {"kind": "focus_window", "prev_addr": prev_addr}
        return {
            "ok": True,
            "verified": True,
            "focused": best_client.get("class") or best_client.get("title"),
            "address": addr,
            "summary": f"janela {best_client.get('class') or query}",
        }

    def _safe_active_window_addr(self) -> str:
        try:
            return str(self.hypr.active_window().get("address") or "")
        except Exception:
            return ""

    def _focus_or_launch(self, query: str, app_cmd: str | None = None) -> dict:
        res = self._focus_window_only(query)
        if res.get("ok"):
            return res
        desktop_id = app_cmd if (app_cmd and app_cmd.endswith(".desktop")) else self._discover_desktop_app(query)
        if desktop_id:
            self.hypr.exec_cmd(f"uwsm-app -- gtk-launch {desktop_id}")
            return {"ok": True, "launched": desktop_id, "summary": f"abriu {query}"}
        if app_cmd:
            self.hypr.exec_cmd(app_cmd)
            return {"ok": True, "launched": app_cmd, "summary": f"abriu {query}"}
        return {"ok": False, "error": f"App '{query}' não encontrado"}

    def _open_url_in_browser(self, url: str, browser: str = "helium") -> dict:
        if not re.match(r"^https?://", url):
            return {"ok": False, "error": "URL must start with http:// or https://"}
        browser = (browser or "helium").lower().strip()
        focused = self._focus_or_launch(browser)
        if browser == "helium" and self.ui_index.bridge.connected:
            ext_res = self.ui_index.bridge.rpc("open_url", {"url": url})
            if ext_res.get("ok"):
                return {
                    "ok": True,
                    "verified": True,
                    "opened_url": url,
                    "browser": browser,
                    "via": "helium_ext",
                    "summary": f"{url.replace('https://', '').replace('www.', '')[:28]} ({browser})",
                }
        helium_bin = os.environ.get("BRONTES_HELIUM_BIN", "helium")
        browser_cmds = {
            "helium": helium_bin,
            "zen": "zen-browser",
            "chrome": "chromium",
            "chromium": "chromium",
            "firefox": "firefox",
            "brave": "brave",
        }
        bin_cmd = browser_cmds.get(browser, helium_bin)
        if self.hypr.available:
            self.hypr.exec_cmd(f"uwsm-app -- {bin_cmd} {shlex.quote(url)}")
            return {
                "ok": True,
                "opened_url": url,
                "browser": browser,
                "focused": bool(focused.get("ok")),
                "summary": f"{url.replace('https://', '').replace('www.', '')[:28]} ({browser})",
            }
        sp.Popen([bin_cmd, url], stdout=sp.DEVNULL, stderr=sp.DEVNULL, start_new_session=True)
        return {"ok": True, "opened_url": url, "browser": browser}

    def plan_json(self, messages: list[dict], schema: dict, snap: UISnapshot, *, spoken: str) -> dict:
        """Ask the cloud planner about `snap`. Raises PlannerUnavailable instead of guessing."""
        blocked = cloud_block_reason(snap.window_class, snap.window_title, snap.tab_url)
        if blocked:
            raise PlannerUnavailable(blocked)
        if snap.has_secret_field or SECRET_FIELD_RE.search(spoken):
            raise PlannerUnavailable("Senha na tela ou na fala; nada foi enviado")
        safe = [{**m, "content": redact_for_cloud(m["content"])} for m in messages]
        return self.planner.ask(safe, schema, abort_fn=self._abort_check)

    @staticmethod
    def _format_compact_cands(candidates: list[Control], snap: UISnapshot, *, limit: int = 36) -> str:
        return format_compact_cands(candidates, snap, limit=limit)

    def _recent_input_focus(self) -> bool:
        """True if the user just clicked a search/input field within the last 12 seconds."""
        if not self.recent_history:
            return False
        last = self.recent_history[-1]
        if (time.monotonic() - float(last.get("ts") or 0.0)) > 12.0:
            return False
        lbl = norm(str(last.get("clicked") or ""))
        role = str(last.get("role") or "").lower()
        return any(k in lbl or k in role for k in INPUT_FOCUS_HINTS)

    @staticmethod
    def _looks_like_command(text: str) -> bool:
        low = norm(text)
        if not low:
            return False
        if re.search(r"#\d{1,6}\b|\bhashtag\s+\d{1,6}\b", text, re.IGNORECASE):
            return True
        return bool(
            re.match(
                r"^(?:open|abre|abra|abrir|click|clica|clique|tap|toca|toque|go\s+to|vai\s+p|va\s+p|type|write|digita|escreve|scroll|rola|focus|foca|close|fecha|select|seleciona|switch|muda)\b",
                low,
            )
        )

    @staticmethod
    def _may_be_command(text: str, snap: UISnapshot) -> bool:
        """Decide locally if unaddressed speech is worth a cloud call. Room talk stays on this machine."""
        low = norm(text)
        if COMMAND_HINT_RE.search(low):
            return True
        return len(low.split()) <= 6 and rank_controls(text, snap.for_surface("page"), min_score=0.72) is not None

    def _pick_id(
        self,
        utterance: str,
        spoken_target: str,
        snap: UISnapshot,
        candidates: list[Control],
        *,
        admitted_command: bool = False,
    ) -> dict | None:
        return pick_id(self, PickQuery(utterance, spoken_target, snap, candidates, admitted_command=admitted_command))

    def _record_history(self, utterance: str, ctrl: Control, snap: UISnapshot) -> None:
        self.recent_history.append(
            {
                "ts": time.monotonic(),
                "utterance": utterance[:80],
                "clicked": ctrl.label[:50],
                "role": ctrl.role,
                "overlay": snap.active_overlay,
                "private": bool(
                    snap.has_secret_field
                    or cloud_block_reason(snap.window_class, snap.window_title, snap.tab_url)
                    or not cloud_safe_text(snap.window_class, ctrl.label)
                ),
            }
        )
        if len(self.recent_history) > 8:
            self.recent_history = self.recent_history[-8:]

    def _current_ctx_meta(self, snap: UISnapshot) -> tuple[str, str, str]:
        if self.context_info_fn is not None:
            try:
                info = self.context_info_fn() or {}
                return (
                    str(info.get("window_addr") or snap.window_addr or ""),
                    str(info.get("window_class") or snap.window_class or ""),
                    str(info.get("workspace_id") or snap.workspace_id or ""),
                )
            except Exception:
                pass
        return snap.window_addr, snap.window_class, str(snap.workspace_id or "")

    def _observe_snapshot(self, snap: UISnapshot) -> None:
        if snap.has_secret_field or cloud_block_reason(snap.window_class, snap.window_title, snap.tab_url):
            return  # Remembered links reach later cloud requests.
        try:
            w_addr, w_cls, ws_id = self._current_ctx_meta(snap)
            self.memory.observe_screen(
                window_addr=w_addr,
                window_class=w_cls,
                window_title=snap.window_title,
                workspace_id=ws_id,
                controls=cloud_safe_controls(list(snap.controls), snap.controls),
            )
        except Exception:
            pass

    def _switch_context(self, kind: str, target: object, *, display: str | None = None) -> dict:
        """Switch workspace or focus an app window cleanly (supports isolated Xvfb test switcher hook)."""
        if self.context_switcher is not None:
            res = self.context_switcher(kind, target)
            if res.get("ok"):
                self.ui_index.invalidate_ocr()
            return res
        if kind == "workspace":
            if not self.hypr.available:
                return {"ok": False, "error": "Hyprland unavailable"}
            out = self.hypr.focus_workspace(int(target))
            self.ui_index.invalidate_ocr()
            return {"ok": True, "workspace": int(target), "reply": out, "summary": f"WS {int(target)}"}
        if kind == "focus":
            return self._switch_focus_context(str(target))
        return {"ok": False, "error": f"Unknown context switch: {kind}"}

    def _switch_focus_context(self, query: str) -> dict:
        res = self._focus_window_only(query)
        if not res.get("ok"):
            ws_id = self.memory.learned_workspaces.get(canonical_app_name(query))
            if ws_id and self.hypr.available:
                self.hypr.focus_workspace(ws_id)
                time.sleep(0.14)
                res = self._focus_window_only(query)
        if res.get("ok"):
            self.ui_index.invalidate_ocr()
        return res

    def _apply_live_steers(self, *, display: str | None = None, steps_taken: list[dict] | None = None) -> bool:
        return apply_live_steers(self, display=display, steps_taken=steps_taken)

    def _maybe_resume_active_task(
        self,
        *,
        display: str | None = None,
        speed: float | None = None,
        context_note: str = "",
    ) -> dict | None:
        return maybe_resume_active_task(self, display=display, speed=speed, context_note=context_note)

    def _run_goal_loop(
        self,
        utterance: str,
        *,
        display: str | None = None,
        speed: float | None = None,
        max_steps: int = 9,
    ) -> dict:
        return run_goal_loop(self, utterance, display=display, speed=speed, max_steps=max_steps)

    def _warm_planner(self) -> dict:
        """Boot the cloud planner while the user is still speaking."""
        try:
            self.planner.warm()
        except (OSError, PlannerUnavailable) as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True}

    def _handle_readonly_cmd(self, cmd: str, req: dict, display: str | None, t0: float) -> dict | None:
        if cmd == "ping":
            return {"ok": True, "pong": True, "pid": os.getpid()}
        if cmd == "warm":
            return self._warm_planner()
        if cmd == "status":
            return {
                "ok": True,
                "pid": os.getpid(),
                "hyprland": self.hypr.available,
                "browser_extension": self.ui_index.bridge.connected,
                "x11_displays": list(self._x11.keys()),
                "pending_confirmation": bool(self.pending_confirmation),
                "pending_clarify": bool(self.pending_clarify),
                "memory": self.memory.status_dict(),
                "panteao": panteao_status(),
            }
        if cmd == "memory":
            return {"ok": True, **self.memory.status_dict()}
        if cmd == "steer":
            return self._handle_steer_cmd(req)
        if cmd == "abort":
            return self.trigger_abort()
        if cmd == "drop_display" and display:
            self._drop_x11(str(display))
            return {"ok": True}
        if cmd == "cursor_pos":
            x, y = self._hands(display).cursor_pos()
            return {"ok": True, "x": x, "y": y}
        if cmd == "find":
            ctrls, diag = list_atspi_controls_with_diag(app_hint=req.get("app_hint"))
            ranked = rank_controls(str(req["target"]), ctrls)
            return {
                "ok": ranked is not None,
                "control": ranked.control.to_dict() if ranked else None,
                "scanned": len(ctrls),
                "atspi_diag": diag,
                "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
            }
        return self._handle_info_cmd(cmd, req)

    def _handle_info_cmd(self, cmd: str, req: dict) -> dict | None:
        if cmd == "panteao":
            return panteao_status()
        if cmd == "agents":
            return agents_status()
        if cmd == "routines":
            return list_routines()
        if cmd == "ledger":
            return {"ok": True, "entries": self.ledger.tail(int(req.get("n", 20)))}
        return None

    def _handle_steer_cmd(self, req: dict) -> dict:
        steer_txt = str(req.get("text") or "").strip()
        if not steer_txt:
            return {"ok": False, "error": "empty steer text"}
        parsed = parse_steering_cue(steer_txt)
        rep = self.memory.push_steer(steer_txt, parsed)
        self.ledger.append("steer", text=steer_txt[:100], applied_live=bool(rep.get("applied_live")))
        return rep

    def _handle_direct_cmd(self, cmd: str, req: dict, display: str | None, speed: float | None) -> dict | None:
        opts = ActionOpts(display=display, speed=speed)
        if cmd == "move":
            return execute_action(self, "glide", {"x": req["x"], "y": req["y"], "duration_ms": req.get("duration_ms")}, opts)
        if cmd == "click":
            args = (
                {"x": req["x"], "y": req["y"], "button": req.get("button", 1), "clicks": req.get("clicks", 1)}
                if "x" in req and "y" in req
                else {"target": req["target"]}
            )
            return execute_action(self, "click", args, opts)
        if cmd == "drag":
            drag_args = {
                "from_x": req["from_x"],
                "from_y": req["from_y"],
                "to_x": req["to_x"],
                "to_y": req["to_y"],
                "duration_ms": req.get("duration_ms", 360),
            }
            return execute_action(self, "drag", drag_args, opts)
        if cmd == "scroll":
            scroll_args = {
                "delta_y": req.get("delta_y", 0),
                "delta_x": req.get("delta_x", 0),
                "x": req.get("x"),
                "y": req.get("y"),
            }
            return execute_action(self, "scroll", scroll_args, opts)
        if cmd == "key":
            return execute_action(self, "key", {"combo": req["combo"]}, ActionOpts(display=display))
        if cmd == "type":
            return execute_action(self, "type_text", {"text": req["text"]}, ActionOpts(display=display))
        return None

    def _freeform_click_and_type(self, pick: dict, command: str, snap: UISnapshot, opts: ActionOpts) -> dict | None:
        chosen = snap.by_id(str(pick["id"]))
        if chosen is None:
            return None
        act_opts = ActivateOpts(display=opts.display, speed=opts.speed, utterance=command, spoken_target=chosen.label)
        c_res = activate_control(self, chosen, snap, act_opts)
        if not c_res.get("ok") or c_res.get("needs_confirmation") or c_res.get("aborted"):
            c_res["tier"] = "id_llm"
            return c_res
        time.sleep(0.14)
        val = clean_typed_value(str(pick["value"]))
        t_res = self._hands(opts.display).type_text(val)
        return {
            **c_res,
            "ok": bool(t_res.get("ok", False)),
            "typed": val,
            "summary": f"→ {chosen.label[:16]}: {val[:18]}",
            "tier": "id_llm",
        }

    def _dispatch_freeform_pick(
        self,
        pick: dict,
        command: str,
        snap: UISnapshot,
        opts: ActionOpts,
        is_cmd: bool,
    ) -> dict | None:
        kind = pick.get("kind")
        if kind == "chatter":
            return {"ok": True, "ignored": "chatter", "tier": "cloud_llm"}
        if kind == "click_and_type" and pick.get("id") and pick.get("value"):
            return self._freeform_click_and_type(pick, command, snap, opts)
        if kind == "type_text" and pick.get("value"):
            val = clean_typed_value(str(pick["value"]))
            t_res = execute_action(self, "type_text", {"text": val}, opts)
            t_res["tier"] = "id_llm"
            t_res["summary"] = f"⌨ {val[:22]}"
            return t_res
        if kind == "open_url" and is_cmd and pick.get("value"):
            url_val = str(pick["value"]).strip()
            if url_val.startswith(("https://", "http://")):
                u_res = self._open_url_in_browser(url_val, browser="helium")
                u_res["tier"] = "id_llm"
                return u_res
        if kind == "pick_ids":
            valid = collect_pick_ids(pick, snap)
            if valid:
                res = activate_multiple(self, valid, snap, ActivateOpts(display=opts.display, speed=opts.speed, utterance=command))
                res["tier"] = "id_llm_multi"
                return res
        return self._dispatch_freeform_nav(pick, command, snap, opts)

    def _dispatch_freeform_nav(self, pick: dict, command: str, snap: UISnapshot, opts: ActionOpts) -> dict | None:
        kind = pick.get("kind")
        if kind == "pick_id" and pick.get("id"):
            chosen = snap.by_id(str(pick["id"]))
            if chosen is not None:
                act_opts = ActivateOpts(display=opts.display, speed=opts.speed, utterance=command, spoken_target=command)
                res = activate_control(self, chosen, snap, act_opts)
                res["tier"] = "id_llm"
                return res
        if kind == "focus_window" and pick.get("value"):
            res = self._focus_window_only(str(pick["value"]))
            res["tier"] = "cloud_llm"
            return res
        if kind == "scroll" and pick.get("value"):
            dy = 10 if "down" in str(pick["value"]).lower() else -10
            res = execute_action(self, "scroll", {"delta_y": dy}, opts)
            res["tier"] = "cloud_llm"
            return res
        if kind == "need_vision":
            return resolve_and_activate_control(
                self,
                {"target": command, "surface": "page", "allow_window_fallback": False},
                ActionOpts(display=opts.display, speed=opts.speed, utterance=command),
            )
        return None

    def _handle_do_cmd(self, req: dict, display: str | None, speed: float | None, t0: float) -> dict:
        raw_text = str(req.get("text", "")).strip()
        is_partial = bool(req.get("partial", False))
        addressed_txt, cleaned = strip_wake_word(raw_text)
        addressed = bool(req.get("addressed", False)) or addressed_txt
        command = cleaned if addressed_txt else raw_text

        waiting_confirm = self.pending_confirmation is not None and (time.monotonic() - self.pending_confirmation["created_at"]) <= 30.0
        waiting_clarify = self.pending_clarify is not None and (time.monotonic() - self.pending_clarify["ts"]) <= 15.0
        is_browser = False if display else self._active_window_is_browser()

        reflex = match_reflex(
            command,
            ctx=ReflexContext(
                waiting_confirmation=waiting_confirm,
                waiting_clarify=waiting_clarify,
                addressed=addressed,
                recent_cmd_age_s=float(req.get("recent_cmd_age_s", 999.0)),
                active_is_browser=is_browser,
            ),
        )
        route_ms = round((time.monotonic() - t0) * 1000.0, 2)
        if reflex is not None:
            if not is_partial and reflex.action in {"activate_control", "click"} and needs_goal_loop(command, active_is_browser=is_browser):
                return run_goal_loop(self, command, display=display, speed=speed)
            opts = ActionOpts(display=display, speed=speed, utterance=command, is_partial=is_partial)
            res = execute_action(self, reflex.action, reflex.args, opts)
            res.setdefault("tier", "reflex")
            res["route_ms"] = route_ms
            res.setdefault("matched_reflex", reflex.label)
            return res

        if is_partial:
            return {"ok": True, "tier": "partial_skip", "route_ms": route_ms}
        engaged = addressed or float(req.get("recent_cmd_age_s", 999.0)) <= FOLLOW_UP_WINDOW_S
        may_plan = engaged or self._looks_like_command(command) or bool(COMMAND_HINT_RE.search(norm(command)))
        if may_plan and needs_goal_loop(command, active_is_browser=is_browser):
            return run_goal_loop(self, command, display=display, speed=speed)
        return self._handle_freeform_do(command, display, speed, t0, engaged=engaged)

    def _handle_freeform_do(
        self, command: str, display: str | None, speed: float | None, t0: float, *, engaged: bool
    ) -> dict:
        is_cmd = self._looks_like_command(command)
        recent_input = self._recent_input_focus()
        snap = self.ui_index.snapshot(display=display, allow_ocr=False)
        may_name_label = engaged or bool(COMMAND_HINT_RE.search(norm(command))) or len(command.split()) <= 6
        if not snap.browser_connected and (is_cmd or recent_input or may_name_label):
            snap = self.ui_index.snapshot(display=display, allow_ocr=True)
        if not (is_cmd or recent_input or engaged) and not self._may_be_command(command, snap):
            return {"ok": True, "ignored": "chatter", "tier": "local_chatter"}
        top_cands = select_candidates_for_llm(CandidateQuery(command, command, snap, allow_desktop=False))
        pick = pick_id(self, PickQuery(command, command, snap, top_cands, admitted_command=is_cmd, allow_type=recent_input))
        plan_ms = round((time.monotonic() - t0) * 1000.0, 2)

        opts = ActionOpts(display=display, speed=speed, utterance=command)
        res = self._dispatch_freeform_pick(pick, command, snap, opts, is_cmd)
        if res is not None:
            if pick.get("kind") not in {"scroll", "need_vision"}:
                res.setdefault("plan_ms", plan_ms)
            return res
        return {
            "ok": False,
            "tier": "unresolved",
            "plan_ms": plan_ms,
            "error": str(pick.get("reason") or "Comando não resolvido na tela")[:48],
        }

    def handle_request(self, req: dict) -> dict:
        try:
            return self._route_request(req)
        except PlannerCancelled:
            return {"ok": False, "aborted": True, "tier": "cloud_llm"}
        except PlannerUnavailable as exc:
            play_earcon("error")
            self.ledger.append("planner.unavailable", reason=str(exc))
            return {"ok": False, "tier": "cloud_unavailable", "error": str(exc)}

    def _route_request(self, req: dict) -> dict:
        t0 = time.monotonic()
        cmd = str(req.get("cmd", "")).strip()
        display = req.get("display")
        speed = req.get("speed")

        readonly_res = self._handle_readonly_cmd(cmd, req, display, t0)
        if readonly_res is not None:
            return readonly_res

        # Snapshot abort generation ONLY for mutating commands (read-only queries never clear an active abort).
        with self._lock:
            self._run_gen = self._abort_gen

        direct_res = self._handle_direct_cmd(cmd, req, display, speed)
        if direct_res is not None:
            return direct_res
        if cmd == "do":
            return self._handle_do_cmd(req, display, speed, t0)
        return {"ok": False, "error": f"Unknown cmd: {cmd}"}


def serve(sock_path: Path = DEFAULT_SOCK) -> None:
    if sock_path.exists():
        try:
            sock_path.unlink()
        except OSError:
            pass
    engine = HandsEngine()
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old_umask = os.umask(0o177)
    try:
        server.bind(str(sock_path))
        os.chmod(sock_path, 0o600)
    finally:
        os.umask(old_umask)
    server.listen(32)
    stop_event = threading.Event()

    def _handle_sig(_signum, _frame):
        stop_event.set()
        try:
            server.close()
        except OSError:
            pass

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)

    def handle_client(conn: socket.socket) -> None:
        with conn:
            buf = b""
            while not stop_event.is_set():
                data = conn.recv(65536)
                if not data:
                    break
                buf += data
                while b"\n" in buf:
                    raw_line, buf = buf.split(b"\n", 1)
                    if not raw_line.strip():
                        continue
                    try:
                        req = json.loads(raw_line.decode("utf-8"))
                        reply = engine.handle_request(req)
                    except Exception as exc:
                        reply = {"ok": False, "error": str(exc)}
                    conn.sendall((json.dumps(reply, ensure_ascii=False) + "\n").encode("utf-8"))

    print(json.dumps({"event": "ready", "socket": str(sock_path), "pid": os.getpid()}), flush=True)
    try:
        while not stop_event.is_set():
            try:
                conn, _ = server.accept()
            except OSError:
                break
            threading.Thread(target=handle_client, args=(conn,), daemon=True).start()
    finally:
        engine.close()
        try:
            sock_path.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    sock = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SOCK
    serve(sock)
