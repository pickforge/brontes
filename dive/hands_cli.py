"""Fast Unix-socket client CLI for brontes-handsd (with in-process fallback)."""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
from pathlib import Path

from hands_daemon import DEFAULT_SOCK, HandsEngine


SIMPLE_CMDS = frozenset({"ping", "status", "abort", "panteao", "agents", "routines"})
SCROLL_DELTAS = {
    "down": (0, 1),
    "up": (0, -1),
    "right": (1, 0),
    "left": (-1, 0),
}


def send_socket_rpc(payload: dict, sock_path: Path, timeout: float) -> dict | None:
    sent = False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(timeout)
            s.connect(str(sock_path))
            sent = True
            s.sendall((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
            buf = b""
            while b"\n" not in buf:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
            if buf:
                return json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
    except OSError:
        pass
    # The daemon may still be acting on a request it received. Replaying it would act twice.
    return {"ok": False, "error": "Dive não respondeu a tempo"} if sent else None


def rpc(payload: dict, sock_path: Path = DEFAULT_SOCK, timeout: float = 30.0) -> dict:
    if sock_path.exists():
        reply = send_socket_rpc(payload, sock_path, timeout)
        if reply is not None:
            return reply
    # Fallback: run directly in-process when daemon is not started.
    engine = HandsEngine()
    try:
        return engine.handle_request(payload)
    finally:
        engine.close()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="brontes-hands",
        description="Fluid pointer, AX-first click, reflex router, and Panteao/agent CLI.",
    )
    parser.add_argument("--display", help="Optional X11 display (e.g. :99) for Brontes lab")
    parser.add_argument("--speed", type=float, help="Pointer speed multiplier (0.25-4.0)")
    sub = parser.add_subparsers(dest="sub", required=True)

    for name in ("ping", "status", "abort", "pos", "panteao", "agents", "routines"):
        sub.add_parser(name)

    p_led = sub.add_parser("ledger")
    p_led.add_argument("-n", type=int, default=20)

    p_move = sub.add_parser("move")
    p_move.add_argument("x", type=int)
    p_move.add_argument("y", type=int)
    p_move.add_argument("--duration-ms", type=int)

    p_click = sub.add_parser("click")
    p_click.add_argument("target", nargs="+", help="Either 'x y' or a visible control label")
    p_click.add_argument("--button", type=int, default=1)
    p_click.add_argument("--clicks", type=int, default=1)

    p_drag = sub.add_parser("drag")
    p_drag.add_argument("from_x", type=int)
    p_drag.add_argument("from_y", type=int)
    p_drag.add_argument("to_x", type=int)
    p_drag.add_argument("to_y", type=int)
    p_drag.add_argument("--duration-ms", type=int, default=360)

    p_scroll = sub.add_parser("scroll")
    p_scroll.add_argument("direction", choices=["down", "up", "left", "right"])
    p_scroll.add_argument("steps", type=int, nargs="?", default=6)

    p_key = sub.add_parser("key")
    p_key.add_argument("combo")

    p_type = sub.add_parser("type")
    p_type.add_argument("text", nargs="+")

    p_find = sub.add_parser("find")
    p_find.add_argument("target", nargs="+")
    p_find.add_argument("--app")

    p_do = sub.add_parser("do")
    p_do.add_argument("text", nargs="+")
    p_do.add_argument("--partial", action="store_true")
    return parser


def _move_payload(args: argparse.Namespace) -> dict:
    payload: dict = {"cmd": "move", "x": args.x, "y": args.y}
    if args.duration_ms is not None:
        payload["duration_ms"] = args.duration_ms
    return payload


def _click_payload(args: argparse.Namespace) -> dict:
    if len(args.target) == 2 and all(t.isdigit() for t in args.target):
        return {
            "cmd": "click",
            "x": int(args.target[0]),
            "y": int(args.target[1]),
            "button": args.button,
            "clicks": args.clicks,
        }
    return {"cmd": "click", "target": " ".join(args.target)}


def _scroll_payload(args: argparse.Namespace) -> dict:
    sx, sy = SCROLL_DELTAS[args.direction]
    return {"cmd": "scroll", "delta_y": sy * args.steps, "delta_x": sx * args.steps}


_CMD_BUILDERS = {
    "pos": lambda _a: {"cmd": "cursor_pos"},
    "ledger": lambda a: {"cmd": "ledger", "n": a.n},
    "move": _move_payload,
    "click": _click_payload,
    "drag": lambda a: {
        "cmd": "drag",
        "from_x": a.from_x,
        "from_y": a.from_y,
        "to_x": a.to_x,
        "to_y": a.to_y,
        "duration_ms": a.duration_ms,
    },
    "scroll": _scroll_payload,
    "key": lambda a: {"cmd": "key", "combo": a.combo},
    "type": lambda a: {"cmd": "type", "text": " ".join(a.text)},
    "find": lambda a: {"cmd": "find", "target": " ".join(a.target), "app_hint": a.app},
    "do": lambda a: {"cmd": "do", "text": " ".join(a.text), "partial": a.partial, "addressed": True},
}


def _build_payload(args: argparse.Namespace) -> dict:
    base: dict = {}
    if args.display:
        base["display"] = args.display
    if args.speed is not None:
        base["speed"] = args.speed

    if args.sub in SIMPLE_CMDS:
        return {**base, "cmd": args.sub}
    builder = _CMD_BUILDERS.get(args.sub)
    if builder is None:
        raise ValueError(args.sub)
    return {**base, **builder(args)}


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    payload = _build_payload(args)
    reply = rpc(payload)
    print(json.dumps(reply, ensure_ascii=False, indent=2))
    return 0 if reply.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
