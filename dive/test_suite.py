"""Comprehensive verification & latency benchmark suite for Brontes Fluid Hands, Dive, and Web."""

from __future__ import annotations

import json
import math
import os
import statistics
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent" / "web"))

try:
    import net
except ImportError:
    net = None  # Optional sibling module when running standalone dive/
from a11y import Control, list_atspi_controls
from earcons import ensure_cues
from hands_cli import rpc as hands_rpc
from motion import (
    MotionOpts,
    X11Hands,
    fitts_duration_ms,
    minimum_jerk,
    plan_glide_path,
    plan_scroll_pacing,
)
from policy import Ledger, ResolvedControl, evaluate_policy
from reflex import ReflexContext, match_reflex, strip_wake_word
from ui_index import BrowserBridgeServer
from voice_dive import UtteranceMeta, VoiceConfig, VoiceDive, WhisperServerClient, _is_hallucination, pcm_to_wav_bytes


def test_fluid_physics() -> dict:
    assert minimum_jerk(0.0) == 0.0
    assert minimum_jerk(1.0) == 1.0
    assert 0.49 <= minimum_jerk(0.5) <= 0.51

    path = plan_glide_path((100, 100), (1100, 700), opts=MotionOpts(fps=120, speed=1.0))
    assert len(path) >= 35, f"Expected >=35 smooth frames, got {len(path)}"
    assert (path[-1].x, path[-1].y) == (1100.0, 700.0)

    # Verify organic non-linear arc (cursor curves subtly rather than robotic straight line).
    mid = path[len(path) // 2]
    straight_y = 100 + (mid.x - 100) * (600 / 1000)
    arc_deviation = abs(mid.y - straight_y)
    assert arc_deviation > 5.0, f"Expected subtle Bezier arc, got deviation {arc_deviation}"

    # Verify smooth velocity profile (no huge single-frame teleport jumps).
    max_step = max(
        math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y)
        for i in range(1, len(path))
    )
    assert max_step < 55.0, f"Max single-frame jump too large: {max_step}"

    # Reduced motion collapses immediately to 1 landing point.
    rm_path = plan_glide_path((100, 100), (1100, 700), opts=MotionOpts(reduced_motion=True))
    assert len(rm_path) == 1 and (rm_path[0].x, rm_path[0].y) == (1100.0, 700.0)

    # Scroll pacing decelerates smoothly.
    delays = plan_scroll_pacing(8)
    assert len(delays) == 8 and delays[-1] > delays[0]
    return {
        "ok": True,
        "frames_120hz": len(path),
        "arc_px": round(arc_deviation, 1),
        "max_step_px": round(max_step, 1),
        "fitts_1000px_ms": fitts_duration_ms(1000.0),
    }


def test_net_ssrf_and_external_scripts() -> dict:
    if net is None:
        return {"ok": True, "skipped": "optional_agent_web_net"}
    # Public CDN external scripts allowed.
    assert net.public("https://github.githubassets.com/assets/app.js", asset=True)
    assert net.public("https://cdn.jsdelivr.net/npm/vue@3/dist/vue.global.prod.js", asset=True)
    assert net.public("https://huggingface.co/sahilmahendrakar/Earlybird-29M", asset=False)

    # Private / loopback / link-local / non-HTTPS blocked even for assets!
    for bad in [
        "http://example.com/script.js",
        "https://127.0.0.1/secret.js",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/internal.js",
        "https://192.168.1.1/router.js",
        "https://localhost/api",
        "https://admin.local/app.js",
        "https://u:p@example.invalid/",
    ]:
        assert not net.public(bad, asset=True), f"SSRF check failed to block {bad}"
        assert not net.public(bad, asset=False), f"SSRF check failed to block doc {bad}"

    # Sensitive doc paths & secret query params blocked.
    for sensitive in [
        "https://github.com/login",
        "https://shop.vercel.com/checkout",
        "https://example.org/account/settings",
        "https://example.org/page?auth=redacted",
    ]:
        assert not net.public(sensitive, asset=False), f"Failed to block sensitive {sensitive}"

    r_open = net.Reader(javascript=True, strict_origin=False)
    assert not r_open.strict_origin
    r_strict = net.Reader(javascript=True, strict_origin=True)
    assert r_strict.strict_origin
    return {"ok": True, "ssrf_blocked": 8, "sensitive_blocked": 4}


def test_reflex_and_policy_safety() -> dict:
    # Fast Tier-0 reflexes (<1ms)
    t0 = time.monotonic()
    for _ in range(100):
        r1 = match_reflex("desce")
        r2 = match_reflex("abre o Zen")
        r3 = match_reflex("clica em Quick Start")
        r4 = match_reflex("workspace 2")
        r5 = match_reflex("status do panteão")
        r6 = match_reflex("para")
    reflex_us = round(((time.monotonic() - t0) / 600.0) * 1_000_000.0, 1)
    assert r1 and r1.action == "scroll" and r1.args["delta_y"] > 0
    assert r2 and r2.action == "open_app" and r2.args["app"] == "zen-browser"
    assert r3 and r3.action == "activate_control" and r3.args["target"] == "quick start"
    assert r4 and r4.action == "workspace" and r4.args["id"] == 2
    assert r5 and r5.action == "panteao_status"
    assert r6 and r6.action == "stop"

    # Jarhead LC-9 check: creative prompt is NOT raw dictation!
    assert match_reflex("escreve um poema sobre gatos", addressed=True) is None
    assert match_reflex("digita olá mundo").action == "type_text"

    # Wake word stripping
    woke, tail = strip_wake_word("Brontes, abre o terminal")
    assert woke and tail == "abre o terminal"
    woke2, _ = strip_wake_word("hoje está chovendo")
    assert not woke2

    # Target-bound policy & partial speech guard (Council blockers)
    p_send_partial = evaluate_policy("click", target="Enviar", utterance="Manda pro Alex", is_partial=True)
    assert not p_send_partial.allow_partial

    p_send_final = evaluate_policy(
        "activate_control",
        resolved=ResolvedControl(label="Delete repository"),
        utterance="click it",
        is_partial=False,
    )
    assert p_send_final.verdict == "confirm"

    p_nav_post = evaluate_policy(
        "activate_control",
        resolved=ResolvedControl(label="Post do Alex", role="link"),
        utterance="abre o post do Alex",
        is_partial=False,
    )
    assert p_nav_post.verdict == "run"

    p_rm = evaluate_policy("routine_run", target="rm -rf /", utterance="rm -rf /")
    assert p_rm.verdict == "refuse"

    p_stop_partial = evaluate_policy("stop", utterance="para", is_partial=True)
    assert p_stop_partial.verdict == "run" and p_stop_partial.allow_partial

    # Strict confirmation guard in always-on mode: bare "ok"/"vai" must NOT confirm!
    wait_ctx = ReflexContext(waiting_confirmation=True)
    assert match_reflex("ok", ctx=wait_ctx) is None
    assert match_reflex("vai", ctx=wait_ctx) is None
    assert match_reflex("manda", ctx=wait_ctx) is None
    assert match_reflex("confirma", ctx=wait_ctx).action == "confirm_yes"
    assert match_reflex("nao", ctx=wait_ctx).action == "confirm_no"

    # Bare single-word keys must NOT fire from random room talk when idle!
    idle_ctx = ReflexContext(addressed=False, recent_cmd_age_s=999.0)
    assert match_reflex("volta", ctx=idle_ctx) is None
    assert match_reflex("enter", ctx=idle_ctx) is None
    assert match_reflex("volta", addressed=True).action == "nav_back"
    assert match_reflex("volta", ctx=ReflexContext(addressed=False, recent_cmd_age_s=2.0)).action == "nav_back"

    # Council screen-first & phonetic browser routing checks
    assert match_reflex("Go to the feed.").action == "activate_control"
    assert match_reflex("Go to the feet.").action == "activate_control"
    assert match_reflex("Tap on the feet.").action == "activate_control"
    assert match_reflex("Go to the code", active_is_browser=True).action == "activate_control"
    r_tab_google = match_reflex("Go to the tab Google", active_is_browser=True)
    assert r_tab_google.action == "activate_control" and r_tab_google.args["surface"] == "browser_tabs"
    r_gh = match_reflex("Open GitHub on my Helion browser.")
    assert r_gh.action == "open_url" and r_gh.args["browser"] == "helium" and r_gh.args["url"] == "https://github.com"
    r_gh2 = match_reflex("Open GitHub on my browser.")
    assert r_gh2.action == "open_url" and r_gh2.args["browser"] == "helium"

    # Hallucination guard checks
    assert _is_hallucination("Legenda Adriana Zanotto")
    assert _is_hallucination("you.")
    assert _is_hallucination("Obrigado por assistir")
    assert not _is_hallucination("Go to the feed.")

    # Room talk rejection test (wake-word mode)
    ctrl = VoiceDive(VoiceConfig(always_awake=False, verbose=False))
    ignored = ctrl.dispatch_text("eu acho que vou tomar café", meta=UtteranceMeta(partial=False))
    assert ignored.get("ignored") == "not_awake"

    return {"ok": True, "reflex_avg_us": reflex_us}


def test_hands_daemon_ipc_and_x11_live() -> dict:
    # 1. Measure resident Unix socket RPC latency (ping + status + panteao + agents)
    latencies = []
    for _ in range(30):
        t0 = time.monotonic()
        res = hands_rpc({"cmd": "ping"})
        assert res.get("ok") and res.get("pong")
        latencies.append((time.monotonic() - t0) * 1000.0)

    panteao = hands_rpc({"cmd": "panteao"})
    assert panteao.get("ok")
    agents = hands_rpc({"cmd": "agents"})
    assert agents.get("ok")
    routines = hands_rpc({"cmd": "routines"})
    assert routines.get("ok")

    # 2. Live isolated Xvfb test (safe: uses its own virtual X server via xvfb-run -a, never host!)
    dive_dir = str(Path(__file__).resolve().parent)
    code = f"""
import json, os, sys
sys.path.insert(0, {dive_dir!r})
from motion import MotionOpts, X11Hands
with X11Hands(os.environ['DISPLAY']) as h:
    h.warp_raw(50, 50)
    g = h.glide_to(900, 600, opts=MotionOpts(speed=1.2))
    pos = h.cursor_pos()
    assert abs(pos[0] - 900) <= 1 and abs(pos[1] - 600) <= 1, f'bad pos {{pos}}'
    # Mid-drag abort safety check
    calls = {{'n': 0}}
    def abort_mid():
        calls['n'] += 1
        return calls['n'] > 12
    d = h.drag((100, 100), (800, 500), opts=MotionOpts(duration_ms=300, abort_fn=abort_mid))
    assert d['aborted'], 'Expected drag abort'
    s = h.scroll(delta_y=5, pos=(900, 600), opts=MotionOpts(speed=1.0))
    assert s['ok'] and s['ticks'] == 5
    print(json.dumps({{'glide': g, 'drag_aborted': d['aborted'], 'scroll_ticks': s['ticks']}}))
"""
    out = sp.check_output(
        [
            "xvfb-run",
            "-a",
            "-s",
            "-screen 0 1600x1000x24 -nolisten tcp -noreset",
            sys.executable,
            "-c",
            code,
        ],
        text=True,
        timeout=20,
    )
    x11_res = json.loads(out.strip().splitlines()[-1])

    # 3. AT-SPI2 scan latency on live desktop (read-only)
    t0 = time.monotonic()
    ctrls = list_atspi_controls(timeout_ms=200)
    atspi_ms = round((time.monotonic() - t0) * 1000.0, 2)

    return {
        "ok": True,
        "ipc_ping_p50_ms": round(statistics.median(latencies), 3),
        "ipc_ping_p95_ms": round(sorted(latencies)[int(len(latencies) * 0.95)], 3),
        "x11_glide_steps": x11_res["glide"]["steps"],
        "x11_glide_ms": x11_res["glide"]["elapsed_ms"],
        "x11_drag_abort_safe": x11_res["drag_aborted"],
        "x11_scroll_ticks": x11_res["scroll_ticks"],
        "atspi_controls_found": len(ctrls),
        "atspi_scan_ms": atspi_ms,
        "panteao_services": panteao["services"],
        "active_agent_procs": agents["active_agent_processes"],
        "routines_discovered": len(routines["routines"]),
    }


def test_native_bridge_and_replay() -> dict:
    """Test Helium MV3 Native Messaging stdio bridge + council replay corpus end-to-end."""
    import struct
    from a11y import ocr_extract_controls, rank_control

    native_host = str(Path(__file__).resolve().parent / "brontes_native_host.py")

    # 1. Live stdio -> Unix socket Native Messaging round-trip
    with tempfile.TemporaryDirectory(prefix="brontes-bridge-test-") as td:
        sock_path = Path(td) / "browser.sock"
        srv = BrowserBridgeServer(sock_path=sock_path)
        srv.start()
        try:
            env = dict(os.environ, XDG_RUNTIME_DIR=td)
            proc = sp.Popen(
                [sys.executable, native_host],
                stdin=sp.PIPE,
                stdout=sp.PIPE,
                env=env,
            )
            time.sleep(0.25)
            proc.terminate()
            proc.wait(timeout=3)
        finally:
            srv.stop()

        sock_path2 = Path(td) / "brontes-browser.sock"
        srv2 = BrowserBridgeServer(sock_path=sock_path2)
        srv2.start()
        try:
            env = dict(os.environ, XDG_RUNTIME_DIR=td)
            proc = sp.Popen(
                [sys.executable, native_host],
                stdin=sp.PIPE,
                stdout=sp.PIPE,
                env=env,
            )
            assert proc.stdin is not None and proc.stdout is not None
            time.sleep(0.25)
            msg = json.dumps({
                "type": "dom_snapshot",
                "tabId": 7,
                "url": "https://github.com/",
                "title": "GitHub",
                "viewportW": 1920,
                "viewportH": 1000,
                "controls": [
                    {"domRef": "b1", "label": "Home", "role": "link", "x": 60, "y": 200, "w": 80, "h": 24},
                    {"domRef": "b2", "label": "Feed", "role": "link", "x": 60, "y": 240, "w": 80, "h": 24},
                ],
            }).encode("utf-8")
            proc.stdin.write(struct.pack("<I", len(msg)) + msg)
            proc.stdin.flush()
            time.sleep(0.15)
            assert srv2.connected, "Native host did not connect to BrowserBridgeServer"
            assert srv2.dom_snapshot.get("tabId") == 7 and len(srv2.dom_snapshot.get("controls", [])) == 2
            proc.stdin.close()
            proc.wait(timeout=3)
        finally:
            srv2.stop()

    # 2. Council replay: "Go to the feed" / "Go to the feet" / "Tap on the feet"
    replay_env = os.environ.get("BRONTES_REPLAY_SHOT", "").strip()
    gh_shot = Path(replay_env) if replay_env else None
    if gh_shot is not None and gh_shot.exists():
        cands, _ = ocr_extract_controls(gh_shot, offset=(0, 0), screen_size=(2000, 988))
    else:
        cands = [
            Control(label="Home", role="link", x=60, y=200, width=80, height=24, app="helium", source="synthetic"),
            Control(label="Feed", role="link", x=60, y=240, width=80, height=24, app="helium", source="synthetic"),
            Control(label="Issues", role="link", x=60, y=280, width=80, height=24, app="helium", source="synthetic"),
        ]

    hits = {}
    for utterance in ["Go to the feed.", "Go to the feet.", "Tap on the feet.", "Vai pro feed"]:
        r = match_reflex(utterance, active_is_browser=True)
        assert r is not None and r.action == "activate_control"
        m = rank_control(r.args["target"], cands)
        assert m is not None and m.control.label == "Feed" and m.band == "high", f"FAIL {utterance}: {m}"
        hits[utterance] = {"label": m.control.label, "center": m.control.center, "score": m.score, "band": m.band}

    return {"ok": True, "native_bridge_roundtrip": True, "github_replay": hits}


def test_whisper_gpu_stt() -> dict:
    # Generate 1.2s silent/tone WAV + ensure earcons work, then warm-benchmark whisper-server on GPU!
    cue_dir = ensure_cues()
    assert (cue_dir / "wake.wav").exists()
    wav = pcm_to_wav_bytes(b"\x00\x00" * 16000)
    client = WhisperServerClient(port=18769)
    t_start = time.monotonic()
    client.ensure_started()
    boot_ms = round((time.monotonic() - t_start) * 1000.0, 1)
    try:
        # Warmup + 3 timed inference calls (silence MUST be rejected by VAD/hallucination gate!)
        w0 = client.transcribe_wav(wav)
        assert w0["text"] == "", f"Silence must not emit text! got {w0}"
        times = []
        for _ in range(3):
            res = client.transcribe_wav(wav)
            times.append(res["stt_ms"])
        return {
            "ok": True,
            "model": client.model_path.name,
            "vad_enabled": True,
            "silence_rejected": True,
            "server_boot_ms": boot_ms,
            "warm_stt_median_ms": round(statistics.median(times), 1),
            "warm_stt_runs_ms": times,
        }
    finally:
        client.stop()


def main() -> int:
    results = {
        "fluid_physics": test_fluid_physics(),
        "net_security": test_net_ssrf_and_external_scripts(),
        "reflex_and_policy": test_reflex_and_policy_safety(),
        "native_bridge_and_replay": test_native_bridge_and_replay(),
        "hands_daemon_and_x11": test_hands_daemon_ipc_and_x11_live(),
        "whisper_gpu_stt": test_whisper_gpu_stt(),
    }
    print(json.dumps(results, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
