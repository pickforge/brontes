"""Lean deterministic reflexes + typed bilingual intent parser (PT-BR + EN).

Changes from council audit:
- Confirmation in always-on mode requires explicit 'confirma'/'confirm' (NEVER bare 'ok'/'vai'/'manda').
- Bare 1-word key reflexes ('volta', 'enter', 'salva', 'copia', 'cola', 'tab') require
  explicit wake-word addressing OR a recent accepted command (<= 8s), preventing room talk
  from triggering accidental shortcuts.
- Navigation/click utterances emit a Typed Intent (`activate_control`) that is NEVER
  reclassified as chatter and prioritizes visible screen elements over desktop app aliases
  (so 'Go to the code' on GitHub clicks the Code tab instead of launching VS Code!).
- Supports numbered disambiguation ('1', '2', '3', 'primeiro', 'segundo') when clarify is active.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from urllib.parse import quote_plus

from matcher import clean_query, phonetic_word, similarity
from session_memory import parse_steering_cue

WAKE_WORDS = (
    "brontes",
    "brontis",
    "bronches",
    "bronte",
    "prontes",
    "prontos",
    "skydive",
    "sky dive",
    "dive",
    "jarhead",
)


def fold(text: str) -> str:
    s = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"\s+", " ", s).strip()


def strip_wake_word(text: str) -> tuple[bool, str]:
    """Return (addressed_by_name, remaining_command)."""
    raw = text.strip()
    low = fold(raw).lower()
    for wake in WAKE_WORDS:
        m = re.match(rf"^(?:ei\s+|hey\s+|oi\s+|ok\s+)?{wake}[\s,.:!?-]+(.*)$", low)
        if m:
            tail_len = len(m.group(1))
            orig_tail = raw[len(raw) - tail_len :].strip() if tail_len else ""
            return True, orig_tail
        if low == wake:
            return True, ""
    return False, raw


@dataclass(frozen=True)
class ReflexAction:
    action: str
    args: dict
    confidence: float = 1.0
    label: str = ""
    admitted_command: bool = True


SITE_URLS = {
    "youtube": "https://www.youtube.com",
    "yt": "https://www.youtube.com",
    "github": "https://github.com",
    "gmail": "https://mail.google.com",
    "google": "https://www.google.com",
    "x": "https://x.com",
    "twitter": "https://x.com",
    "reddit": "https://www.reddit.com",
    "chatgpt": "https://chatgpt.com",
    "claude": "https://claude.ai",
    "huggingface": "https://huggingface.co",
    "hugging face": "https://huggingface.co",
    "figma": "https://www.figma.com",
    "notion": "https://www.notion.so",
    "linear": "https://linear.app",
    "vercel": "https://vercel.com",
    "whatsapp": "https://web.whatsapp.com",
    "linkedin": "https://www.linkedin.com",
    "instagram": "https://www.instagram.com",
    "wikipedia": "https://pt.wikipedia.org",
    "mdn": "https://developer.mozilla.org",
    "panteao": "http://127.0.0.1:4417",
    "youtube studio": "https://studio.youtube.com",
    "google drive": "https://drive.google.com",
    "drive": "https://drive.google.com",
    "google calendar": "https://calendar.google.com",
    "calendar": "https://calendar.google.com",
    "bitbucket": "https://bitbucket.org",
    "stripe": "https://dashboard.stripe.com",
    "spotify": "https://open.spotify.com",
}

CANONICAL_BROWSERS = ("helium", "zen", "chrome", "chromium", "firefox", "brave")

# Unambiguous desktop app launches (excludes words like "code", "files", "teams", "resolve"
# that collide with web/GitHub UI controls when a browser is focused!).
DESKTOP_APPS = {
    "helium": ("helium.desktop", "helium"),
    "navegador": ("helium.desktop", "helium"),
    "browser": ("helium.desktop", "helium"),
    "zen": ("zen-browser", "zen"),
    "chrome": ("chromium", "chrome"),
    "chromium": ("chromium", "chromium"),
    "terminal": ("foot", "foot"),
    "foot": ("foot", "foot"),
    "ghostty": ("ghostty", "ghostty"),
    "alacritty": ("alacritty", "alacritty"),
    "kitty": ("kitty", "kitty"),
    "slack": ("slack", "slack"),
    "discord": ("discord", "discord"),
    "spotify": ("spotify", "spotify"),
    "t3": ("t3-code", "t3code"),
    "t3 code": ("t3-code", "t3code"),
    "t3code": ("t3-code", "t3code"),
    "vscode": ("code", "code"),
    "vs code": ("code", "code"),
    "davinci": ("resolve", "davinci"),
    "davinci resolve": ("resolve", "davinci"),
    "nautilus": ("nautilus", "files"),
    "arquivos": ("nautilus", "files"),
}


def _match_browser_name(word: str) -> str | None:
    """Phonetic + fuzzy browser name resolver (matches helium/helion/healyon/healem automatically!)."""
    w = fold(word).lower().strip()
    if not w or len(w) < 3:
        return None
    if w in CANONICAL_BROWSERS:
        return "chrome" if w == "chrome" else w
    pw = phonetic_word(w)
    for b in CANONICAL_BROWSERS:
        if pw == phonetic_word(b) or similarity(w, b) >= 0.72 or similarity(pw, phonetic_word(b)) >= 0.78:
            return b
    return None


def _extract_browser_clause(text: str) -> tuple[str | None, str]:
    """Return (explicit_browser_or_None, text_without_browser_clause)."""
    # Pattern: "on my <Word> browser" / "no meu navegador <Word>" / "in <Word> browser" / "on <Word>"
    m = re.search(
        r"\b(?:no|na|in|on)\s+(?:(?:o|a|meu|minha|the|my)\s+)*(?:(?:browser|navegador)\s+)?([a-z0-9]+)(?:\s+(?:browser|navegador))?\b",
        text,
    )
    if m:
        word = m.group(1)
        if word in ("browser", "navegador"):
            rest = (text[: m.start()] + " " + text[m.end() :]).strip()
            return "helium", re.sub(r"\s+", " ", rest)
        matched = _match_browser_name(word)
        if matched:
            rest = (text[: m.start()] + " " + text[m.end() :]).strip()
            return matched, re.sub(r"\s+", " ", rest)
    # Pattern: "on my browser" / "no meu navegador"
    m = re.search(
        r"\b(?:no|na|in|on)\s+(?:(?:o|a|meu|minha|the|my)\s+)*(?:browser|navegador)\b",
        text,
    )
    if m:
        rest = (text[: m.start()] + " " + text[m.end() :]).strip()
        return "helium", re.sub(r"\s+", " ", rest)
    return None, text


@dataclass(frozen=True)
class ReflexContext:
    waiting_confirmation: bool = False
    waiting_clarify: bool = False
    addressed: bool = False
    recent_cmd_age_s: float = 999.0
    active_is_browser: bool = False


INTERRUPT_PHRASES = frozenset(
    {
        "para",
        "parar",
        "pare",
        "stop",
        "cancela",
        "cancelar",
        "cancel",
        "abort",
        "aborta",
        "chega",
        "hold on",
        "never mind",
        "esquece",
        "deixa pra la",
    }
)
TRAILING_INTERRUPT_RE = re.compile(
    r"(?:,|\s)(?:cancel(?:a|ar)?(?:\s*,?\s*stop)?|stop|para\s+tudo|esquece|never\s*mind|deixa\s+pra\s+la)$"
)
CONFIRM_EXPLICIT = frozenset(
    {"confirma", "confirmar", "sim confirma", "confirm", "yes confirm", "allow action", "pode confirmar"}
)
CONFIRM_ADDRESSED = frozenset({"sim", "yes", "allow", "pode ir"})
DENY_WORDS = frozenset({"nao", "nega", "negar", "no", "deny", "cancela", "cancel"})
CLARIFY_PICK_MAP = {
    "1": 1,
    "um": 1,
    "uma": 1,
    "one": 1,
    "primeiro": 1,
    "primeira": 1,
    "first": 1,
    "opcao 1": 1,
    "numero 1": 1,
    "2": 2,
    "dois": 2,
    "duas": 2,
    "two": 2,
    "segundo": 2,
    "segunda": 2,
    "second": 2,
    "opcao 2": 2,
    "numero 2": 2,
    "3": 3,
    "tres": 3,
    "three": 3,
    "terceiro": 3,
    "terceira": 3,
    "third": 3,
    "opcao 3": 3,
    "numero 3": 3,
}
SLEEP_PHRASES = frozenset({"dorme", "dormir", "vai dormir", "go to sleep"})
UNDO_PHRASES = frozenset({"desfaz isso", "desfaz a ultima acao", "undo that", "undo last action"})
RETRY_PHRASES = frozenset(
    {"tenta de novo", "tente de novo", "tente novamente", "faz de novo", "try again", "retry", "de novo"}
)
PREV_WINDOW_PHRASES = frozenset(
    {"volta la", "voltar la", "volta pro anterior", "volta pra anterior", "volta pra janela anterior", "go back there"}
)
EXPLICIT_KEYS: dict[str, tuple[str, dict]] = {
    "go back": ("nav_back", {"combo": "alt+Left"}),
    "volta pagina": ("nav_back", {"combo": "alt+Left"}),
    "voltar pagina": ("nav_back", {"combo": "alt+Left"}),
    "go forward": ("nav_forward", {"combo": "alt+Right"}),
    "recarrega a pagina": ("reload", {"combo": "ctrl+r"}),
    "reload page": ("reload", {"combo": "ctrl+r"}),
    "refresh page": ("reload", {"combo": "ctrl+r"}),
    "nova aba": ("new_tab", {"combo": "ctrl+t"}),
    "new tab": ("new_tab", {"combo": "ctrl+t"}),
    "reabre aba": ("reopen_tab", {"combo": "ctrl+shift+t"}),
    "reabrir aba": ("reopen_tab", {"combo": "ctrl+shift+t"}),
    "reopen tab": ("reopen_tab", {"combo": "ctrl+shift+t"}),
    "barra de endereco": ("address_bar", {"combo": "ctrl+l"}),
    "address bar": ("address_bar", {"combo": "ctrl+l"}),
    "fecha aba": ("close_tab", {"combo": "ctrl+w"}),
    "fecha a aba": ("close_tab", {"combo": "ctrl+w"}),
    "fecha essa aba": ("close_tab", {"combo": "ctrl+w"}),
    "fechar aba": ("close_tab", {"combo": "ctrl+w"}),
    "fechar a aba": ("close_tab", {"combo": "ctrl+w"}),
    "fechar essa aba": ("close_tab", {"combo": "ctrl+w"}),
    "close tab": ("close_tab", {"combo": "ctrl+w"}),
    "close this tab": ("close_tab", {"combo": "ctrl+w"}),
    "proxima aba": ("next_tab", {"combo": "ctrl+Tab"}),
    "next tab": ("next_tab", {"combo": "ctrl+Tab"}),
    "aba anterior": ("prev_tab", {"combo": "ctrl+shift+Tab"}),
    "previous tab": ("prev_tab", {"combo": "ctrl+shift+Tab"}),
    "zoom mais": ("zoom", {"combo": "ctrl+equal"}),
    "aumenta o zoom": ("zoom", {"combo": "ctrl+equal"}),
    "zoom in": ("zoom", {"combo": "ctrl+equal"}),
    "zoom menos": ("zoom", {"combo": "ctrl+minus"}),
    "diminui o zoom": ("zoom", {"combo": "ctrl+minus"}),
    "zoom out": ("zoom", {"combo": "ctrl+minus"}),
    "zoom normal": ("zoom", {"combo": "ctrl+0"}),
    "reset zoom": ("zoom", {"combo": "ctrl+0"}),
    "tela cheia": ("fullscreen", {"combo": "F11"}),
    "fullscreen": ("fullscreen", {"combo": "F11"}),
    "aperta enter": ("key", {"combo": "Return"}),
    "press enter": ("key", {"combo": "Return"}),
    "aperta esc": ("key", {"combo": "Escape"}),
    "press escape": ("key", {"combo": "Escape"}),
    "seleciona tudo": ("key", {"combo": "ctrl+a"}),
    "select all": ("key", {"combo": "ctrl+a"}),
    "apaga a ultima palavra": ("key", {"combo": "ctrl+BackSpace"}),
    "tira print": ("screenshot", {}),
    "print da tela": ("screenshot", {}),
    "take screenshot": ("screenshot", {}),
    "duplo clique": ("click", {"here": True, "clicks": 2}),
    "double click": ("click", {"here": True, "clicks": 2}),
    "botao direito": ("click", {"here": True, "button": 3}),
    "right click": ("click", {"here": True, "button": 3}),
}
BARE_KEYS: dict[str, tuple[str, dict]] = {
    "volta": ("nav_back", {"combo": "alt+Left"}),
    "voltar": ("nav_back", {"combo": "alt+Left"}),
    "avanca": ("nav_forward", {"combo": "alt+Right"}),
    "recarrega": ("reload", {"combo": "ctrl+r"}),
    "reload": ("reload", {"combo": "ctrl+r"}),
    "refresh": ("reload", {"combo": "ctrl+r"}),
    "enter": ("key", {"combo": "Return"}),
    "esc": ("key", {"combo": "Escape"}),
    "escape": ("key", {"combo": "Escape"}),
    "tab": ("key", {"combo": "Tab"}),
    "copia": ("key", {"combo": "ctrl+c"}),
    "copy": ("key", {"combo": "ctrl+c"}),
    "cola": ("key", {"combo": "ctrl+v"}),
    "paste": ("key", {"combo": "ctrl+v"}),
    "desfaz": ("key", {"combo": "ctrl+z"}),
    "undo": ("key", {"combo": "ctrl+z"}),
    "salva": ("key", {"combo": "ctrl+s"}),
    "save": ("key", {"combo": "ctrl+s"}),
    "clica": ("click", {"here": True}),
    "click": ("click", {"here": True}),
}
SCROLL_RULES: tuple[tuple[str, str, dict, str], ...] = (
    (r"(?:desce|descer|rola(?:\s+pra)?\s+baixo|scroll\s+down|mais\s+pra\s+baixo)", "scroll", {"delta_y": 6}, "scroll down"),
    (r"(?:desce\s+(?:muito|bastante|tudo)|scroll\s+way\s+down|pagina\s+(?:pra\s+)?baixo|page\s+down)", "scroll", {"delta_y": 14}, "page down"),
    (r"(?:sobe|subir|rola(?:\s+pra)?\s+cima|scroll\s+up|mais\s+pra\s+cima)", "scroll", {"delta_y": -6}, "scroll up"),
    (r"(?:sobe\s+(?:muito|bastante)|scroll\s+way\s+up|pagina\s+(?:pra\s+)?cima|page\s+up)", "scroll", {"delta_y": -14}, "page up"),
)
DESKTOP_EXACT_RULES: tuple[tuple[str, str, dict, str], ...] = (
    (r"(?:proximo\s+workspace|proxima\s+area|next\s+workspace)", "workspace_step", {"target": "m+1"}, "next workspace"),
    (r"(?:workspace\s+anterior|area\s+anterior|previous\s+workspace)", "workspace_step", {"target": "m-1"}, "prev workspace"),
    (r"(?:aumenta|sobe|subir)\s+(?:o\s+)?volume|volume\s+(?:up|mais)", "volume", {"op": "up"}, "volume +"),
    (r"(?:diminui|abaixa|baixa|reduz)\s+(?:o\s+)?volume|volume\s+(?:down|menos)", "volume", {"op": "down"}, "volume -"),
    (r"(?:muta|mutar|silencia|silenciar|tira\s+o\s+som|mute\s+audio|unmute\s+audio)", "volume", {"op": "mute"}, "mute"),
    (r"(?:pausa\s+(?:a\s+)?musica|toca\s+(?:a\s+)?musica|play\s+pause|pause\s+music)", "media", {"op": "play-pause"}, "play/pause"),
    (r"(?:proxima\s+musica|pula\s+(?:a\s+)?musica|next\s+track|next\s+song)", "media", {"op": "next"}, "next track"),
    (r"(?:musica\s+anterior|volta\s+(?:a\s+)?musica|previous\s+track)", "media", {"op": "previous"}, "prev track"),
    (r"(?:troca\s+de\s+janela|proxima\s+janela|alt\s+tab|switch\s+window)", "key", {"combo": "alt+Tab"}, "switch window"),
    (r"(?:status\s+do\s+panteao|como\s+ta\s+o\s+panteao|panteao\s+status)", "panteao_status", {}, "panteao status"),
    (r"(?:abre\s+o\s+panteao|abrir\s+panteao|open\s+panteao|mostra\s+o\s+panteao)", "panteao_open", {}, "open panteao"),
    (r"(?:status\s+dos?\s+agentes?|agentes\s+ativos|list\s+agents|agents\s+status)", "agents_status", {}, "agents status"),
    (r"(?:lista\s+rotinas|quais\s+rotinas|list\s+routines)", "routines_list", {}, "list routines"),
)
EXPLICIT_CLICK_VERBS = frozenset(
    {
        "clica",
        "clique",
        "clicar",
        "click",
        "tap",
        "step on",
        "toca",
        "toque",
        "aperta",
        "aperte",
        "apertar",
        "press",
        "hit",
        "seleciona",
        "selecione",
        "select",
    }
)
BROWSER_ONLY_KEYS = frozenset({"helium", "navegador", "browser", "zen", "chrome", "chromium"})
SEARCH_ENGINE_URLS = {
    "youtube": "https://www.youtube.com/results?search_query={q}",
    "google": "https://www.google.com/search?q={q}",
    "github": "https://github.com/search?q={q}",
    "wikipedia": "https://pt.wikipedia.org/w/index.php?search={q}",
}


def _clean_dictation_payload(text: str) -> str:
    t = text.strip()
    # Whisper routinely appends a trailing "." to short numbers, IDs, and search terms ("1406." -> "1406").
    has_trailing_dot = t.endswith(".") and not t.endswith("...")
    is_short_single = len(t.split()) <= 4 and not re.search(r"[.!?]\s+\S", t)
    if has_trailing_dot and is_short_single:
        return t[:-1].strip()
    return t


def _split_enter(text: str) -> tuple[str, bool]:
    m_ent = re.search(r"\s+(?:e\s+(?:da|aperta)\s+enter|and\s+(?:press\s+)?enter)[.!?]*$", text, re.IGNORECASE)
    if m_ent:
        return text[: m_ent.start()].strip(), True
    return text.strip(), False


def _strip_app_tail(text: str) -> str:
    t = re.sub(
        r"(?:,\s*|\s+)(?:(?:he'?s|it'?s|she'?s|that'?s|hes|its|ele\s+ta|ela\s+ta|ta|fica)\s+)?(?:in|on|at|no|na)\s+(?:the\s+|o\s+|a\s+)?(?:(?:canto\s+)?(?:superior|inferior|top|bottom)\s+(?:esquerdo|direito|left|right)|(?:top|bottom|left|right|topo|esquerda|direita))\b.*$",
        "",
        text.strip(),
        flags=re.IGNORECASE,
    ).strip()
    t = re.sub(
        r"\s+(?:in|into|on|no|na)\s+(?:the\s+|my\s+)?(?:t\s*3\s*code|d\s*3\s*code|t3code|d3code|t3\s*pro|helium|browser|navegador)\b.*$",
        "",
        t,
        flags=re.IGNORECASE,
    ).strip()
    return t.rstrip(" ,;:")


def _normalize_field_name(field: str) -> str:
    f = _strip_app_tail(clean_query(field))
    f = re.sub(
        r"\b(?:in\s+the\s+|on\s+the\s+|at\s+the\s+)?(?:top\s+left|top\s+right|bottom\s+left|bottom\s+right|left|right|top|bottom)\b",
        "",
        f,
    ).strip()
    f = re.sub(r"^(?:field|box|input|bar|tab|campo|caixa|barra|aba)\s+", "", f).strip()
    f = re.sub(r"\s+(?:field|box|input|bar|tab|campo|caixa|barra|aba)$", "", f).strip()
    return "search" if f in {"pesquisa", "busca", "procura"} else f


def _match_control_gates(low: str, ctx: ReflexContext) -> ReflexAction | None:
    if low in INTERRUPT_PHRASES or TRAILING_INTERRUPT_RE.search(low):
        return ReflexAction("stop", {}, label="stop")
    if ctx.waiting_confirmation:
        if low in CONFIRM_EXPLICIT or (ctx.addressed and low in CONFIRM_ADDRESSED):
            return ReflexAction("confirm_yes", {}, label="confirm")
        if low in DENY_WORDS:
            return ReflexAction("confirm_no", {}, label="deny")
    if ctx.waiting_clarify and low in CLARIFY_PICK_MAP:
        idx = CLARIFY_PICK_MAP[low]
        return ReflexAction("clarify_pick", {"index": idx}, label=f"pick #{idx}")
    if low in SLEEP_PHRASES or (ctx.addressed and low in {"pausa", "pause"}):
        return ReflexAction("sleep", {}, label="sleep")
    if low in UNDO_PHRASES:
        return ReflexAction("undo", {}, label="undo")
    return None


def _match_followup_and_steer(raw: str, low: str, active_exchange: bool) -> ReflexAction | None:
    low_cmd = re.sub(r"^(?:agora|entao|ah|ei|olha|me|por\s+favor|please)\s+", "", low).strip()
    if re.fullmatch(
        r"(?:(?:abre|abra|abrir|open|clica\s+n[oa]|click)\s+)?(?:o\s+|a\s+|the\s+)?(?:outro|outra|other)(?:\s+(?:pr|link|um|uma|one))?(?:\s+(?:tambem|tb|too|also|no\s+\w+|in\s+\w+))?",
        low_cmd,
    ):
        b_other, _ = _extract_browser_clause(low_cmd)
        return ReflexAction("followup_other", {"browser": b_other or ""}, label="outro PR")
    if low_cmd in RETRY_PHRASES and (low_cmd != "de novo" or active_exchange):
        return ReflexAction("followup_retry", {}, label="retry")
    if low_cmd in PREV_WINDOW_PHRASES:
        return ReflexAction("followup_prev_window", {}, label="volta anterior")
    m_fb = re.fullmatch(
        r"(?:(?:abre|abra|open)\s+)?(?:no|na|in|on)\s+(?:o\s+|meu\s+|my\s+)?([a-z0-9]+)(?:\s+(?:browser|navegador))?(?:\s+(?:agora|now|tambem|too))?",
        low_cmd,
    )
    if m_fb:
        bm = _match_browser_name(m_fb.group(1))
        if bm:
            return ReflexAction("followup_browser", {"browser": bm}, label=f"→ {bm}")
    steer = parse_steering_cue(raw)
    if steer is None:
        return None
    if steer["kind"] == "workspace":
        return ReflexAction("workspace", {"id": int(steer["id"]), "steering": True}, label=f"workspace {steer['id']}")
    if steer["kind"] == "focus_app":
        app_q = str(steer["app"])
        return ReflexAction("focus", {"query": app_q, "steering": True}, label=f"→ {app_q}")
    return None


def _strip_soft_prefix(raw: str, low: str) -> tuple[str, str]:
    if re.match(
        r"^(?:me|agora|por\s+favor|please)\s+(?:abre|abra|abrir|open|clica|clique|click|vai|va|go|search|busca|pesquisa|procura)\b",
        low,
    ):
        raw = re.sub(r"^(?:me|agora|por\s+favor|please)\s+", "", raw, flags=re.IGNORECASE).strip()
        low = fold(raw).lower().strip(" .,!?;:")
    return raw, low


def _match_scroll_and_keys(low: str, active_exchange: bool) -> ReflexAction | None:
    for pattern, act, args, label in SCROLL_RULES:
        if re.fullmatch(pattern, low):
            return ReflexAction(act, dict(args), label=label)
    if low in {"vai pro topo", "inicio da pagina", "go to top", "scroll to top"}:
        return ReflexAction("key", {"combo": "Home"}, label="top")
    if low in {"fim da pagina", "final da pagina", "scroll to bottom"}:
        return ReflexAction("key", {"combo": "End"}, label="bottom")
    if low in EXPLICIT_KEYS:
        act, args = EXPLICIT_KEYS[low]
        return ReflexAction(act, dict(args), label=low)
    if active_exchange and low in BARE_KEYS:
        act, args = BARE_KEYS[low]
        return ReflexAction(act, dict(args), label=low)
    m = re.fullmatch(r"(?:vai\s+p(?:a?ra|ro)\s+)?(?:aba|tab)\s+([1-9])", low)
    if m:
        return ReflexAction("tab_index", {"combo": f"alt+{m.group(1)}"}, label=f"tab {m.group(1)}")
    m = re.match(r"^(?:busca|procura|find)\s+(?:na\s+pagina|in\s+page)\s+(.+)$", low)
    if m:
        return ReflexAction("find_in_page", {"text": m.group(1).strip()}, label=f"find {m.group(1).strip()[:18]}")
    return None


def _match_desktop_and_services(low: str) -> ReflexAction | None:
    m = re.fullmatch(
        r"(?:workspace|area|espaco|vai\s+pro?\s+(?:workspace|espaco)|switch\s+to\s+workspace)\s+(\d{1,2})", low
    )
    if m:
        return ReflexAction("workspace", {"id": int(m.group(1))}, label=f"workspace {m.group(1)}")
    m = re.fullmatch(
        r"(?:joga|move|leva|manda)\s+(?:essa\s+janela\s+|a\s+janela\s+)?(?:pro?\s+)?(?:workspace|area|espaco)\s+(\d{1,2})",
        low,
    )
    if m:
        return ReflexAction("move_window_workspace", {"id": int(m.group(1))}, label=f"move -> ws {m.group(1)}")
    for pattern, act, args, label in DESKTOP_EXACT_RULES:
        if re.fullmatch(pattern, low):
            return ReflexAction(act, dict(args), label=label)
    m = re.match(r"^(?:roda|executa|run)\s+(?:a\s+)?(?:rotina|script)\s+(.+)$", low)
    if m:
        return ReflexAction("routine_run", {"name": m.group(1).strip()}, label=f"routine {m.group(1).strip()}")
    return None


def _match_open_site(low: str, active_is_browser: bool) -> ReflexAction | None:
    m = re.match(
        r"^(?:abre|abra|abrir|open|vai\s+p(?:a?ra|ro)|va\s+p(?:a?ra|ro)|ir\s+para|go\s+to|acessa|acesse|acessar)\s+(.+)$",
        low,
    )
    if not m:
        return None
    explicit_browser, without_browser = _extract_browser_clause(m.group(1).strip())
    mentions_tab = bool(re.match(r"^(?:o\s+|a\s+|the\s+)?(?:tab|aba|guia)\s+", without_browser))
    site_clean = clean_query(without_browser)
    browser = explicit_browser or "helium"
    if re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?", site_clean):
        return ReflexAction("open_url", {"url": "https://" + site_clean, "browser": browser, "site": site_clean}, label=f"{site_clean} ({browser})")
    allow_site = explicit_browser is not None or (not mentions_tab and not active_is_browser)
    if site_clean in SITE_URLS and allow_site:
        return ReflexAction("open_url", {"url": SITE_URLS[site_clean], "browser": browser, "site": site_clean}, label=f"{site_clean} ({browser})")
    return None


def _match_web_and_search(raw: str, low: str, active_is_browser: bool) -> ReflexAction | None:
    if re.search(r"https?://\S+", raw):
        return ReflexAction("web_browse", {"prompt": raw}, label="brontes-web")
    m = re.match(
        r"^(?:pesquisa|pesquisar|busca|buscar|procura|procurar|search)\s+(?:por\s+|for\s+)?(.+?)\s+(?:no|na|on|in)\s+(?:o\s+|a\s+|the\s+)?(youtube|google|github|wikipedia)\b(.*)$",
        low,
    )
    if m and m.group(1).strip():
        query_str = m.group(1).strip()
        engine = m.group(2)
        browser, _ = _extract_browser_clause(m.group(3))
        url = SEARCH_ENGINE_URLS[engine].format(q=quote_plus(query_str))
        return ReflexAction(
            "open_url",
            {"url": url, "browser": browser or "helium", "site": engine},
            label=f"{engine}: {query_str[:22]}",
        )
    m = re.match(
        r"^(?:search\s+for|search|pesquisa(?:\s+por)?|pesquisar(?:\s+por)?|busca(?:\s+por)?|buscar(?:\s+por)?)\s+(.+)$",
        raw,
        re.IGNORECASE,
    )
    if m:
        q_raw = re.sub(
            r"(?:,\s*|\s+)(?:(?:he'?s|it'?s|she'?s|that'?s)\s+)?(?:in|on|at|no|na)\s+(?:the\s+|my\s+)?(?:t\s*3\s*code|d\s*3\s*code|t3code|top\s+left|left).*$",
            "",
            m.group(1).strip(),
            flags=re.IGNORECASE,
        ).strip(" .,;:")
        if q_raw and len(q_raw.split()) <= 5 and not re.search(r"\b(?:youtube|google|github|wikipedia)\b", fold(q_raw).lower()):
            return ReflexAction("click_and_type", {"target": "search", "text": q_raw, "enter": False}, label=f"→ search: {q_raw[:18]}", admitted_command=True)
    return _match_open_site(low, active_is_browser)


def _match_compound_click_and_type(raw: str) -> ReflexAction | None:
    m = re.match(
        r"^(?:abre|abra|abrir|open|clica|clique|clicar|click|tap|step\s+on|toca|toque|vai\s+(?:l[aá]\s+)?p(?:a?ra|ro)|vai\s+l[aá]\s+(?:em|no|na)|va\s+(?:l[aá]\s+)?p(?:a?ra|ro)|go\s+to|focus|foca)\s+"
        r"(?:(?:em|no|na|on|at|to|into|in)\s+)?(?P<field>.+?)\s+"
        r"(?:and|e)\s+(?:type|write|enter|search\s+for|search|digita|digitar|escreve|escrever|busca(?:\s+por)?|pesquisa(?:\s+por)?|procura(?:\s+por)?)"
        r"(?:\s+(?:in|for|em|por))?(?:\s+(?P<payload>.+))?$",
        raw,
        re.IGNORECASE,
    )
    if not m:
        return None
    raw_field = _normalize_field_name(m.group("field"))
    if not raw_field:
        return None
    payload_raw = _strip_app_tail((m.group("payload") or "").strip())
    if payload_raw:
        payload_clean, enter_after = _split_enter(payload_raw)
        payload_clean = _clean_dictation_payload(payload_clean)
        if payload_clean:
            return ReflexAction("click_and_type", {"target": raw_field, "text": payload_clean, "enter": enter_after}, label=f"→ {raw_field}: {payload_clean[:18]}", admitted_command=True)
    return ReflexAction("activate_control", {"target": raw_field, "surface": "page", "allow_window_fallback": False}, label=f"→ {raw_field}", admitted_command=True)


def _match_type_into_field(raw: str) -> ReflexAction | None:
    m = re.match(
        r"^(?:type|write|digita|digitar|escreve|escrever)\s+"
        r"(?:into|in|no|na|em)\s+(?:(?:the|o|a)\s+)?(?:(?:field|box|input|bar|tab|campo|caixa|barra)\s+)?"
        r"(?P<field>search|busca|pesquisa|filter|filtro|chat|message|mensagem|prompt|url|address|email|name|nome|title|titulo|query|comment|comentario|input)"
        r"(?:\s+(?:(?:in|on|at|no|na)\s+)?(?:(?:the|o|a)\s+)?(?:(?:canto\s+)?(?:superior|inferior|top|bottom)\s+(?:esquerdo|direito|left|right)|(?:top|bottom|left|right|topo|esquerda|direita)))?"
        r"\s+(?P<payload>.+)$",
        raw,
        re.IGNORECASE,
    )
    if not m:
        return None
    field_name = _normalize_field_name(m.group("field"))
    payload_clean, enter_after = _split_enter(_strip_app_tail(m.group("payload")))
    payload_clean = _clean_dictation_payload(payload_clean)
    if not field_name or not payload_clean:
        return None
    return ReflexAction("click_and_type", {"target": field_name, "text": payload_clean, "enter": enter_after}, label=f"→ {field_name}: {payload_clean[:18]}", admitted_command=True)


def _match_click_and_type(raw: str) -> ReflexAction | None:
    return _match_compound_click_and_type(raw) or _match_type_into_field(raw)


def _match_short_browser_words(words: list[str]) -> str | None:
    if len(words) > 2:
        return None
    b_match = next((_match_browser_name(w) for w in words if w not in ("browser", "navegador") and _match_browser_name(w)), None)
    if not b_match:
        return None
    if all((w in ("browser", "navegador")) or (_match_browser_name(w) == b_match) for w in words):
        return b_match
    return None


def _resolve_desktop_app_open(target: str, active_is_browser: bool) -> tuple[ReflexAction | None, dict | None]:
    if target in DESKTOP_APPS:
        cmd, match_key = DESKTOP_APPS[target]
        if (not active_is_browser) or (target in BROWSER_ONLY_KEYS):
            return ReflexAction("open_app", {"app": cmd, "match": match_key, "name": target}, label=f"open {target}"), None
        return None, {"app": cmd, "match": match_key, "name": target}
    b_match = _match_short_browser_words(target.split())
    if b_match:
        cmd, match_key = DESKTOP_APPS.get(b_match, ("helium.desktop", "helium"))
        return ReflexAction("open_app", {"app": cmd, "match": match_key, "name": b_match}, label=f"open {b_match}"), None
    return None, None


def _match_screen_intent(low: str, active_is_browser: bool) -> ReflexAction | None:
    m = re.match(
        r"^(?P<verb>clica|clique|clicar|click|tap|step\s+on|toca|toque|aperta|aperte|apertar|press|hit|seleciona|selecione|select|"
        r"abre|abra|abrir|open|foca|foque|focar|focus|vai\s+p(?:a?ra|ro)|va\s+p(?:a?ra|ro)|ir\s+para|go\s+to|switch\s+to|"
        r"muda\s+p(?:a?ra|ro)|mude\s+p(?:a?ra|ro)|entra\s+(?:em|no|na)|entre\s+(?:em|no|na)|mostra|mostre|show)\s+"
        r"(?:(?:em|no|na|on|at|to|into)\s+)?(?P<body>.+)$",
        low,
    )
    if not m:
        return None
    body = m.group("body").strip()
    is_explicit_click = m.group("verb") in EXPLICIT_CLICK_VERBS
    mentions_tab = bool(re.match(r"^(?:(?:o|a|the|my|meu|minha)\s+)*(?:tab|aba|guia)\b", body))
    target = clean_query(body)

    fallback_app = None
    if not is_explicit_click and not mentions_tab:
        direct, fallback_app = _resolve_desktop_app_open(target, active_is_browser)
        if direct is not None:
            return direct

    if not target or len(target.split()) > 6:
        return None
    surface_hint = "browser_tabs" if mentions_tab else ("page" if is_explicit_click else "any")
    fallback_site = SITE_URLS.get(target) if (not is_explicit_click and target in SITE_URLS) else None
    return ReflexAction(
        "activate_control",
        {
            "target": target,
            "surface": surface_hint,
            "allow_window_fallback": not is_explicit_click and not mentions_tab,
            "fallback_url": fallback_site,
            "fallback_app": fallback_app,
        },
        label=f"→ {target}",
        admitted_command=True,
    )


def _match_dictation_and_read(raw: str, low: str, addressed: bool) -> ReflexAction | None:
    m = re.match(r"^(?:digita|digitar|escreve|escrever|type|dictate)\s+(.+)$", raw, re.IGNORECASE)
    if m and (addressed or re.match(r"^(?:digita|type|dictate)\b", low)):
        payload, enter_after = _split_enter(m.group(1).strip())
        payload = _clean_dictation_payload(payload)
        low_payload = fold(payload).lower()
        is_target_phrase = bool(re.match(r"^(?:into|in\s+the|no\s+campo|na\s+caixa|em\s+campo)\b", low_payload))
        is_creative_prompt = bool(re.match(r"^(?:um|uma|me|a|an)\s+(?:poema|haiku|email|mensagem|texto|resumo|codigo|script)\b", low_payload))
        if payload and not is_target_phrase and not is_creative_prompt:
            return ReflexAction("type_text", {"text": payload, "enter": enter_after}, label="dictate")
    if low in {"o que tem na tela", "le a tela", "what is on my screen", "read screen"}:
        return ReflexAction("read_screen", {}, label="read screen")
    return None


def match_reflex(
    utterance: str,
    *,
    ctx: ReflexContext | None = None,
    addressed: bool = False,
    active_is_browser: bool = False,
) -> ReflexAction | None:
    """Match unambiguous hard reflexes & typed command intents in <1 ms."""
    raw = utterance.strip()
    if not raw:
        return None
    context = ctx if ctx is not None else ReflexContext(addressed=addressed, active_is_browser=active_is_browser)
    low = fold(raw).lower().strip(" .,!?;:")
    active_exchange = context.addressed or (context.recent_cmd_age_s <= 8.0)

    gate = _match_control_gates(low, context) or _match_followup_and_steer(raw, low, active_exchange)
    if gate is not None:
        return gate

    raw, low = _strip_soft_prefix(raw, low)
    matchers = (
        lambda: _match_scroll_and_keys(low, active_exchange),
        lambda: _match_desktop_and_services(low),
        lambda: _match_web_and_search(raw, low, context.active_is_browser),
        lambda: _match_click_and_type(raw),
        lambda: _match_screen_intent(low, context.active_is_browser),
        lambda: _match_dictation_and_read(raw, low, context.addressed),
    )
    for fn in matchers:
        hit = fn()
        if hit is not None:
            return hit
    return None
