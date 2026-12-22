"""Target-bound safety policy gate and append-only audit ledger for Brontes Dive.

Every desktop mutation passes through evaluate_policy() BEFORE execution:
- Evaluates the RESOLVED UI control (label, role, href) — not just raw spoken words —
  so clicking a destructive button ("Delete repository", "Send", "Pay") ALWAYS asks
  confirmation even when triggered via coordinate/vision click, while benign navigation
  links ("abre o post do Alex") are not over-gated.
- Refuses hardcoded catastrophic actions (rm -rf /, sudo, secret dumps, raw shell).
- Logs every decision to an owner-only daily JSONL ledger.
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

STATE_DIR = Path(
    os.environ.get("BRONTES_DIVE_STATE", Path.home() / ".local" / "state" / "brontes-dive")
)
LEDGER_DIR = STATE_DIR / "ledger"

REFUSE_PATTERNS = (
    re.compile(r"\brm\s+-rf\s+/", re.IGNORECASE),
    re.compile(r"\b(?:mkfs|dd\s+if=|shutdown|reboot|poweroff)\b", re.IGNORECASE),
    re.compile(r"\b(?:sudo|chmod\s+777|chown\s+root)\b", re.IGNORECASE),
    re.compile(r"(?:\.env\b|id_rsa|api[_-]?key|secret[_-]?token|password\s+dump)", re.IGNORECASE),
)

# Destructive or external-commit UI controls (checked against resolved label + href + action).
DESTRUCTIVE_CONTROL_RE = re.compile(
    r"\b(?:delete|remove|destroy|revoke|purge|trash|discard|lixeira|descartar|apagar|apaga|excluir|exclui|deletar|deleta|remover|"
    r"force\s+push|reset\s+hard|drop\s+table|clear\s+all|limpar\s+tudo|"
    r"send|enviar|envia|submit|publish|publicar|publica|reply\s+all|"
    r"pay|pagar|paga|purchase|comprar|compra|checkout|transfer|transferir|wire\s+money|"
    r"sign\s+out|log\s*out|sair\s+da\s+conta|close\s+account|deactivate|merge\s+pull\s+request)\b",
    re.IGNORECASE,
)

# Utterance-level destructive intent (only for actions without a safe read-only link target).
DESTRUCTIVE_UTTERANCE_RE = re.compile(
    r"\b(?:delete|destroy|apagar|excluir|deletar|enviar\s+email|manda\s+mensagem|"
    r"publicar|postar|pagar|transferir|comprar|git\s+push|force\s+push)\b",
    re.IGNORECASE,
)

READONLY_NAV_ROLES = frozenset({"link", "tab", "page tab", "browser-tab", "window"})
COMMAND_REFUSE_ACTIONS = frozenset({"routine_run", "type_text", "click_and_type", "web_browse"})
MUTATION_ACTIONS = frozenset({"click", "activate_control", "click_and_type", "type_text", "key"})
SAFE_ACTIONS = frozenset(
    {
        "scroll",
        "nav_back",
        "nav_forward",
        "reload",
        "new_tab",
        "reopen_tab",
        "next_tab",
        "prev_tab",
        "tab_index",
        "address_bar",
        "find_in_page",
        "zoom",
        "fullscreen",
        "workspace",
        "workspace_step",
        "move_window_workspace",
        "volume",
        "media",
        "screenshot",
        "focus",
        "open_app",
        "open_url",
        "navigate_target",
        "activate_control",
        "activate_tab",
        "click_and_type",
        "glide",
        "click",
        "drag",
        "key",
        "type_text",
        "close_tab",
        "panteao_status",
        "panteao_open",
        "agents_status",
        "routines_list",
        "web_browse",
        "read_screen",
        "sleep",
        "confirm_yes",
        "confirm_no",
        "clarify_pick",
        "undo",
        "followup_other",
        "followup_retry",
        "followup_browser",
        "followup_prev_window",
    }
)

# Screens that never leave the machine, not even as control labels.
CLOUD_DENIED_HOSTS = (
    "accounts.google.com",
    "myaccount.google.com",
    "mail.google.com",
    "vault.bitwarden.com",
    "1password.com",
    "dashlane.com",
    "stripe.com",
    "paypal.com",
    "nubank.com.br",
    "itau.com.br",
    "bradesco.com.br",
    "bb.com.br",
    "santander.com.br",
    "inter.co",
    "btgpactual.com",
    "xp.com.br",
    "web.whatsapp.com",
    "web.telegram.org",
)
CLOUD_DENIED_WINDOW_RE = re.compile(
    r"\b(?:1password|bitwarden|keepassxc?|dashlane|proton\s?pass|seahorse|pinentry|gcr-prompter|polkit|"
    r"gmail|whatsapp|telegram|paypal|nubank|ita[uú]|bradesco|santander|btg|banco\s+(?:do\s+brasil|inter)|"
    r"internet\s+banking)\b",
    re.IGNORECASE,
)
BROWSER_WINDOW_RE = re.compile(r"helium|chrom|firefox|zen|brave", re.IGNORECASE)
SECRET_FIELD_RE = re.compile(
    r"\b(?:password|passwd|passphrase|passcode|senha|otp|2fa|totp|mfa|cvv|cvc|pin\s?code|(?:c[oó]digo|digite|enter|seu|your)\s+(?:o\s+)?pin|"
    r"verification\s+code|c[oó]digo\s+de\s+(?:verifica[cç][aã]o|seguran[cç]a)|"
    r"(?-i:PIN)|pin[\s:]+(?:(?:e|and)\s+\w+\s+|is\s+)?\d{3,}|card\s+number|n[uú]mero\s+do\s+cart[aã]o|api\s?key|secret\s?key|access\s+token)\b",
    re.IGNORECASE,
)
SECRET_VALUE_RE = re.compile(
    r"\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9]{12,}|\b[A-Fa-f0-9]{32,}\b"
)
SECRET_LABEL_MAX = 40


@dataclass(frozen=True)
class ResolvedControl:
    label: str = ""
    role: str = ""
    href: str = ""


@dataclass(frozen=True)
class PolicyDecision:
    verdict: str  # "run" | "confirm" | "refuse"
    reason: str
    allow_partial: bool = False


def _check_refuse_patterns(action: str, target: str, utterance: str, role_low: str) -> PolicyDecision | None:
    if action not in COMMAND_REFUSE_ACTIONS and role_low in READONLY_NAV_ROLES:
        return None
    cmd_text = f"{action} {target} {utterance}".strip()
    for pat in REFUSE_PATTERNS:
        if pat.search(cmd_text):
            return PolicyDecision("refuse", f"Blocked dangerous pattern: {pat.pattern}")
    return None


def _check_destructive_control(
    action: str, target: str, utterance: str, ctrl: ResolvedControl, role_low: str
) -> PolicyDecision | None:
    resolved_text = f"{ctrl.label} {ctrl.href}".strip()
    if resolved_text and DESTRUCTIVE_CONTROL_RE.search(resolved_text):
        return PolicyDecision("confirm", f"Controle sensível: '{ctrl.label or target}'")
    if action not in MUTATION_ACTIONS:
        return None
    if target and DESTRUCTIVE_CONTROL_RE.search(target):
        return PolicyDecision("confirm", f"Alvo sensível: '{target}'")
    if role_low not in READONLY_NAV_ROLES and utterance and DESTRUCTIVE_UTTERANCE_RE.search(utterance):
        return PolicyDecision("confirm", "Ação destrutiva ou envio externo")
    return None


def evaluate_policy(
    action: str,
    *,
    target: str = "",
    utterance: str = "",
    is_partial: bool = False,
    resolved: ResolvedControl | None = None,
) -> PolicyDecision:
    """Return a target-bound policy verdict."""
    if action == "stop":
        return PolicyDecision("run", "instant_interrupt", allow_partial=True)

    ctrl = resolved or ResolvedControl()
    role_low = (ctrl.role or "").lower()

    refused = _check_refuse_patterns(action, target, utterance, role_low)
    if refused is not None:
        return refused

    # Never commit ordinary mutations mid-speech on partials.
    if is_partial:
        return PolicyDecision("run", "wait_final_utterance", allow_partial=False)

    confirm = _check_destructive_control(action, target, utterance, ctrl, role_low)
    if confirm is not None:
        return confirm

    if action == "routine_run":
        return PolicyDecision("confirm", f"Confirmar execução da rotina '{target}'")

    if action in SAFE_ACTIONS:
        return PolicyDecision("run", "safe_local_action")

    return PolicyDecision("confirm", f"Confirmar ação '{action}'")


def cloud_block_reason(window_class: str, window_title: str, tab_url: str) -> str:
    """Return PT-BR overlay text when this window may not be described to a cloud model."""
    host = (urlsplit(tab_url).hostname or "").lower() if tab_url else ""
    denied_host = any(host == h or host.endswith(f".{h}") or h in window_class.lower() for h in CLOUD_DENIED_HOSTS)
    # A title names the page only in a browser that did not report its URL. Editors put any topic there.
    title = window_title if not host and BROWSER_WINDOW_RE.search(window_class) else ""
    if denied_host or CLOUD_DENIED_WINDOW_RE.search(f"{window_class} {title}"):
        return "Tela sensível; nada foi enviado à nuvem"
    return ""


def _secret_labels(controls: Any) -> list[Any]:
    return [c for c in controls if len(c.label) <= SECRET_LABEL_MAX and SECRET_FIELD_RE.search(c.label)]


def has_secret_field(controls: Any) -> bool:
    return bool(_secret_labels(controls))


def cloud_safe_controls(controls: list[Any], screen: Any) -> list[Any]:
    """Keep controls that may be named to a cloud model.

    Drops other sensitive tabs and windows, plus OCR text that names a secret or sits on or just
    below such a label anywhere on `screen`, where a revealed value would be read.
    """
    fields = _secret_labels(screen)

    def safe(ctrl: Any) -> bool:
        if ctrl.surface in ("browser_tabs", "desktop") and cloud_block_reason(ctrl.app, ctrl.label, ctrl.href):
            return False
        if ctrl.surface == "browser_tabs" and CLOUD_DENIED_WINDOW_RE.search(ctrl.label):
            return False
        if not ctrl.source.startswith("ocr"):
            return True
        near = any(-24 <= ctrl.y - f.y <= f.height + 72 and abs(ctrl.x - f.x) <= 640 for f in fields)
        return not near and not SECRET_FIELD_RE.search(ctrl.label)

    return [c for c in controls if safe(c)]


def cloud_safe_text(window_class: str, text: str) -> bool:
    """True when a remembered command may be repeated to the cloud from another screen."""
    return not (CLOUD_DENIED_WINDOW_RE.search(f"{window_class} {text}") or SECRET_FIELD_RE.search(text))


def redact_for_cloud(text: str) -> str:
    """Remove token-like values plus the query and fragment of every URL."""
    text = re.sub(r"(https?://[^\s?#|\"]+)[?#][^\s|\"]*", r"\1", text)
    return SECRET_VALUE_RE.sub("[redacted]", text)


class Ledger:
    """Append-only daily JSONL action ledger (mode 0700 dir, 0600 files)."""

    def __init__(self, ledger_dir: Path = LEDGER_DIR) -> None:
        self.ledger_dir = ledger_dir
        self.ledger_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.ledger_dir, 0o700)
        except OSError:
            pass

    def _today_path(self) -> Path:
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        return self.ledger_dir / f"{day}.jsonl"

    def append(self, event: str, **fields) -> dict:
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "mono": round(time.monotonic(), 4),
            "event": event,
            **fields,
        }
        path = self._today_path()
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
        return entry

    def tail(self, n: int = 20) -> list[dict]:
        path = self._today_path()
        if not path.exists():
            return []
        lines = path.read_text(encoding="utf-8").splitlines()[-n:]
        out = []
        for ln in lines:
            try:
                out.append(json.loads(ln))
            except json.JSONDecodeError:
                continue
        return out
