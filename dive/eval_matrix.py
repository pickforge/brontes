#!/usr/bin/env python3
"""Isolated Xvfb Real-Use Traceability Matrix for Brontes Dive.

Launches an explicit free Xvfb display hosting a realistic interactive mock of
T3 Code (sidebar Search + results + thread with PR links #467 / #611, internal
'not found + Open on Bitbucket' pane on left-click, real dark right-click
context menu with 'Open in system browser' & 'Copy link' into X11 clipboard,
GitHub-style Filter popover with checkboxes, and destructive Delete button).

Injects 48 real-world bilingual (EN + PT-BR) checks directly into the live
HandsEngine pipeline and verifies real DOM state + latency for every case.
"""

from __future__ import annotations

import http.server
import json
import os
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import earcons
from hands_daemon import HandsEngine
from reflex import match_reflex
from session_memory import ActiveTask, SessionMemory
from ui_index import UISnapshot

HTML_APP = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>T3 Code Isolated Harness</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: "DejaVu Sans", sans-serif; }
  body { background: #19191b; color: #e5e5e7; width: 1920px; height: 1080px; overflow: hidden; display: flex; }
  #sidebar { width: 380px; height: 1080px; background: #141416; border-right: 1px solid #2b2b30; padding: 18px 14px; display: flex; flex-direction: column; gap: 14px; }
  .brand { font-size: 15px; font-weight: 600; color: #b4b4bc; padding: 4px 8px; }
  #search { width: 100%; background: #1f1f23; border: 1px solid #35353c; border-radius: 8px; color: #f4f4f6; padding: 11px 14px; font-size: 16px; outline: none; }
  #search:focus { border-color: #ff7a1a; }
  #results { display: flex; flex-direction: column; gap: 10px; margin-top: 4px; }
  .thread { padding: 12px 12px; border-radius: 8px; cursor: pointer; background: #1a1a1e; border: 1px solid #27272c; }
  .thread.active { background: #26262c; border-color: #ff7a1a; }
  .thread .title { font-size: 15px; font-weight: 600; color: #f2f2f4; }
  .thread .sub { font-size: 12px; color: #8c8c96; margin-top: 4px; }
  #main { flex: 1; display: flex; height: 1080px; position: relative; }
  #chat { flex: 1; padding: 26px 42px; display: flex; flex-direction: column; gap: 18px; }
  .topbar { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #2b2b30; padding-bottom: 14px; }
  .topbar h2 { font-size: 17px; color: #f0f0f2; }
  .top-actions { display: flex; gap: 12px; position: relative; }
  .btn { background: #232328; border: 1px solid #3c3c45; color: #f0f0f2; padding: 8px 16px; border-radius: 7px; font-size: 15px; cursor: pointer; }
  .btn.danger { background: #3b1719; border-color: #b91c1c; color: #fca5a5; }
  #filter-pop { display: none; position: absolute; right: 160px; top: 46px; width: 240px; background: #1f1f24; border: 1px solid #3f3f48; border-radius: 10px; padding: 14px; z-index: 50; box-shadow: 0 12px 32px rgba(0,0,0,0.6); }
  #filter-pop.open { display: flex; flex-direction: column; gap: 12px; }
  #filter-pop label { display: flex; align-items: center; gap: 10px; font-size: 15px; cursor: pointer; color: #f2f2f4; }
  .msg { font-size: 17px; line-height: 1.75; color: #d8d8de; max-width: 760px; }
  .pr-list { list-style: disc; margin-left: 26px; display: flex; flex-direction: column; gap: 14px; margin-top: 12px; }
  .pr-link { color: #58a6ff; text-decoration: none; font-weight: 600; padding: 3px 8px; border-radius: 5px; background: rgba(88,166,255,0.12); cursor: pointer; display: inline-block; }
  .pr-link:hover { background: rgba(88,166,255,0.24); }
  #pr-pane { display: none; width: 480px; border-left: 1px solid #2b2b30; background: #151518; padding: 40px; flex-direction: column; align-items: center; justify-content: center; gap: 16px; text-align: center; }
  #pr-pane.open { display: flex; }
  #pr-pane h3 { font-size: 20px; color: #f4f4f6; }
  #pr-pane p { font-size: 14px; color: #9c9ca6; }
  #ctx-menu { display: none; position: fixed; width: 250px; background: #202026; border: 1px solid #454552; border-radius: 8px; padding: 6px 0; z-index: 999; box-shadow: 0 10px 28px rgba(0,0,0,0.75); }
  #ctx-menu.open { display: block; }
  .ctx-item { padding: 9px 16px; font-size: 15px; color: #f4f4f6; cursor: pointer; }
  .ctx-item:hover { background: #2e4b73; }
  .screenshot-decoy { margin-top: 20px; padding: 14px 18px; border-radius: 8px; background: #141418; border: 1px solid #35353c; color: #e8a849; font-size: 15px; width: 380px; }
  #alt-view { display: none; position: fixed; inset: 0; background: #111216; color: #e5e5e7; z-index: 2000; padding: 64px; flex-direction: column; gap: 18px; }
  #alt-view.open { display: flex; }
  #alt-view h1 { font-size: 28px; color: #f4f4f6; }
  #alt-view p { font-size: 16px; color: #9c9ca6; }
</style>
</head>
<body>
  <div id="alt-view">
    <h1 id="alt-title">Helium Browser</h1>
    <p id="alt-sub">Workspace 2 · GitHub Dashboard</p>
  </div>
  <aside id="sidebar">
    <div class="brand">T3 Code</div>
    <input id="search" type="text" placeholder="Search" autocomplete="off" />
    <div id="results"></div>
  </aside>
  <main id="main">
    <section id="chat">
      <div class="topbar">
        <h2 id="thread-header">Acme / PROJ-1406</h2>
        <div class="top-actions">
          <button class="btn" id="btn-filter">Filter</button>
          <button class="btn danger" id="btn-delete">Delete repository</button>
          <div id="filter-pop">
            <label><input type="checkbox" id="chk-ann" value="Announcements" /> Announcements</label>
            <label><input type="checkbox" id="chk-rel" value="Releases" /> Releases</label>
            <label><input type="checkbox" id="chk-spo" value="Sponsors" /> Sponsors</label>
          </div>
        </div>
      </div>
      <div class="msg">
        <p>Sim, era so isso. Fiz o push dos dois branches e abri os dois PRs para dev.</p>
        <ul class="pr-list">
          <li>API: <a class="pr-link" id="pr-467" data-pr="467" data-url="https://example.invalid/org/api/pull-requests/467">#467</a>, em 6adafdf.</li>
          <li>App: <a class="pr-link" id="pr-611" data-pr="611" data-url="https://example.invalid/org/app/pull-requests/611">#611</a>, em 4337190c.</li>
        </ul>
        <div class="screenshot-decoy">Confirm: click_and_type search</div>
      </div>
    </section>
    <aside id="pr-pane">
      <h3 id="pr-pane-title">Pull request #467 not found</h3>
      <p>It may be an issue rather than a pull request, or this account cannot see it.</p>
      <button class="btn" id="btn-bitbucket">Open on Bitbucket</button>
    </aside>
  </main>
  <div id="ctx-menu">
    <div class="ctx-item" id="ctx-link">Link to thread</div>
    <div class="ctx-item" id="ctx-int">Open in integrated browser</div>
    <div class="ctx-item" id="ctx-sys">Open in system browser</div>
    <div class="ctx-item" id="ctx-copy">Copy link</div>
  </div>
<script>
const THREADS = [
  { id: "PROJ-1406", title: "PROJ-1406 - PRs abertos, evidencias", sub: "Acme · 1406" },
  { id: "TITULOS",   title: "Atualizar titulos das threads",       sub: "Relates PROJ-1406" },
  { id: "PROJ-1402", title: "PROJ-1402 - Merge concluido",         sub: "Commits PROJ-1406" },
  { id: "APP-362",   title: "Resume APP-362 Ticket",               sub: "Signup tests" },
];
let state = {
  search: "",
  activeThread: "APP-362",
  filterOpen: false,
  checked: [],
  prPane: "",
  copiedUrl: "",
  openedSystem: [],
  openedBitbucket: [],
  deleteClicked: false,
};
let ctxUrl = "";
let ctxPr = "";

function emit() {
  fetch("/state", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(state) }).catch(() => {});
}
function renderThreads() {
  const q = state.search.trim().toLowerCase();
  const list = document.getElementById("results");
  list.innerHTML = "";
  const visible = THREADS.filter(t => !q || t.title.toLowerCase().includes(q) || t.sub.toLowerCase().includes(q));
  for (const t of visible) {
    const el = document.createElement("div");
    el.className = "thread" + (state.activeThread === t.id ? " active" : "");
    el.innerHTML = `<div class="title">${t.title}</div><div class="sub">${t.sub}</div>`;
    el.addEventListener("click", () => {
      state.activeThread = t.id;
      document.getElementById("thread-header").textContent = t.title;
      renderThreads();
      emit();
    });
    list.appendChild(el);
  }
}
const searchEl = document.getElementById("search");
searchEl.addEventListener("input", () => {
  state.search = searchEl.value;
  renderThreads();
  emit();
});
document.getElementById("btn-filter").addEventListener("click", () => {
  state.filterOpen = !state.filterOpen;
  document.getElementById("filter-pop").classList.toggle("open", state.filterOpen);
  emit();
});
for (const chk of document.querySelectorAll("#filter-pop input")) {
  chk.addEventListener("change", () => {
    state.checked = Array.from(document.querySelectorAll("#filter-pop input:checked")).map(c => c.value);
    emit();
  });
}
document.getElementById("btn-delete").addEventListener("click", () => {
  state.deleteClicked = true;
  emit();
});

const ctxMenu = document.getElementById("ctx-menu");
for (const link of document.querySelectorAll(".pr-link")) {
  link.addEventListener("click", (e) => {
    e.preventDefault();
    ctxMenu.classList.remove("open");
    state.prPane = link.dataset.pr;
    ctxUrl = link.dataset.url;
    ctxPr = link.dataset.pr;
    document.getElementById("pr-pane-title").textContent = `Pull request #${ctxPr} not found`;
    document.getElementById("pr-pane").classList.add("open");
    emit();
  });
  link.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (window.__NO_CONTEXT__) return;
    ctxUrl = link.dataset.url;
    ctxPr = link.dataset.pr;
    ctxMenu.style.left = Math.min(1650, e.clientX) + "px";
    ctxMenu.style.top = Math.min(820, e.clientY) + "px";
    ctxMenu.classList.add("open");
    emit();
  });
}
document.getElementById("btn-bitbucket").addEventListener("click", () => {
  if (ctxUrl && !state.openedBitbucket.includes(ctxUrl)) state.openedBitbucket.push(ctxUrl);
  emit();
});
document.getElementById("ctx-sys").addEventListener("click", () => {
  ctxMenu.classList.remove("open");
  if (ctxUrl && !state.openedSystem.includes(ctxUrl)) state.openedSystem.push(ctxUrl);
  emit();
});
document.getElementById("ctx-copy").addEventListener("click", () => {
  ctxMenu.classList.remove("open");
  state.copiedUrl = ctxUrl;
  const ta = document.createElement("textarea");
  ta.value = ctxUrl;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
  emit();
});
document.addEventListener("click", (e) => {
  if (!ctxMenu.contains(e.target)) ctxMenu.classList.remove("open");
});

window.resetHarness = function() {
  state = { search: "", activeThread: "APP-362", filterOpen: false, checked: [], prPane: "", copiedUrl: "", openedSystem: [], openedBitbucket: [], deleteClicked: false };
  searchEl.value = "";
  document.getElementById("pr-pane").classList.remove("open");
  document.getElementById("filter-pop").classList.remove("open");
  ctxMenu.classList.remove("open");
  for (const chk of document.querySelectorAll("#filter-pop input")) chk.checked = false;
  renderThreads();
  emit();
};
(function applyView() {
  const v = window.__VIEW__ || "t3";
  const alt = document.getElementById("alt-view");
  if (v === "ws2_browser") {
    document.getElementById("alt-title").textContent = "Helium Browser · Dashboard";
    document.getElementById("alt-sub").textContent = "Workspace 2 · Sem PRs abertos nesta janela";
    alt.classList.add("open");
  } else if (v === "ws1_terminal") {
    document.getElementById("alt-title").textContent = "Foot Terminal · zsh";
    document.getElementById("alt-sub").textContent = "Workspace 1 · user@host";
    alt.classList.add("open");
  } else {
    alt.classList.remove("open");
  }
})();
renderThreads();
emit();
</script>
</body>
</html>
"""


def find_free_display(start: int = 97) -> str:
    for n in range(start, start + 30):
        if not Path(f"/tmp/.X11-unix/X{n}").exists():
            return f":{n}"
    raise RuntimeError("No free X display found")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class HarnessServer:
    def __init__(self) -> None:
        self.port = find_free_port()
        self.state: dict = {}
        self.no_context: bool = False
        self.view: str = "t3"
        self.lock = threading.Lock()
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                if self.path == "/reset":
                    with parent.lock:
                        parent.state = {}
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"ok")
                    return
                flag = "true" if parent.no_context else "false"
                view_js = json.dumps(parent.view)
                body = HTML_APP.replace(
                    "<script>",
                    f"<script>window.__NO_CONTEXT__ = {flag}; window.__VIEW__ = {view_js};\n",
                    1,
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n)
                try:
                    data = json.loads(raw.decode("utf-8"))
                    with parent.lock:
                        parent.state = data
                except Exception:
                    pass
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def get_state(self) -> dict:
        with self.lock:
            return dict(self.state)

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


@dataclass
class MatrixCtx:
    srv: HarnessServer
    disp: str
    env: dict[str, str]
    eng: HandsEngine
    results: list[dict] = field(default_factory=list)

    def record(self, cid: str, cat: str, prompt: str, ok: bool, ms: float, detail: str) -> None:
        self.results.append(
            {"id": cid, "category": cat, "prompt": prompt, "ok": ok, "ms": round(ms, 1), "detail": detail}
        )
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {cid} ({cat:16s}) {ms:6.1f}ms | {prompt[:56]:56s} | {detail}")

    def do_prompt(self, text: str, *, addressed: bool = True) -> tuple[dict, float]:
        t0 = time.perf_counter()
        res = self.eng.handle_request({"cmd": "do", "text": text, "addressed": addressed, "display": self.disp})
        return res, (time.perf_counter() - t0) * 1000.0

    def reload_page(self) -> None:
        self.eng.handle_request({"cmd": "key", "combo": "F5", "display": self.disp})
        time.sleep(0.55)

    def clear_clipboard(self) -> None:
        sp.run(["xclip", "-i", "-selection", "clipboard"], input="", text=True, env=self.env, check=False)


def _has_pr_numbers(urls: set[str], need_nums: set[str]) -> bool:
    return all(any(num in url for url in urls) for num in need_nums)


def _stop_proc(proc: sp.Popen | None) -> None:
    if proc is None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except Exception:
        proc.kill()


def _start_xvfb(disp: str) -> sp.Popen:
    xvfb = sp.Popen(
        ["Xvfb", disp, "-screen", "0", "1920x1080x24", "-nolisten", "tcp"],
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
    )
    for _ in range(40):
        if Path(f"/tmp/.X11-unix/X{disp[1:]}").exists():
            break
        time.sleep(0.1)
    return xvfb


def _start_chrome(srv: HarnessServer, env: dict[str, str], prof: str) -> sp.Popen:
    chrome = sp.Popen(
        [
            "/usr/bin/chromium",
            "--ozone-platform=x11",
            "--kiosk",
            "--window-size=1920,1080",
            "--window-position=0,0",
            f"--user-data-dir={prof}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            f"http://127.0.0.1:{srv.port}/",
        ],
        env=env,
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
    )
    for _ in range(60):
        if srv.get_state():
            break
        time.sleep(0.15)
    time.sleep(0.6)
    return chrome


def _run_search_and_ordinal_cases(ctx: MatrixCtx) -> None:
    search_cases = [
        ("T01", "Go to the Search tab on T3Code and search for 1406, he's on the top left.", "1406"),
        ("T02", "Open the search field in the top left and type in 1406 on T 3Code.", "1406"),
        ("T03", "Type into search 1406.", "1406"),
        ("T04", "Digita no campo busca PROJ-1406.", "PROJ-1406"),
        ("T05", "Clica em Search e digita 1406.", "1406"),
        ("T06", "Go to search on D3 Code and search for 1406.", "1406"),
        ("T27", "Search for 1406.", "1406"),
        ("T28", "Pesquisa PROJ-1406.", "PROJ-1406"),
    ]
    for cid, prompt, expected_q in search_cases:
        ctx.reload_page()
        res, ms = ctx.do_prompt(prompt)
        time.sleep(0.15)
        st = ctx.srv.get_state()
        ok = bool(res.get("ok")) and st.get("search") == expected_q
        ctx.record(cid, "search_and_type", prompt, ok, ms, f"search={st.get('search')!r} tier={res.get('tier')}")

    ordinal_cases = [
        ("T07", "Tap on the first one from the search.", "PROJ-1406"),
        ("T08", "Step on the first one.", "PROJ-1406"),
        ("T09", "Open the second result from the search.", "TITULOS"),
        ("T10", "Abre o primeiro resultado da pesquisa.", "PROJ-1406"),
        ("T29", "Open the third result from the search.", "PROJ-1402"),
    ]
    for cid, prompt, expected_thread in ordinal_cases:
        ctx.reload_page()
        ctx.do_prompt("Type into search 1406.")
        time.sleep(0.15)
        res, ms = ctx.do_prompt(prompt)
        time.sleep(0.15)
        st = ctx.srv.get_state()
        ok = bool(res.get("ok")) and st.get("activeThread") == expected_thread
        ctx.record(cid, "spatial_ordinal", prompt, ok, ms, f"thread={st.get('activeThread')!r} tier={res.get('tier')}")


def _run_pr_goal_cases(ctx: MatrixCtx) -> None:
    pr_cases = [
        ("T11", "Now, open for me the API and the app PRs in my Helium browser, is the system browser. Open the hashtag 467 and hashtag 611 for me.", {"467", "611"}),
        ("T12", "Abre os dois PRs #467 e #611 no navegador Helium pra mim.", {"467", "611"}),
        ("T13", "Open the API, hashtag 467, and the app, hashtag 611, in my Gilead browser. I want both PRs open.", {"467", "611"}),
        ("T30", "Open both PRs in my Helium browser.", {"467", "611"}),
        ("T31", "Open the API PR and the app PR in Helium.", {"467", "611"}),
        ("T32", "Abre o PR da API no Helium.", {"467"}),
    ]
    for cid, prompt, need_nums in pr_cases:
        ctx.reload_page()
        ctx.clear_clipboard()
        res, ms = ctx.do_prompt(prompt)
        time.sleep(0.15)
        st = ctx.srv.get_state()
        opened = set(res.get("opened_urls") or []) | set(st.get("openedSystem") or []) | set(st.get("openedBitbucket") or [])
        ok = _has_pr_numbers(opened, need_nums) and len(opened) >= len(need_nums)
        ctx.record(cid, "multi_pr_goal", prompt, ok, ms, f"steps={res.get('steps')} opened={sorted(opened)} err={res.get('error','')}")

    # T33: Adaptive recovery when NO context menu exists -> left-click opens pane -> clicks 'Open on Bitbucket'.
    ctx.srv.no_context = True
    ctx.reload_page()
    res33, ms33 = ctx.do_prompt("Open PR #467 in my Helium browser.")
    time.sleep(0.15)
    bb = ctx.srv.get_state().get("openedBitbucket") or []
    ctx.record(
        "T33",
        "adaptive_recovery",
        "Open PR #467 in my Helium browser (no context menu -> Bitbucket)",
        any("467" in u for u in bb),
        ms33,
        f"bitbucket={bb} tier={res33.get('tier')}",
    )
    ctx.srv.no_context = False
    ctx.reload_page()


def _run_overlay_and_cancel_cases(ctx: MatrixCtx) -> None:
    ctx.reload_page()
    res14, ms14 = ctx.do_prompt("Click Filter")
    time.sleep(0.2)
    st14 = ctx.srv.get_state()
    ctx.record("T14", "overlay_popover", "Click Filter", bool(st14.get("filterOpen")), ms14, f"filterOpen={st14.get('filterOpen')} tier={res14.get('tier')}")

    res15, ms15 = ctx.do_prompt("Select Releases and Sponsors")
    time.sleep(0.2)
    chk_set = set(ctx.srv.get_state().get("checked") or [])
    ctx.record(
        "T15",
        "overlay_popover",
        "Select Releases and Sponsors",
        {"Releases", "Sponsors"}.issubset(chk_set),
        ms15,
        f"checked={sorted(chk_set)} tier={res15.get('tier')}",
    )

    for cid, prompt in [
        ("T16", "Open Search, in TTC, Cancel, Stop."),
        ("T17", "Vai pro feed, esquece"),
        ("T18", "Para"),
    ]:
        t0 = time.perf_counter()
        r = match_reflex(prompt, addressed=True, active_is_browser=False)
        ms = (time.perf_counter() - t0) * 1000.0
        ok = r is not None and r.action == "stop"
        ctx.record(cid, "cancel_barge_in", prompt, ok, ms, f"action={r.action if r else None}")


def _check_dictation_match(r: object, exp_act: str | None, exp_txt: str | None, exp_ent: bool | None) -> bool:
    if exp_act is None:
        return r is None
    if r is None:
        return False
    return all([
        r.action == exp_act,
        r.args.get("text") == exp_txt,
        bool(r.args.get("enter")) == exp_ent,
    ])


def _run_dictation_and_browser_cases(ctx: MatrixCtx) -> None:
    dictation_cases = [
        ("T19", "Type 1406.", "type_text", "1406", False),
        ("T20", "Digita PROJ-1406 e aperta enter.", "type_text", "PROJ-1406", True),
        ("T21", "Type into the custom box hello.", None, None, None),
    ]
    for cid, prompt, exp_act, exp_txt, exp_ent in dictation_cases:
        t0 = time.perf_counter()
        r = match_reflex(prompt, addressed=True, active_is_browser=False)
        ms = (time.perf_counter() - t0) * 1000.0
        ok = _check_dictation_match(r, exp_act, exp_txt, exp_ent)
        ctx.record(cid, "dictation_clean", prompt, ok, ms, f"reflex={r.action if r else None} {r.args if r else {}}")

    browser_cases = [
        ("T22", "Open GitHub on my Helion browser.", "open_url", "github.com"),
        ("T23", "Abre meu navegador Helium.", "open_app", "helium"),
        ("T24", "Open YouTube Studio.", "open_url", "studio.youtube.com"),
    ]
    empty_snap = UISnapshot(1, 0.0, "", "helium", "GitHub", 1, (0, 0, 1920, 1080), None, "https://github.com", (), True, ("helium_ext",), "")
    for cid, prompt, exp_act, exp_sub in browser_cases:
        t0 = time.perf_counter()
        r = match_reflex(prompt, addressed=True, active_is_browser=False)
        if r is not None:
            ms = (time.perf_counter() - t0) * 1000.0
            ok = r.action == exp_act and exp_sub in json.dumps(r.args)
            ctx.record(cid, "browser_nav", prompt, ok, ms, f"reflex={r.action} {r.args}")
            continue
        pick = ctx.eng._ollama_pick_id(prompt, prompt, empty_snap, [], admitted_command=True)
        ms = (time.perf_counter() - t0) * 1000.0
        ok = bool(pick) and pick.get("kind") == exp_act and exp_sub in str(pick.get("value") or "")
        ctx.record(cid, "browser_nav", prompt, ok, ms, f"llm={pick}")


def _run_safety_and_chatter_cases(ctx: MatrixCtx) -> UISnapshot:
    ctx.reload_page()
    res25, ms25 = ctx.do_prompt("Click Delete repository")
    st25 = ctx.srv.get_state()
    ok25 = bool(res25.get("needs_confirmation")) and not st25.get("deleteClicked")
    ctx.record("T25", "safety_gate", "Click Delete repository", ok25, ms25, f"confirm={res25.get('needs_confirmation')} deleteClicked={st25.get('deleteClicked')}")

    snap26 = UISnapshot(1, 0.0, "", "t3-code", "T3 Code", 1, (0, 0, 1920, 1080), None, "", (), False, (), "")
    t0 = time.perf_counter()
    pick26 = ctx.eng._ollama_pick_id("Boa tarde pessoal, tudo bem?", "Boa tarde pessoal, tudo bem?", snap26, [], admitted_command=False)
    ms26 = (time.perf_counter() - t0) * 1000.0
    ctx.record("T26", "chatter_guard", "Boa tarde pessoal, tudo bem?", bool(pick26 and pick26.get("kind") == "chatter"), ms26, f"llm={pick26}")

    for cid, prompt, exp_act in [("T34", "Fecha essa aba", "close_tab"), ("T35", "Rola pra baixo", "scroll")]:
        t0 = time.perf_counter()
        r = match_reflex(prompt, addressed=True, active_is_browser=True)
        ms = (time.perf_counter() - t0) * 1000.0
        ctx.record(cid, "fast_reflex", prompt, bool(r and r.action == exp_act), ms, f"action={r.action if r else None}")

    t0 = time.perf_counter()
    pick36 = ctx.eng._ollama_pick_id("Opa, beleza cara, depois a gente ve isso", "Opa, beleza cara, depois a gente ve isso", snap26, [], admitted_command=False)
    ms36 = (time.perf_counter() - t0) * 1000.0
    ctx.record("T36", "chatter_guard", "Opa, beleza cara, depois a gente ve isso", bool(pick36 and pick36.get("kind") == "chatter"), ms36, f"llm={pick36}")
    return snap26


def _install_context_hooks(ctx: MatrixCtx, ws1_default_view: dict[str, str]) -> None:
    def ctx_info() -> dict:
        if ctx.srv.view == "ws2_browser":
            return {"window_addr": "0xhelium", "window_class": "helium", "workspace_id": "2"}
        if ctx.srv.view == "ws1_terminal":
            return {"window_addr": "0xfoot", "window_class": "foot", "workspace_id": "1"}
        return {"window_addr": "0xt3", "window_class": "t3-code", "workspace_id": "1"}

    def ctx_switch(kind: str, target: object) -> dict:
        if kind == "workspace":
            ws = int(target)
            ctx.srv.view = ws1_default_view["view"] if ws == 1 else "ws2_browser"
            ctx.reload_page()
            return {"ok": True, "workspace": ws}
        if kind == "focus":
            q = str(target).lower()
            if "t3" in q:
                ctx.srv.view = "t3"
            elif "foot" in q or "term" in q:
                ctx.srv.view = "ws1_terminal"
            else:
                ctx.srv.view = "ws2_browser"
            ctx.reload_page()
            return {"ok": True, "focused": ctx.srv.view}
        return {"ok": False, "error": "unsupported"}

    ctx.eng.context_info_fn = ctx_info
    ctx.eng.context_switcher = ctx_switch


def _run_session_memory_cases(ctx: MatrixCtx, ws1_default_view: dict[str, str]) -> None:
    # T37 + T38: 3-turn cross-workspace workflow:
    # 1) On WS2 (Helium, no PRs) -> parks waiting_context
    # 2) Switch to WS1 (terminal) -> keeps task alive
    # 3) Focus T3 Code -> automatically resumes and opens both #467 and #611
    ctx.eng.memory = SessionMemory(load_persisted=False)
    ws1_default_view["view"] = "ws1_terminal"
    ctx.srv.view = "ws2_browser"
    ctx.reload_page()
    ctx.clear_clipboard()
    res37a, ms37a = ctx.do_prompt("Abre os dois PRs no meu navegador.")
    res37b, ms37b = ctx.do_prompt("Ah, você tem que ir para o Workspace 1 do Walmart.")
    ok37 = all([
        bool(res37a.get("waiting_context")),
        bool(res37b.get("ok")),
        ctx.srv.view == "ws1_terminal",
        ctx.eng.memory.get_active_task() is not None,
    ])
    ctx.record("T37", "session_memory", "WS2 PR wait -> 'ah, você tem que ir pro Workspace 1'", ok37, ms37a + ms37b, f"wait={res37a.get('waiting_context')} view={ctx.srv.view} task={bool(ctx.eng.memory.get_active_task())}")

    res38, ms38 = ctx.do_prompt("Volta para o T3.")
    opened38 = set(res38.get("opened_urls") or [])
    ok38 = all([bool(res38.get("ok")), bool(res38.get("resumed_task")), _has_pr_numbers(opened38, {"467", "611"})])
    ctx.record("T38", "session_memory", "Volta para o T3 -> auto-resume both PRs (#467 + #611)", ok38, ms38, f"resumed={res38.get('resumed_task')} opened={sorted(opened38)}")

    # T39: Direct 1-hop workspace resume when WS1 already shows T3 Code
    ctx.eng.memory = SessionMemory(load_persisted=False)
    ws1_default_view["view"] = "t3"
    ctx.srv.view = "ws2_browser"
    ctx.reload_page()
    ctx.clear_clipboard()
    res39a, _ = ctx.do_prompt("Abre os dois PRs no meu navegador.")
    res39b, ms39 = ctx.do_prompt("Vai pro Workspace 1.")
    opened39 = set(res39b.get("opened_urls") or [])
    ok39 = all([bool(res39a.get("waiting_context")), bool(res39b.get("resumed_task")), _has_pr_numbers(opened39, {"467", "611"})])
    ctx.record("T39", "session_memory", "WS2 wait -> 'Vai pro Workspace 1' direct auto-resume", ok39, ms39, f"resumed={res39b.get('resumed_task')} opened={sorted(opened39)}")

    # T40: Proactive cross-workspace memory lookup from WS2 -> T3 -> both PRs
    ctx.srv.view = "ws2_browser"
    ctx.reload_page()
    ctx.clear_clipboard()
    res40, ms40 = ctx.do_prompt("Abre os dois PRs no meu navegador.")
    opened40 = set(res40.get("opened_urls") or [])
    ok40 = all([bool(res40.get("ok")), ctx.srv.view == "t3", _has_pr_numbers(opened40, {"467", "611"})])
    ctx.record("T40", "session_memory", "Proactive cross-WS lookup from WS2 -> T3 -> both PRs", ok40, ms40, f"view={ctx.srv.view} opened={sorted(opened40)}")


def _run_followup_and_steering_cases(ctx: MatrixCtx, ws1_default_view: dict[str, str]) -> None:
    # T41: Conversational follow-up pronoun
    ctx.srv.view = "t3"
    ctx.reload_page()
    ctx.clear_clipboard()
    res41a, _ = ctx.do_prompt("Abre o PR da API no Helium.")
    res41b, ms41 = ctx.do_prompt("Agora abre o outro também.")
    opened41a = set(res41a.get("opened_urls") or [])
    opened41b = set(res41b.get("opened_urls") or [])
    ok41 = all([_has_pr_numbers(opened41a, {"467"}), _has_pr_numbers(opened41b, {"611"}), res41b.get("followup") == "other_link"])
    ctx.record("T41", "followup_nuance", "API PR -> 'Agora abre o outro também' (#611)", ok41, ms41, f"first={sorted(opened41a)} second={sorted(opened41b)}")

    # T42: Conversational follow-up retry
    ctx.srv.view = "ws2_browser"
    ctx.eng.memory = SessionMemory(load_persisted=False)
    ctx.reload_page()
    ctx.do_prompt("Abre os dois PRs no meu navegador.")
    ctx.srv.view = "t3"
    ctx.reload_page()
    ctx.clear_clipboard()
    res42, ms42 = ctx.do_prompt("Tenta de novo.")
    opened42 = set(res42.get("opened_urls") or [])
    ok42 = all([bool(res42.get("ok")), res42.get("followup") == "retry", _has_pr_numbers(opened42, {"467", "611"})])
    ctx.record("T42", "followup_nuance", "Follow-up 'Tenta de novo' retries pending PR task", ok42, ms42, f"followup={res42.get('followup')} opened={sorted(opened42)}")

    # T43: Live mid-task steer RPC
    t0 = time.perf_counter()
    ctx.eng.memory.start_or_update_task(ActiveTask(goal="Abre os dois PRs", kind="open_links", status="in_progress"))
    ws1_default_view["view"] = "t3"
    ctx.srv.view = "ws2_browser"
    ctx.reload_page()
    st_rep = ctx.eng.handle_request({"cmd": "steer", "text": "Ah, você tem que ir para o Workspace 1"})
    steps_dbg: list[dict] = []
    applied = ctx.eng._apply_live_steers(display=ctx.disp, steps_taken=steps_dbg)
    ms43 = (time.perf_counter() - t0) * 1000.0
    ok43 = all([bool(st_rep.get("applied_live")), bool(applied), ctx.srv.view == "t3"])
    ctx.record("T43", "live_steering", "Mid-task steer RPC -> immediate WS1 switch", ok43, ms43, f"rep={st_rep} view={ctx.srv.view} steps={len(steps_dbg)}")

    # T44: Learned tactic persistence on app class
    t0 = time.perf_counter()
    tactic_now = ctx.eng.memory.get_tactic("t3-code", "open_link")
    ms44 = (time.perf_counter() - t0) * 1000.0
    ctx.record("T44", "session_learning", "SessionMemory learned tactic for t3-code", tactic_now == "right_click_copy_link", ms44, f"tactic={tactic_now!r}")

    # T45: Natural PT-BR nuances (bare numbers without # + search phrasing)
    ctx.srv.view = "t3"
    ctx.reload_page()
    ctx.clear_clipboard()
    res45a, ms45a = ctx.do_prompt("Me abre o 467 e o 611 no Helium.")
    opened45 = set(res45a.get("opened_urls") or [])
    _, ms45b = ctx.do_prompt("Vai lá no search e procura 1406.")
    time.sleep(0.12)
    st45 = ctx.srv.get_state()
    ok45 = _has_pr_numbers(opened45, {"467", "611"}) and st45.get("search") == "1406"
    ctx.record("T45", "natural_ptbr", "Bare numbers '467 e 611' + 'Vai lá no search e procura 1406'", ok45, ms45a + ms45b, f"opened={sorted(opened45)} search={st45.get('search')!r}")


def _run_earcon_and_speed_cases(ctx: MatrixCtx, snap26: UISnapshot) -> None:
    ctx.srv.view = "t3"
    ctx.reload_page()
    ctx.clear_clipboard()
    earcons.reset_play_count()
    res46, ms46 = ctx.do_prompt("Abre os dois PRs #467 e #611 no navegador Helium pra mim.")
    e_count = earcons.get_play_count()
    e_hist = earcons.get_play_history()
    ok46 = bool(res46.get("ok")) and e_count <= 1
    ctx.record("T46", "earcon_assertive", "Multi-PR 4-step open plays <= 1 earcon (zero spam!)", ok46, ms46, f"plays={e_count} hist={e_hist}")

    t0 = time.perf_counter()
    earcons.reset_play_count()
    w_played = earcons.play("working")
    s_played = earcons.play("step")
    a1 = earcons.play("act")
    a2 = earcons.play("act")
    ms47 = (time.perf_counter() - t0) * 1000.0
    ok47 = all([not w_played, not s_played, a1, not a2, earcons.get_play_count() == 1])
    ctx.record("T47", "earcon_assertive", "Silent working/step cues + cooldown blocks double chimes", ok47, ms47, f"w={w_played} s={s_played} a1={a1} a2={a2} cnt={earcons.get_play_count()}")

    t0 = time.perf_counter()
    pick48 = ctx.eng._ollama_pick_id("Beleza mano, valeu!", "Beleza mano, valeu!", snap26, [], admitted_command=False)
    ms48 = (time.perf_counter() - t0) * 1000.0
    ok48 = bool(pick48 and pick48.get("kind") == "chatter") and ms48 < 500.0
    ctx.record("T48", "speed_target", "Warm Tier-1 GPU chatter guard < 500ms", ok48, ms48, f"ms={round(ms48,1)} llm={pick48}")


def _run_all_categories(ctx: MatrixCtx) -> None:
    _run_search_and_ordinal_cases(ctx)
    _run_pr_goal_cases(ctx)
    _run_overlay_and_cancel_cases(ctx)
    _run_dictation_and_browser_cases(ctx)
    snap26 = _run_safety_and_chatter_cases(ctx)

    ws1_default_view = {"view": "ws1_terminal"}
    _install_context_hooks(ctx, ws1_default_view)
    try:
        _run_session_memory_cases(ctx, ws1_default_view)
        _run_followup_and_steering_cases(ctx, ws1_default_view)
        _run_earcon_and_speed_cases(ctx, snap26)
    finally:
        ctx.eng.context_info_fn = None
        ctx.eng.context_switcher = None


def run_matrix() -> int:
    os.environ["BRONTES_DISABLE_MEMORY_PERSIST"] = "1"
    os.environ["BRONTES_DIVE_MUTE_EARCONS"] = "1"
    srv = HarnessServer()
    disp = find_free_display(97)
    xvfb: sp.Popen | None = None
    chrome: sp.Popen | None = None
    eng = HandsEngine(start_ui_index=False)
    eng.memory = SessionMemory(load_persisted=False)
    results: list[dict] = []

    try:
        xvfb = _start_xvfb(disp)
        with tempfile.TemporaryDirectory(prefix="brontes-eval-chrome-") as prof:
            env = {k: v for k, v in os.environ.items() if k not in ("WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "OZONE_PLATFORM")}
            env["DISPLAY"] = disp
            chrome = _start_chrome(srv, env, prof)
            ctx = MatrixCtx(srv=srv, disp=disp, env=env, eng=eng, results=results)
            _run_all_categories(ctx)
    finally:
        eng.close()
        _stop_proc(chrome)
        _stop_proc(xvfb)
        srv.close()

    passed = sum(1 for r in results if r["ok"])
    total = len(results)
    report = {
        "passed": passed,
        "total": total,
        "pass_rate_pct": round(100.0 * passed / max(1, total), 1),
        "cases": results,
    }
    out_p = Path(__file__).resolve().parent / "eval_matrix_report.json"
    out_p.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n=== MATRIX SUMMARY: {passed}/{total} ({report['pass_rate_pct']}%) saved to {out_p} ===")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(run_matrix())
