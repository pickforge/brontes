"""Live bridge to Panteao, Hermes Gateway, coding agents, and local routines."""

from __future__ import annotations

import json
import os
import re
import subprocess as sp
from pathlib import Path

ROUTINE_DIRS = [
    Path(os.environ.get("BRONTES_ROUTINES_DIR", Path.home() / ".local" / "share" / "brontes-dive" / "routines")),
    Path.home() / ".local" / "bin",
]

SAFE_ROUTINE_PREFIXES = ("panteao-", "brontes-", "pickforge-", "devloop-")


def _systemd_state(unit: str) -> str:
    try:
        out = sp.check_output(
            ["systemctl", "--user", "is-active", unit],
            text=True,
            timeout=2,
            stderr=sp.DEVNULL,
        ).strip()
        return out or "unknown"
    except sp.CalledProcessError as exc:
        return (exc.output or "inactive").strip()
    except Exception:
        return "unavailable"


def panteao_status() -> dict:
    """Return live status of local gateway, dictation, and Brontes Dive services."""
    hermes_unit = os.environ.get("BRONTES_HERMES_UNIT", "hermes-gateway.service")
    services = {
        "hermes_gateway": _systemd_state(hermes_unit),
        "lalia_dictation": _systemd_state("lalia.service"),
        "brontes_handsd": _systemd_state("brontes-handsd.service"),
        "brontes_dive": _systemd_state("brontes-dive.service"),
    }
    hermes_home = Path(os.environ.get("BRONTES_HERMES_HOME", Path.home() / ".hermes"))
    board_html = Path(
        os.environ.get(
            "BRONTES_BOARD_HTML",
            Path.home() / ".local" / "share" / "brontes-dive" / "board.html",
        )
    )
    return {
        "ok": True,
        "services": services,
        "hermes_home_exists": hermes_home.is_dir(),
        "board_central": str(board_html) if board_html.exists() else None,
    }


def agents_status() -> dict:
    """Discover active coding agents and Brontes lab sessions on this machine."""
    procs: list[dict] = []
    try:
        ps = sp.check_output(
            ["ps", "-eo", "pid,etimes,comm,args", "--no-headers"],
            text=True,
            timeout=2,
        )
        patterns = re.compile(
            r"\b(?:claude|codex|antigravity|t3-code|hermes|brontes-web|brontes-viewer|whisper-server|ollama)\b",
            re.IGNORECASE,
        )
        for line in ps.splitlines():
            parts = line.strip().split(None, 3)
            if len(parts) < 4:
                continue
            pid, etimes, comm, args = parts
            if patterns.search(args) and "ps -eo" not in args:
                procs.append(
                    {
                        "pid": int(pid),
                        "uptime_s": int(etimes),
                        "comm": comm,
                        "cmd": args[:140],
                    }
                )
    except Exception:
        pass

    brontes_sessions = []
    try:
        out = sp.check_output(
            ["brontes-lab", "session", "list", "--json"],
            text=True,
            timeout=4,
            stderr=sp.DEVNULL,
        )
        parsed = json.loads(out)
        brontes_sessions = parsed.get("sessions", []) if isinstance(parsed, dict) else []
    except Exception:
        pass

    return {
        "ok": True,
        "active_agent_processes": len(procs),
        "processes": procs[:25],
        "brontes_sessions": brontes_sessions,
    }


def _scan_routine_dir(base: Path, seen: set[str]) -> list[dict]:
    if not base.is_dir():
        return []
    found: list[dict] = []
    for item in sorted(base.iterdir()):
        if not item.is_file() or not os.access(item, os.X_OK):
            continue
        name = item.name
        if base.name == "bin" and not name.startswith(SAFE_ROUTINE_PREFIXES):
            continue
        if name in seen:
            continue
        seen.add(name)
        found.append({"name": name, "path": str(item)})
    return found


def _list_user_timers() -> list[str]:
    try:
        out = sp.check_output(
            ["systemctl", "--user", "list-timers", "--no-legend", "--no-pager"],
            text=True,
            timeout=2,
            stderr=sp.DEVNULL,
        )
    except Exception:
        return []
    return [line.strip()[:120] for line in out.splitlines() if line.strip()]


def list_routines() -> dict:
    """List discoverable local scripts/routines and user systemd timers."""
    scripts: list[dict] = []
    seen: set[str] = set()
    for base in ROUTINE_DIRS:
        scripts.extend(_scan_routine_dir(base, seen))
    timers = _list_user_timers()
    return {"ok": True, "routines": scripts[:40], "timers": timers[:20]}


def resolve_routine(name: str) -> Path | None:
    needle = re.sub(r"[^a-z0-9_-]+", "", name.casefold())
    if not needle:
        return None
    for entry in list_routines()["routines"]:
        cand = re.sub(r"[^a-z0-9_-]+", "", entry["name"].casefold())
        if cand == needle or needle in cand:
            return Path(entry["path"])
    return None
