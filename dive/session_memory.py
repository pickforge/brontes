"""Session memory, active-task continuity, adaptive tactic learning, and mid-task steering for Brontes Dive.

Keeps track of:
1. Active / unfinished tasks across turns and workspace switches (TTL 180s), so a user hint like
   "ah, você tem que ir para o Workspace 1" or "volta para o T3" switches context and automatically
   resumes the pending task.
2. Live workspace & app topology (which workspace hosts T3 Code, Helium, Zen, etc.) plus which
   window last displayed PR badges (#467, #611), search inputs, or target labels.
3. Rolling turn history for natural follow-ups ("abre o outro também", "no Zen agora", "tenta de novo",
   "volta lá") and compact LLM prompt context.
4. Safe persisted tactic & workspace priors (~/.local/state/brontes-dive/session_learned.json) with
   zero sensitive transcripts, URLs, or personal content.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from matcher import norm
from policy import cloud_safe_text

LEARNED_PATH = Path.home() / ".local" / "state" / "brontes-dive" / "session_learned.json"
ACTIVE_TASK_TTL_S = 180.0
SCREEN_MEMORY_TTL_S = 600.0

APP_ALIASES: dict[str, tuple[str, ...]] = {
    "t3-code": ("t3-code", "t3 code", "t3code", "t3", "t 3", "d3 code", "d3code", "te tres", "t3 pro"),
    "helium": ("helium", "helion", "healyon", "gilead", "gillian", "navegador", "browser"),
    "zen": ("zen", "zen-browser", "zen browser"),
    "chromium": ("chromium", "chrome"),
    "firefox": ("firefox",),
    "foot": ("foot", "terminal"),
    "ghostty": ("ghostty",),
    "code": ("vscode", "vs code", "code"),
    "obsidian": ("obsidian",),
    "slack": ("slack",),
}


def canonical_app_name(raw: str) -> str:
    low = norm(raw)
    if not low:
        return ""
    for canon, aliases in APP_ALIASES.items():
        if low == canon or any(a == low or (len(a) >= 3 and re.search(rf"\b{re.escape(a)}\b", low)) for a in aliases):
            return canon
    return low.split()[0]


@dataclass
class ActiveTask:
    goal: str
    kind: str  # "open_links" | "search" | "activate" | "generic"
    status: str = "in_progress"  # "in_progress" | "waiting_context" | "partial" | "completed" | "cancelled" | "failed"
    target_browser: str = ""
    wanted_items: list[str] = field(default_factory=list)
    completed_items: list[str] = field(default_factory=list)
    opened_urls: list[str] = field(default_factory=list)
    origin_workspace: str = ""
    origin_window_addr: str = ""
    origin_app: str = ""
    hints: list[str] = field(default_factory=list)
    created_at: float = field(default_factory=time.monotonic)
    updated_at: float = field(default_factory=time.monotonic)

    def is_active(self, now: float | None = None) -> bool:
        t = time.monotonic() if now is None else now
        return self.status in ("in_progress", "waiting_context", "partial") and (t - self.updated_at) <= ACTIVE_TASK_TTL_S

    def touch(self) -> None:
        self.updated_at = time.monotonic()

    def remaining_items(self) -> list[str]:
        done = {norm(x) for x in self.completed_items}
        return [w for w in self.wanted_items if norm(w) not in done]

    def to_dict(self) -> dict[str, Any]:
        return {
            "goal": self.goal[:120],
            "kind": self.kind,
            "status": self.status,
            "target_browser": self.target_browser,
            "wanted_items": list(self.wanted_items),
            "completed_items": list(self.completed_items),
            "opened_urls": list(self.opened_urls),
            "origin_workspace": self.origin_workspace,
            "origin_app": self.origin_app,
            "hints": list(self.hints[-6:]),
            "age_s": round(max(0.0, time.monotonic() - self.updated_at), 1),
        }


@dataclass
class TurnRecord:
    utterance: str
    action: str
    window_class: str = ""
    workspace_id: str = ""
    ok: bool = True
    summary: str = ""
    opened_urls: list[str] = field(default_factory=list)
    opened_tags: list[str] = field(default_factory=list)
    browser: str = ""
    ts: float = field(default_factory=time.monotonic)


VALID_BROWSERS = frozenset({"helium", "zen", "chrome", "chromium", "firefox", "brave"})


def _parse_tactics(raw: Any) -> dict[str, dict[str, str]]:
    if not isinstance(raw, dict):
        return {}
    return {
        str(k)[:32]: {str(ik)[:32]: str(iv)[:32] for ik, iv in v.items()}
        for k, v in raw.items()
        if isinstance(v, dict)
    }


def _parse_workspaces(raw: Any) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {}
    return {
        str(k)[:32]: v
        for k, v in raw.items()
        if isinstance(v, int) and 1 <= v <= 20
    }


def _extract_workspace_id(ws_obj: Any) -> str:
    if isinstance(ws_obj, dict):
        return str(ws_obj.get("id") or ws_obj.get("name") or "")
    if ws_obj is not None:
        return str(ws_obj)
    return ""


def _extract_screen_controls(controls: list[Any]) -> tuple[list[str], list[str]]:
    links: list[str] = []
    labels: list[str] = []
    for ctrl in controls:
        lbl = str(getattr(ctrl, "label", "") or "").strip()
        if not lbl:
            continue
        role = str(getattr(ctrl, "role", "") or "").strip()
        if role == "ocr-link" or re.fullmatch(r"#\d{1,6}", lbl):
            if lbl not in links:
                links.append(lbl)
        elif len(labels) < 40 and len(lbl) <= 32 and lbl not in labels:
            labels.append(lbl)
    return links, labels


def _score_link_location(info: dict[str, Any], now: float, want_norm: set[str]) -> float | None:
    ts = float(info.get("ts") or 0.0)
    if now - ts > SCREEN_MEMORY_TTL_S:
        return None
    links = info.get("links") or []
    if not links:
        return None
    score = ts
    if want_norm and (want_norm & {norm(link) for link in links}):
        score += 10000.0
    return score


def _extend_unique(target: list[str], items: list[str] | None) -> None:
    for item in items or ():
        if item and item not in target:
            target.append(item)


def _format_active_task_line(task: ActiveTask) -> str:
    parts = [f"ActiveTask({task.status}): {task.goal[:80]}"]
    if task.target_browser:
        parts.append(f"browser={task.target_browser}")
    if task.completed_items:
        parts.append(f"done={task.completed_items}")
    rem = task.remaining_items()
    if rem:
        parts.append(f"rem={rem}")
    if task.hints:
        parts.append(f"hints={task.hints[-3:]}")
    return " | ".join(parts)


def _format_recent_turns(turns: list[TurnRecord]) -> str:
    recent = [
        f"{r.action}({r.utterance[:26]})->{'ok' if r.ok else 'fail'}"
        for r in turns[-3:]
        if cloud_safe_text(r.window_class, r.utterance)
    ]
    return "RecentTurns: " + "; ".join(recent)


class SessionMemory:
    """Thread-safe working memory + learned priors for a live Brontes Dive session."""

    def __init__(self, *, persist_path: Path | None = None, load_persisted: bool = True) -> None:
        self._lock = threading.RLock()
        self._persist_path = persist_path or LEARNED_PATH
        self.active_task: ActiveTask | None = None
        self.turns: list[TurnRecord] = []
        # app_canon -> {"workspace": int|str, "address": str, "class": str, "title": str, "ts": float}
        self.app_locations: dict[str, dict[str, Any]] = {}
        # workspace_str -> list[app_canon]
        self.workspace_apps: dict[str, list[str]] = {}
        # window_addr -> {"app": str, "workspace": str, "title": str, "links": list[str], "labels": list[str], "ts": float}
        self.screen_items: dict[str, dict[str, Any]] = {}
        # Last seen PR link set on any window (for "abre o outro também")
        self.last_seen_links: list[str] = []
        self.last_opened_tags: list[str] = []
        self.last_opened_urls: list[str] = []
        self.preferred_browser: str = "helium"
        self.previous_window_addr: str = ""
        self.previous_workspace_id: str = ""
        self.current_window_addr: str = ""
        self.current_workspace_id: str = ""
        # Learned priors (safe non-sensitive keys only)
        self.app_tactics: dict[str, dict[str, str]] = {}
        self.learned_workspaces: dict[str, int] = {}
        # Mid-task steering hints queue
        self._pending_steers: list[dict[str, Any]] = []
        if load_persisted:
            self._load()

    # ------------------------------------------------------------------
    # Safe persistence (tactics & workspace priors only, zero transcripts)
    # ------------------------------------------------------------------

    def _load(self) -> None:
        try:
            if not self._persist_path.exists():
                return
            data = json.loads(self._persist_path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict):
            return
        tactics = _parse_tactics(data.get("app_tactics"))
        if tactics:
            self.app_tactics = tactics
        self.learned_workspaces.update(_parse_workspaces(data.get("learned_workspaces")))
        pref = str(data.get("preferred_browser") or "").strip().lower()
        if pref in VALID_BROWSERS:
            self.preferred_browser = pref

    def _save(self) -> None:
        if os.environ.get("BRONTES_DISABLE_MEMORY_PERSIST") == "1":
            return
        try:
            self._persist_path.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                "app_tactics": self.app_tactics,
                "learned_workspaces": self.learned_workspaces,
                "preferred_browser": self.preferred_browser,
            }
            tmp = self._persist_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self._persist_path)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Observation & topology learning
    # ------------------------------------------------------------------

    def _record_window_entry(self, client: dict[str, Any], now: float, ws_map: dict[str, list[str]]) -> None:
        cls = str(client.get("class") or "").strip()
        title = str(client.get("title") or "").strip()
        canon = canonical_app_name(cls or title)
        if not canon:
            return
        ws_id = _extract_workspace_id(client.get("workspace"))
        self.app_locations[canon] = {
            "workspace": ws_id,
            "address": str(client.get("address") or "").strip(),
            "class": cls,
            "title": title[:80],
            "ts": now,
        }
        if not ws_id:
            return
        apps = ws_map.setdefault(ws_id, [])
        if canon not in apps:
            apps.append(canon)
        if ws_id.isdigit():
            self.learned_workspaces[canon] = int(ws_id)

    def observe_windows(self, clients: list[dict[str, Any]]) -> None:
        now = time.monotonic()
        with self._lock:
            ws_map: dict[str, list[str]] = {}
            for c in clients:
                self._record_window_entry(c, now, ws_map)
            if ws_map:
                self.workspace_apps = ws_map

    def _update_focus_tracking(self, window_addr: str, workspace_id: str) -> None:
        if window_addr and window_addr != self.current_window_addr:
            if self.current_window_addr:
                self.previous_window_addr = self.current_window_addr
                self.previous_workspace_id = self.current_workspace_id
            self.current_window_addr = window_addr
            self.current_workspace_id = workspace_id
            return
        if workspace_id and workspace_id != self.current_workspace_id:
            if self.current_workspace_id:
                self.previous_workspace_id = self.current_workspace_id
            self.current_workspace_id = workspace_id

    def observe_screen(
        self,
        *,
        window_addr: str,
        window_class: str,
        window_title: str,
        workspace_id: str,
        controls: list[Any],
    ) -> None:
        now = time.monotonic()
        with self._lock:
            self._update_focus_tracking(window_addr, workspace_id)
            links, labels = _extract_screen_controls(controls)
            canon = canonical_app_name(window_class or window_title)
            key = window_addr or canon or "default"
            prev = self.screen_items.get(key) or {}
            # Preserve link memory if this quick non-OCR pass saw zero links on the same window.
            fallback_links = list(prev.get("links") or []) if not controls else []
            effective_links = links or fallback_links
            self.screen_items[key] = {
                "window_addr": window_addr,
                "app": canon,
                "window_class": window_class,
                "workspace": workspace_id,
                "title": window_title[:80],
                "links": effective_links,
                "labels": labels,
                "ts": now,
            }
            if links:
                self.last_seen_links = list(links)
            if canon and workspace_id and workspace_id.isdigit():
                self.learned_workspaces[canon] = int(workspace_id)

    def record_tactic(self, app_class: str, intent: str, tactic: str) -> None:
        canon = canonical_app_name(app_class)
        if not canon or not intent or not tactic:
            return
        with self._lock:
            slot = self.app_tactics.setdefault(canon, {})
            if slot.get(intent) != tactic:
                slot[intent] = tactic
                self._save()

    def get_tactic(self, app_class: str, intent: str) -> str | None:
        canon = canonical_app_name(app_class)
        with self._lock:
            return (self.app_tactics.get(canon) or {}).get(intent)

    def learn_app_workspace(self, app_name: str, workspace_id: int) -> None:
        canon = canonical_app_name(app_name)
        if not canon or not (1 <= workspace_id <= 20):
            return
        with self._lock:
            if self.learned_workspaces.get(canon) != workspace_id:
                self.learned_workspaces[canon] = workspace_id
                self._save()

    def set_preferred_browser(self, browser: str) -> None:
        b = (browser or "").strip().lower()
        if b in {"helium", "zen", "chrome", "chromium", "firefox", "brave"}:
            with self._lock:
                if self.preferred_browser != b:
                    self.preferred_browser = b
                    self._save()

    def find_location_with_links(self, wanted: list[str] | None = None) -> dict[str, Any] | None:
        """Return the freshest window/workspace known to display PR links (#NNN)."""
        now = time.monotonic()
        want_norm = {norm(w) for w in (wanted or []) if w and w != "all_prs"}
        with self._lock:
            best: tuple[float, dict[str, Any]] | None = None
            for info in self.screen_items.values():
                score = _score_link_location(info, now, want_norm)
                if score is not None and (best is None or score > best[0]):
                    best = (score, dict(info))
            return best[1] if best else None

    # ------------------------------------------------------------------
    # Active Task Lifecycle & Live Steering
    # ------------------------------------------------------------------

    def start_or_update_task(self, task: ActiveTask) -> ActiveTask:
        with self._lock:
            if not task.target_browser:
                task.target_browser = self.preferred_browser or "helium"
            task.origin_app = canonical_app_name(task.origin_app)
            self.active_task = task
            return task

    def get_active_task(self) -> ActiveTask | None:
        with self._lock:
            if self.active_task and self.active_task.is_active():
                return self.active_task
            return None

    def mark_task_progress(
        self,
        *,
        status: str | None = None,
        completed_items: list[str] | None = None,
        opened_urls: list[str] | None = None,
        hint: str = "",
    ) -> None:
        with self._lock:
            t = self.active_task
            if t is None:
                return
            if status:
                t.status = status
            _extend_unique(t.completed_items, completed_items)
            _extend_unique(t.opened_urls, opened_urls)
            if hint:
                t.hints.append(hint[:100])
                t.hints = t.hints[-8:]
            t.touch()

    def clear_active_task(self, reason: str = "cancelled") -> None:
        with self._lock:
            if self.active_task is not None:
                self.active_task.status = reason
            self._pending_steers.clear()

    def push_steer(self, text: str, parsed: dict[str, Any] | None = None) -> dict[str, Any]:
        """Inject a live mid-task steering cue from voice_dive while a task is executing."""
        now = time.monotonic()
        text = text.strip() if cloud_safe_text("", text) else "[private]"
        item = {"text": text.strip(), "parsed": dict(parsed or {}), "ts": now}
        with self._lock:
            self._pending_steers.append(item)
            self._pending_steers = self._pending_steers[-6:]
            if self.active_task and self.active_task.is_active(now):
                self.active_task.hints.append(text.strip()[:100])
                self.active_task.touch()
                return {"ok": True, "applied_live": True, "task_goal": self.active_task.goal[:80]}
            return {"ok": True, "applied_live": False, "queued": True}

    def pop_steers(self) -> list[dict[str, Any]]:
        with self._lock:
            out = list(self._pending_steers)
            self._pending_steers.clear()
            return out

    def has_pending_steer(self) -> bool:
        with self._lock:
            return bool(self._pending_steers)

    # ------------------------------------------------------------------
    # Turn History & Follow-up Resolution
    # ------------------------------------------------------------------

    def record_turn(self, turn: TurnRecord) -> None:
        with self._lock:
            explicit_browser = turn.browser
            turn.utterance = turn.utterance[:140]
            turn.window_class = turn.window_class[:32]
            turn.workspace_id = str(turn.workspace_id or "")
            turn.summary = turn.summary[:60]
            turn.opened_urls = list(turn.opened_urls or [])
            turn.opened_tags = list(turn.opened_tags or [])
            turn.browser = explicit_browser or self.preferred_browser or "helium"
            if not turn.ts:
                turn.ts = time.monotonic()
            self.turns.append(turn)
            self.turns = self.turns[-12:]
            if turn.opened_urls:
                self.last_opened_urls = list(turn.opened_urls)
            if turn.opened_tags:
                self.last_opened_tags = list(turn.opened_tags)
            if explicit_browser:
                self.set_preferred_browser(explicit_browser)

    def get_remaining_other_links(self) -> list[str]:
        """For follow-ups like 'abre o outro também' / 'open the other one'."""
        with self._lock:
            opened = {norm(t) for t in self.last_opened_tags}
            rem = [t for t in self.last_seen_links if norm(t) not in opened]
            return rem

    def get_last_retryable_goal(self) -> str | None:
        """For follow-ups like 'tenta de novo' / 'try again'."""
        with self._lock:
            t = self.active_task
            newest_turn = self.turns[-1].ts if self.turns else 0.0
            if t and (t.is_active() or (t.status == "failed" and t.updated_at >= newest_turn)):
                return t.goal
            for rec in reversed(self.turns):
                if rec.action not in {"retry", "stop", "sleep"} and rec.utterance:
                    return rec.utterance
            return None

    def format_for_llm(self) -> str:
        """Compact 2-5 line memory block injected into LLM prompts."""
        lines: list[str] = []
        with self._lock:
            t = self.get_active_task()
            if t is not None and cloud_safe_text(t.origin_app, t.goal):
                lines.append(_format_active_task_line(t))
            if self.workspace_apps:
                ws_parts = [f"WS{ws}:{','.join(apps[:3])}" for ws, apps in sorted(self.workspace_apps.items())[:5]]
                lines.append("Workspaces: " + " | ".join(ws_parts))
            link_loc = self.find_location_with_links()
            if link_loc:
                app_label = link_loc.get("app") or link_loc.get("window_class")
                ws_label = link_loc.get("workspace") or "?"
                lines.append(f"KnownLinks: {link_loc.get('links', [])[:4]} in {app_label} (WS{ws_label})")
            if self.turns:
                lines.append(_format_recent_turns(self.turns))
        return "\n".join(lines)

    def status_dict(self) -> dict[str, Any]:
        with self._lock:
            t = self.get_active_task()
            return {
                "active_task": t.to_dict() if t else None,
                "preferred_browser": self.preferred_browser,
                "learned_workspaces": dict(self.learned_workspaces),
                "app_tactics": dict(self.app_tactics),
                "last_seen_links": list(self.last_seen_links[:6]),
                "recent_turns": len(self.turns),
            }


def parse_steering_cue(text: str) -> dict[str, Any] | None:
    """Detect natural PT-BR/EN context-steering hints (workspace switch, app switch, tactic hint).

    Matches phrases like:
    - "ah, você tem que ir para o Workspace 1"
    - "vai pro Workspace 1 do Walmart" (dictation quirk for Omarchy)
    - "tá no workspace 1"
    - "volta para o T3" / "volta pro T3 Code"
    - "usa o botão direito" / "copia o link"
    """
    low = norm(text)
    if not low:
        return None
    # Workspace steering (tolerates conversational prefixes and dictation tails like "do Walmart" / "por exemplo")
    m_ws = re.search(
        r"(?:workspace|area|espaco)\s+(\d{1,2})\b",
        low,
    )
    if m_ws and re.search(
        r"\b(?:ir\s+p(?:a?ra|ro)|vai\s+p(?:a?ra|ro)|va\s+p(?:a?ra|ro)|volta\s+p(?:a?ra|ro)|muda\s+p(?:a?ra|ro)|ta\s+n[oa]|esta\s+n[oa]|fica\s+n[oa]|switch\s+to|go\s+to|back\s+to|it'?s\s+in|tem\s+que\s+ir)\b|^workspace\s+\d",
        low,
    ):
        return {"kind": "workspace", "id": int(m_ws.group(1)), "raw": text.strip()}

    # Return/focus app steering ("volta para o T3", "tá no T3 Code", "abre no T3", "volta pro Helium")
    m_app = re.search(
        r"\b(?:volta\s+p(?:a?ra|ro)|voltar\s+p(?:a?ra|ro)|vai\s+p(?:a?ra|ro)|va\s+p(?:a?ra|ro)|ta\s+n[oa]|esta\s+n[oa]|go\s+back\s+to|back\s+to|switch\s+to)\s+(?:o\s+|a\s+|the\s+|meu\s+|my\s+)?(t\s*3(?:\s*code|\s*pro)?|d\s*3\s*code|te\s+tres|helium|helion|healyon|zen|chromium|chrome|firefox|terminal|foot|ghostty|slack|obsidian)\b",
        low,
    )
    if m_app:
        return {"kind": "focus_app", "app": canonical_app_name(m_app.group(1)), "raw": text.strip()}

    # Tactic steering ("usa o botão direito", "copia o link", "use right click")
    if re.search(r"\b(?:botao\s+direito|right\s+click|copia\s+o\s+link|copy\s+link)\b", low):
        return {"kind": "tactic", "tactic": "right_click_copy_link", "raw": text.strip()}

    return None
