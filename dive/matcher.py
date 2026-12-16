"""Closed-world bilingual (PT-BR + EN) fuzzy + phonetic UI target matcher.

Replaces brittle exact-string and hand-maintained typo alias lists with:
- Accent/article/UI-noun normalization
- Dual EN/PT phonetic key (collapses final stop confusions like feed/feet,
  vowel/nasal drift like helium/helion/healyon/healem, ph/f, lh/li, ch/sh)
- Damerau-Levenshtein similarity + no-space match ("Gotit" <-> "Got it")
- Bilingual UI synonym groups (PT <-> EN)
- Actionable-role & surface priority + confidence bands & runner-up margin
- Optional personal alias memory learned from user corrections
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Protocol

STATE_DIR = Path(
    os.environ.get("BRONTES_DIVE_STATE", Path.home() / ".local" / "state" / "brontes-dive")
)
ALIAS_FILE = STATE_DIR / "aliases.json"

LEADING_ARTICLES = {
    "o",
    "a",
    "os",
    "as",
    "um",
    "uma",
    "the",
    "an",
    "my",
    "meu",
    "minha",
    "this",
    "that",
    "esse",
    "essa",
    "aquele",
    "aquela",
}

UI_PREFIX_RE = re.compile(
    r"^(?:(?:o|a|os|as|um|uma|the|this|that|my|meu|minha|esse|essa|aquele|aquela)\s+)*"
    r"(?:botao|button|link|aba|tab|guia|item|icone|icon|opcao|menu|secao|section|pagina|page)\s+"
    r"(?:(?:de|do|da|dos|das|of|to|on|in)\s+)*"
)

ACTIONABLE_ROLES = {
    "link",
    "button",
    "push button",
    "toggle button",
    "tab",
    "page tab",
    "browser-tab",
    "menu item",
    "menuitem",
    "check box",
    "checkbox",
    "radio button",
    "combo box",
    "input",
    "text",
    "entry",
    "search",
    "searchbox",
    "summary",
    "list item",
    "tree item",
    "dom",
}

# Bilingual UI concept clusters so PT commands match EN UI labels and vice versa.
SYNONYM_GROUPS: tuple[frozenset[str], ...] = (
    frozenset({"home", "inicio", "pagina inicial", "start"}),
    frozenset({"dashboard", "painel"}),
    frozenset({"feed", "mural", "timeline", "novidades"}),
    frozenset({"settings", "configuracoes", "config", "ajustes", "preferencias", "preferences"}),
    frozenset({"search", "busca", "buscar", "pesquisa", "pesquisar", "procurar", "find"}),
    frozenset({"new tab", "nova aba", "nova guia"}),
    frozenset({"close", "fechar", "dismiss", "dispensar"}),
    frozenset({"sign in", "login", "log in", "entrar"}),
    frozenset({"sign out", "logout", "log out", "sair"}),
    frozenset({"notifications", "notificacoes", "alertas"}),
    frozenset({"profile", "perfil", "account", "conta"}),
    frozenset({"pull requests", "prs", "pull request"}),
    frozenset({"issues", "chamados", "problemas"}),
    frozenset({"repositories", "repositorios", "repos"}),
    frozenset({"inbox", "caixa de entrada", "email", "emails", "gmail"}),
    frozenset({"view all", "ver tudo", "ver todos", "show more", "mostrar mais"}),
    frozenset({"got it", "entendi", "ok"}),
    frozenset({"helium", "browser", "navegador"}),
)

_SYNONYM_MAP: dict[str, frozenset[str]] = {}
for _grp in SYNONYM_GROUPS:
    for _term in _grp:
        _SYNONYM_MAP[_term] = _grp


class MatchableControl(Protocol):
    label: str
    role: str
    width: int
    height: int


def norm(text: str) -> str:
    clean = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", clean.casefold())).strip()


def clean_query(text: str) -> str:
    """Normalize a spoken target by stripping leading articles and UI nouns ('the feed' -> 'feed')."""
    n = norm(text)
    if not n:
        return ""
    stripped = UI_PREFIX_RE.sub("", n).strip()
    words = stripped.split()
    while len(words) > 1 and words[0] in LEADING_ARTICLES:
        words.pop(0)
    return " ".join(words) or n


def phonetic_word(word: str) -> str:
    """Lightweight bilingual EN+PT phonetic key for spoken STT error recovery."""
    w = norm(word).replace(" ", "")
    if not w:
        return ""
    # Common PT/EN digraphs and phonetic equivalences.
    subs = (
        ("ph", "f"),
        ("ck", "k"),
        ("qu", "k"),
        ("ch", "x"),
        ("sh", "x"),
        ("th", "t"),
        ("lh", "l"),
        ("nh", "n"),
        ("ee", "i"),
        ("ea", "i"),
        ("ie", "i"),
        ("ei", "i"),
        ("oo", "u"),
        ("ou", "u"),
        ("ao", "an"),
        ("am", "an"),
        ("um", "on"),
        ("em", "en"),
        ("ion", "on"),
        ("yon", "on"),
        ("ium", "on"),
    )
    for src, dst in subs:
        w = w.replace(src, dst)
    # Strip silent leading h.
    if w.startswith("h") and len(w) > 1:
        w = w[1:]
    # Soft c/g and voiced/unvoiced consonant folding (d/t, b/p, v/f, z/s, c/k).
    w = re.sub(r"c(?=[ei])", "s", w)
    trans = str.maketrans(
        {
            "y": "i",
            "w": "v",
            "c": "k",
            "q": "k",
            "z": "s",
            "j": "g",
            "d": "t",
            "b": "p",
        }
    )
    w = w.translate(trans)
    # Collapse consecutive duplicate letters.
    w = re.sub(r"(.)\1+", r"\1", w)
    # Drop silent trailing e on longer words ("code" -> "kot", "home" -> "om").
    if len(w) > 3 and w.endswith("e"):
        w = w[:-1]
    return w


def phonetic_key(text: str) -> str:
    words = norm(text).split()
    return " ".join(phonetic_word(w) for w in words if w)


def _dl_fill_row(d: list[list[int]], a: str, b: str, i: int) -> None:
    ai = a[i - 1]
    prev_row = d[i - 1]
    cur_row = d[i]
    for j in range(1, len(b) + 1):
        bj = b[j - 1]
        cost = 0 if ai == bj else 1
        best = min(prev_row[j] + 1, cur_row[j - 1] + 1, prev_row[j - 1] + cost)
        if i > 1 and j > 1 and ai == b[j - 2] and a[i - 2] == bj:
            best = min(best, d[i - 2][j - 2] + 1)
        cur_row[j] = best


def damerau_levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    la, lb = len(a), len(b)
    if la == 0:
        return lb
    if lb == 0:
        return la
    if abs(la - lb) > 6 and min(la, lb) <= 6:
        return abs(la - lb) + 4
    d = [[0] * (lb + 1) for _ in range(la + 1)]
    for i in range(la + 1):
        d[i][0] = i
    for j in range(lb + 1):
        d[0][j] = j
    for i in range(1, la + 1):
        _dl_fill_row(d, a, b, i)
    return d[la][lb]


def similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    m = max(len(a), len(b))
    return max(0.0, 1.0 - (damerau_levenshtein(a, b) / float(m)))


def _score_word_pair(q_word: str, q_phon: str, lw: str, lp: str) -> tuple[float, str]:
    if q_word == lw:
        return 1.0, "exact_word"
    best_s = 0.0
    reason = "none"
    # Phonetic match on single words ("feet" <-> "feed", "helion" <-> "helium").
    if q_phon and lp and q_phon == lp and abs(len(q_word) - len(lw)) <= 2:
        dist = damerau_levenshtein(q_word, lw)
        if dist <= 2:
            best_s, reason = 0.94 - 0.02 * dist, "phonetic"
    if len(q_word) >= 3 and len(lw) >= 3:
        cs = similarity(q_word, lw)
        ps = similarity(q_phon, lp) if (q_phon and lp) else 0.0
        # Never let a short prefix like "feed" silently match a much longer different word like "feedback" at high score!
        len_ratio = min(len(q_word), len(lw)) / float(max(len(q_word), len(lw)))
        combined = max(cs, ps * 0.96) * (0.72 + 0.28 * len_ratio)
        if combined > best_s:
            best_s = combined
            reason = "fuzzy_phonetic" if ps > cs else "fuzzy_edit"
    return best_s, reason


def _word_best_score(q_word: str, q_phon: str, lbl_words: list[str], lbl_phons: list[str]) -> tuple[float, str]:
    best_s = 0.0
    reason = "none"
    for lw, lp in zip(lbl_words, lbl_phons):
        s, r = _score_word_pair(q_word, q_phon, lw, lp)
        if s >= 1.0:
            return s, r
        if s > best_s:
            best_s, reason = s, r
    return best_s, reason


def _score_exact_or_phonetic(q: str, lbl: str, q_ns: str, lbl_ns: str) -> tuple[float, str] | None:
    if lbl == q:
        return 1.0, "exact"
    if len(q_ns) >= 4 and lbl_ns == q_ns:
        return 0.98, "exact_nospace"
    if q in _SYNONYM_MAP and lbl in _SYNONYM_MAP[q]:
        return 0.94, "synonym"
    q_phon = phonetic_key(q)
    lbl_phon = phonetic_key(lbl)
    if not q_phon or q_phon != lbl_phon:
        return None
    if abs(len(q_ns) - len(lbl_ns)) > 3:
        return None
    dist = damerau_levenshtein(q_ns, lbl_ns)
    return max(0.86, 0.95 - 0.025 * dist), "phonetic_exact"


def _synonym_word_score(qw: str, lbl: str, lbl_words: list[str]) -> float:
    syns = _SYNONYM_MAP.get(qw)
    if not syns:
        return 0.0
    best = 0.0
    for syn in syns:
        if syn in lbl_words or syn == lbl:
            extra = max(0, len(lbl_words) - len(syn.split()))
            syn_score = 0.92 - min(0.22, extra * 0.06)
            best = max(best, syn_score)
    return best


def _score_single_word(qw: str, lbl: str, lbl_words: list[str]) -> tuple[float, str]:
    qp = phonetic_word(qw)
    lbl_phons = [phonetic_word(w) for w in lbl_words]
    ws, wr = _word_best_score(qw, qp, lbl_words, lbl_phons)
    score, reason = 0.0, "none"
    if ws >= 0.65:
        # Strongly prefer short standalone UI labels ("Feed") over a 10-word sentence containing "feed".
        extra_words = max(0, len(lbl_words) - 1)
        word_penalty = min(0.28, extra_words * 0.065)
        score = max(0.0, ws - word_penalty)
        reason = wr
    # Also allow synonym match on short labels ("painel" -> "Dashboard", "configuracoes" -> "Settings").
    syn_score = _synonym_word_score(qw, lbl, lbl_words)
    if syn_score > score:
        return syn_score, "synonym_word"
    return score, reason


def _is_head_label_match(
    q_words: list[str],
    lbl_words: list[str],
    per_word: list[float],
    role: str,
) -> bool:
    if len(q_words) != 2 or len(lbl_words) != 1:
        return False
    if len(lbl_words[0]) < 4 or per_word[0] < 0.92:
        return False
    role_low = (role or "").lower()
    return role_low in ACTIONABLE_ROLES or role_low == "ocr-label"


def _score_multi_word(
    q_words: list[str],
    q_ns: str,
    lbl_words: list[str],
    lbl_ns: str,
    role: str,
) -> tuple[float, str]:
    lbl_phons = [phonetic_word(w) for w in lbl_words]
    per_word = [_word_best_score(qw, phonetic_word(qw), lbl_words, lbl_phons)[0] for qw in q_words]
    min_w = min(per_word)
    avg_w = sum(per_word) / len(per_word)
    if min_w >= 0.62:
        extra_words = max(0, len(lbl_words) - len(q_words))
        return max(0.0, avg_w - min(0.22, extra_words * 0.04)), "multi_word"
    if len(q_ns) >= 5 and q_ns in lbl_ns and len(lbl_words) <= len(q_words) + 2:
        return 0.84 - min(0.18, (len(lbl_ns) - len(q_ns)) * 0.015), "nospace_sub"
    if len(q_words) >= 3:
        good = [s for s in per_word if s >= 0.72]
        if len(good) >= len(q_words) - 1 and (len(good) / len(q_words)) >= 0.7:
            return 0.68 + 0.14 * (sum(good) / len(q_words)), "multi_partial"
        return 0.0, "none"
    if _is_head_label_match(q_words, lbl_words, per_word, role):
        return 0.72, "head_label"
    return 0.0, "none"


def _apply_structural_tiebreakers(
    score: float,
    role: str,
    surface: str,
    in_overlay: bool,
    area: int,
) -> float:
    role_low = (role or "").lower()
    if role_low in ACTIONABLE_ROLES:
        score = min(1.0, score + 0.03)
    elif role_low == "ocr-label":
        score = min(1.0, score + 0.02)
    elif role_low == "ocr-body-word":
        score = max(0.0, score - 0.16)
    if surface in ("page", "browser_tabs"):
        score = min(1.0, score + 0.015)
    if in_overlay:
        # Open modal/dropdown/filter controls take clear precedence over background page elements!
        score = min(1.0, score + 0.06)
    if area > 180_000:
        score = max(0.0, score - 0.04)
    return round(score, 4)


def score_candidate(
    query: str,
    label: str,
    role: str = "",
    surface: str = "page",
    in_overlay: bool = False,
    area: int = 0,
) -> tuple[float, str]:
    """Score how well a spoken query matches a UI label in [0.0, 1.0]."""
    q = clean_query(query)
    lbl = norm(label)
    if not q or not lbl:
        return 0.0, "empty"

    q_ns = q.replace(" ", "")
    lbl_ns = lbl.replace(" ", "")
    fast = _score_exact_or_phonetic(q, lbl, q_ns, lbl_ns)
    if fast is not None:
        score, reason = fast
    else:
        q_words = q.split()
        lbl_words = lbl.split()
        if len(q_words) == 1:
            score, reason = _score_single_word(q_words[0], lbl, lbl_words)
        else:
            score, reason = _score_multi_word(q_words, q_ns, lbl_words, lbl_ns, role)

    if score <= 0.0:
        return 0.0, "none"
    return _apply_structural_tiebreakers(score, role, surface, in_overlay, area), reason


@dataclass(frozen=True)
class RankedMatch:
    control: object
    score: float
    margin: float
    reason: str
    band: str  # "high" | "medium" | "low"
    alternatives: tuple[tuple[object, float], ...] = ()


class PersonalAliasStore:
    """Tiny local alias memory for repeated user corrections (e.g. 'feet' -> 'Feed' on github.com)."""

    def __init__(self, path: Path = ALIAS_FILE) -> None:
        self.path = path
        self._data: dict[str, str] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._data = {str(k): str(v) for k, v in raw.items()}
        except Exception:
            self._data = {}

    def lookup(self, spoken: str, scope: str = "") -> str | None:
        k = clean_query(spoken)
        if not k:
            return None
        if scope and f"{scope}:{k}" in self._data:
            return self._data[f"{scope}:{k}"]
        return self._data.get(k)

    def record(self, spoken: str, resolved_label: str, scope: str = "") -> None:
        k = clean_query(spoken)
        v = resolved_label.strip()
        if not k or not v or norm(k) == norm(v):
            return
        key = f"{scope}:{k}" if scope else k
        self._data[key] = v
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            os.chmod(self.path.parent, 0o700)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self.path)
        except OSError:
            pass


def _same_region(a: object, b: object) -> bool:
    ax0, ay0 = int(getattr(a, "x", 0)), int(getattr(a, "y", 0))
    ax1, ay1 = ax0 + int(getattr(a, "width", 0)), ay0 + int(getattr(a, "height", 0))
    bx0, by0 = int(getattr(b, "x", 0)), int(getattr(b, "y", 0))
    bx1, by1 = bx0 + int(getattr(b, "width", 0)), by0 + int(getattr(b, "height", 0))
    # Overlap on both axes with small padding (e.g. a word inside its parent ocr-line).
    x_overlap = ax0 - 12 <= bx1 and bx0 - 12 <= ax1
    y_overlap = ay0 - 10 <= by1 and by0 - 10 <= ay1
    if x_overlap and y_overlap:
        return True
    cx, cy = a.center
    px, py = b.center
    return abs(cx - px) <= 64 and abs(cy - py) <= 24


def _labels_overlap(a_label: str, b_label: str) -> bool:
    na = norm(a_label)
    nb = norm(b_label)
    return na == nb or na in nb or nb in na


def _score_controls(
    queries: list[str],
    controls: Iterable[object],
    min_score: float,
) -> list[tuple[float, str, object]]:
    scored: list[tuple[float, str, object]] = []
    for ctrl in controls:
        lbl = getattr(ctrl, "label", "")
        role = getattr(ctrl, "role", "")
        surface = getattr(ctrl, "surface", "")
        in_overlay = bool(getattr(ctrl, "in_overlay", False))
        area = int(getattr(ctrl, "width", 0)) * int(getattr(ctrl, "height", 0))
        best_s, best_r = 0.0, "none"
        for cand_q in queries:
            s, r = score_candidate(cand_q, lbl, role=role, surface=surface, area=area, in_overlay=in_overlay)
            if s > best_s:
                best_s, best_r = s, r
        if best_s >= min_score:
            scored.append((best_s, best_r, ctrl))
    return scored


def _dedupe_scored(
    scored: list[tuple[float, str, object]],
    limit: int = 6,
) -> list[tuple[float, str, object]]:
    scored.sort(key=lambda item: item[0], reverse=True)
    deduped: list[tuple[float, str, object]] = []
    for s, r, ctrl in scored:
        is_dup = any(_same_region(ctrl, prev) and _labels_overlap(ctrl.label, prev.label) for _, _, prev in deduped)
        if not is_dup:
            deduped.append((s, r, ctrl))
        if len(deduped) >= limit:
            break
    return deduped


def _classify_band(top_s: float, margin: float, count: int) -> str:
    if top_s >= 0.88 and (margin >= 0.08 or count == 1):
        return "high"
    if top_s >= 0.72 and (margin >= 0.05 or count == 1):
        return "medium"
    return "low"


def rank_controls(
    query: str,
    controls: Iterable[object],
    *,
    scope: str = "",
    aliases: PersonalAliasStore | None = None,
    min_score: float = 0.58,
) -> RankedMatch | None:
    """Rank controls in a closed set and classify confidence band + runner-up margin."""
    q = clean_query(query)
    if not q:
        return None
    alias_hit = aliases.lookup(q, scope=scope) if aliases else None
    queries = [q]
    if alias_hit and clean_query(alias_hit) != q:
        queries.append(clean_query(alias_hit))

    scored = _score_controls(queries, controls, min_score)
    if not scored:
        return None

    deduped = _dedupe_scored(scored, limit=6)
    top_s, top_r, top_c = deduped[0]
    second_s = deduped[1][0] if len(deduped) > 1 else 0.0
    margin = round(top_s - second_s, 4)
    band = _classify_band(top_s, margin, len(deduped))
    alts = tuple((c, s) for s, _, c in deduped[1:4])
    return RankedMatch(
        control=top_c,
        score=top_s,
        margin=margin,
        reason=top_r,
        band=band,
        alternatives=alts,
    )
