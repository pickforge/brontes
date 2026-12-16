"""Fast argv-only controller + live NDJSON watcher for the Brontes Dive Omarchy plugin."""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess as sp
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hands_cli import rpc as hands_rpc

RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
STATE_JSON = RUNTIME_DIR / "brontes-dive-state.json"
UI_SOCK = RUNTIME_DIR / "brontes-dive-ui.sock"
CURSOR_SOCK = RUNTIME_DIR / "brontes-cursor.sock"
MUTED_FLAG = RUNTIME_DIR / "brontes-dive-muted"
CONFIRM_DONE_FLAG = RUNTIME_DIR / "brontes-confirm-done"
STATE_DIR = Path(
    os.environ.get("BRONTES_DIVE_STATE", Path.home() / ".local" / "state" / "brontes-dive")
)
MODE_JSON = STATE_DIR / "mode.json"


def _unit_active(unit: str) -> bool:
    res = sp.run(
        ["systemctl", "--user", "is-active", "--quiet", unit],
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
        timeout=3,
    )
    return res.returncode == 0


def _read_mode() -> bool:
    if not MODE_JSON.exists():
        return True
    try:
        return bool(json.loads(MODE_JSON.read_text(encoding="utf-8")).get("always_awake", True))
    except Exception:
        return True


def _write_mode(always_awake: bool) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(STATE_DIR, 0o700)
    tmp = MODE_JSON.with_suffix(".tmp")
    tmp.write_text(json.dumps({"always_awake": bool(always_awake)}), encoding="utf-8")
    tmp.replace(MODE_JSON)


def _clean_text(value: object, limit: int = 96) -> str:
    text = str(value or "").replace("<", "").replace(">", "").replace("\n", " ").strip()
    return text[:limit]


VALID_PHASES = frozenset(
    ("starting", "asleep", "awake", "hearing", "acting", "confirming", "paused_lalia", "muted")
)


def _load_state_json() -> dict | None:
    if not STATE_JSON.exists():
        return None
    try:
        raw = json.loads(STATE_JSON.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else None
    except Exception:
        return None


def _apply_running_state(status: dict, muted: bool) -> None:
    status["phase"] = "muted" if muted else "starting"
    raw = _load_state_json()
    if raw is None:
        return
    st = str(raw.get("phase") or raw.get("state") or "")
    if st in VALID_PHASES:
        status["phase"] = st
    if muted:
        status["phase"] = "muted"
    status["transcript"] = _clean_text(raw.get("transcript", ""), 90)
    status["lastAction"] = _clean_text(raw.get("lastAction", ""), 64)
    status["actionOk"] = raw.get("actionOk")
    status["tier"] = _clean_text(raw.get("tier", ""), 20)
    status["sttMs"] = int(round(float(raw.get("sttMs") or raw.get("stt_ms") or 0)))
    status["pendingText"] = _clean_text(raw.get("pendingText", ""), 64)
    status["level"] = 0.0 if muted else float(raw.get("level") or 0.0)
    status["hearing"] = False if muted else bool(raw.get("hearing", False))
    status["laliaPaused"] = bool(raw.get("laliaPaused", False))


def get_status() -> dict:
    running = _unit_active("brontes-dive.service")
    muted = MUTED_FLAG.exists()
    status = {
        "ok": True,
        "running": running,
        "handsRunning": _unit_active("brontes-handsd.service"),
        "alwaysAwake": _read_mode(),
        "phase": "off",
        "level": 0.0,
        "hearing": False,
        "laliaPaused": False,
        "muted": muted,
        "transcript": "",
        "lastAction": "",
        "actionOk": None,
        "tier": "",
        "sttMs": 0,
        "pendingText": "",
    }
    if running:
        _apply_running_state(status, muted)
    return status


def _emit_buffer_lines(buf: bytes) -> bytes:
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        if line.strip():
            sys.stdout.write(line.decode("utf-8", errors="replace") + "\n")
            sys.stdout.flush()
    return buf


def _stream_socket_lines(sock_path: Path) -> bool:
    if not sock_path.exists():
        return False
    connected = False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.connect(str(sock_path))
            connected = True
            buf = b""
            while True:
                chunk = s.recv(8192)
                if not chunk:
                    return True
                buf = _emit_buffer_lines(buf + chunk)
    except OSError:
        return connected


def watch_stream() -> int:
    """Stream live 15 Hz NDJSON frames when running, and clean idle heartbeats when off."""
    last_off_sent = False
    while True:
        if _stream_socket_lines(UI_SOCK):
            last_off_sent = False
        st = get_status()
        if st["running"] or not last_off_sent:
            sys.stdout.write(json.dumps(st, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            last_off_sent = not st["running"]
        time.sleep(0.35 if st["running"] else 1.2)


def watch_cursor_stream() -> int:
    """Stream Brontes custom ghost cursor motion/click events from brontes-handsd."""
    while True:
        _stream_socket_lines(CURSOR_SOCK)
        time.sleep(0.8)


def start_dive(always_awake: bool | None = None) -> dict:
    if always_awake is not None:
        _write_mode(always_awake)
    if not _unit_active("brontes-handsd.service"):
        sp.run(["systemctl", "--user", "start", "brontes-handsd.service"], check=False, timeout=5)
    sp.run(["systemctl", "--user", "start", "brontes-dive.service"], check=True, timeout=8)
    return get_status()


def stop_dive() -> dict:
    sp.run(["systemctl", "--user", "stop", "brontes-dive.service"], check=False, timeout=8)
    for path in (STATE_JSON, UI_SOCK):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
    return get_status()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="brontes-dive-ctl")
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("status", "watch", "cursor-watch", "stop", "toggle", "confirm", "deny", "abort", "mute", "unmute", "toggle-mute"):
        sub.add_parser(name)
    p_start = sub.add_parser("start")
    p_start.add_argument("--always-awake", action="store_true")
    p_start.add_argument("--wake-word", action="store_true")
    p_mode = sub.add_parser("set-mode")
    p_mode.add_argument("mode", choices=["wake", "continuous"])
    return parser


def _cmd_start(args: argparse.Namespace) -> dict:
    mode = True if args.always_awake else (False if args.wake_word else None)
    return start_dive(mode)


def _cmd_set_mode(args: argparse.Namespace) -> dict:
    _write_mode(args.mode == "continuous")
    if _unit_active("brontes-dive.service"):
        sp.run(["systemctl", "--user", "restart", "brontes-dive.service"], check=False, timeout=8)
    return get_status()


def _cmd_confirm_action(text: str, flag_value: str) -> dict:
    hands_rpc({"cmd": "do", "text": text, "addressed": True})
    CONFIRM_DONE_FLAG.write_text(flag_value, encoding="utf-8")
    return get_status()


def _cmd_mute() -> dict:
    MUTED_FLAG.write_text("1", encoding="utf-8")
    hands_rpc({"cmd": "abort"})
    return get_status()


def _cmd_unmute() -> dict:
    MUTED_FLAG.unlink(missing_ok=True)
    return get_status()


def _cmd_toggle_mute() -> dict:
    return _cmd_unmute() if MUTED_FLAG.exists() else _cmd_mute()


_CMD_HANDLERS = {
    "status": lambda _a: get_status(),
    "start": _cmd_start,
    "stop": lambda _a: stop_dive(),
    "toggle": lambda _a: stop_dive() if _unit_active("brontes-dive.service") else start_dive(),
    "set-mode": _cmd_set_mode,
    "confirm": lambda _a: _cmd_confirm_action("confirma", "confirm"),
    "deny": lambda _a: _cmd_confirm_action("cancela", "deny"),
    "abort": lambda _a: (hands_rpc({"cmd": "abort"}), get_status())[1],
    "mute": lambda _a: _cmd_mute(),
    "unmute": lambda _a: _cmd_unmute(),
    "toggle-mute": lambda _a: _cmd_toggle_mute(),
}


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.cmd == "watch":
        return watch_stream()
    if args.cmd == "cursor-watch":
        return watch_cursor_stream()
    handler = _CMD_HANDLERS.get(args.cmd)
    if handler is None:
        raise ValueError(args.cmd)
    out = handler(args)
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
