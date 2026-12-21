"""Brontes Dive continuous voice agent with true async barge-in & bilingual Silero-VAD STT.

Three decoupled threads eliminate mic blocking during execution:
1. Capture thread: continuous PipeWire 16kHz PCM + adaptive VAD + 15Hz Skydive waveform
2. STT worker: Vulkan whisper-server (ggml-large-v3-turbo + Silero VAD v5.1.2 + language=auto
   + dynamic per-request screen vocabulary prompt + verbose_json hallucination gate) + instant
   out-of-band interrupt ("para" / "stop") that cancels handsd immediately
3. Executor worker: commits ordinary actions ONCE on final utterance (never double-firing on
   partials), surfaces honest unresolved/clarify feedback in the overlay, and never stores
   background third-party room speech in plaintext logs.
"""

from __future__ import annotations

import argparse
import collections
import io
import json
import math
import os
import queue
import re
import signal
import socket
import struct
import subprocess as sp
import sys
import threading
import time
import urllib.error
import urllib.request
import wave
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from earcons import play as play_earcon
from hands_cli import DEFAULT_SOCK as HANDS_SOCK
from hands_cli import rpc as hands_rpc
from hands_cli import send_socket_rpc
from policy import Ledger
from reflex import fold, strip_wake_word
from session_memory import parse_steering_cue

RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
STATE_JSON = RUNTIME_DIR / "brontes-dive-state.json"
UI_SOCK = RUNTIME_DIR / "brontes-dive-ui.sock"
MUTED_FLAG = RUNTIME_DIR / "brontes-dive-muted"
CONFIRM_DONE_FLAG = RUNTIME_DIR / "brontes-confirm-done"
VOCAB_FILE = RUNTIME_DIR / "brontes-dive-vocab.txt"
STEP_FILE = RUNTIME_DIR / "brontes-step.json"
STATE_DIR = Path(
    os.environ.get("BRONTES_DIVE_STATE", Path.home() / ".local" / "state" / "brontes-dive")
)
MODE_JSON = STATE_DIR / "mode.json"
WHISPER_BIN = Path(os.environ.get("BRONTES_WHISPER_SERVER", Path.home() / ".local/bin/whisper-server"))
MODEL_DIR = Path(os.environ.get("BRONTES_MODEL_DIR", Path.home() / ".local/share/whisper.cpp/models"))
VAD_MODEL = MODEL_DIR / "ggml-silero-v5.1.2.bin"
DEFAULT_MODEL = Path(
    os.environ.get(
        "BRONTES_STT_MODEL",
        MODEL_DIR / "ggml-large-v3-turbo.bin"
        if (MODEL_DIR / "ggml-large-v3-turbo.bin").exists()
        else (
            MODEL_DIR / "ggml-small.bin"
            if (MODEL_DIR / "ggml-small.bin").exists()
            else MODEL_DIR / "ggml-base.bin"
        ),
    )
)
WHISPER_PORT = int(os.environ.get("BRONTES_WHISPER_PORT", "18765"))
SAMPLE_RATE = 16000
FRAME_MS = 80
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000  # 1280 samples
FRAME_BYTES = FRAME_SAMPLES * 2
EXCHANGE_WINDOW_S = 10.0

BASE_PROMPT = (
    "Brontes, Helium, GitHub, YouTube, Feed, Home, Painel, Google, Jira, T3 Code, Panteão, Hermes, "
    "go to, open, click, tap, scroll, back, stop, para, abre, clica, vai pro, fecha aba, confirma."
)

INTERRUPT_WORDS = {
    "para",
    "parar",
    "pare",
    "stop",
    "cancela",
    "cancelar",
    "abort",
    "aborta",
    "chega",
    "hold on",
}

HALLUCINATION_RE = re.compile(
    r"^(?:"
    r"legenda[s]?\b.*|"
    r"legendado\b.*|"
    r"subtitles?\b.*|"
    r"amara\.org.*|"
    r"obrigad[oa]\s+por\s+assistir.*|"
    r"thank\s+you\s+for\s+watching.*|"
    r"thanks\s+for\s+watching.*|"
    r"inscreva[- ]?se.*|"
    r"curta\s+e\s+compartilhe.*|"
    r"you\.?|"
    r"bye\.?|"
    r"hmm+\.?|"
    r"uh+\.?|"
    r"ah+\.?|"
    r"\.+|"
    r"\[.*\]|"
    r"\(.*\)|"
    r"♪.*"
    r")$",
    re.IGNORECASE,
)


def _clean_text(value: object, limit: int = 96) -> str:
    text = str(value or "").replace("<", "").replace(">", "").replace("\n", " ").strip()
    return text[:limit]


def _read_mode_default() -> bool:
    if not MODE_JSON.exists():
        return True
    try:
        return bool(json.loads(MODE_JSON.read_text(encoding="utf-8")).get("always_awake", True))
    except Exception:
        return True


def _build_dynamic_prompt() -> str:
    """Combine core bilingual terms with live on-screen labels from ui_index."""
    extra = ""
    try:
        if VOCAB_FILE.exists() and (time.time() - VOCAB_FILE.stat().st_mtime) < 120:
            extra = VOCAB_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        extra = ""
    if extra:
        return f"{BASE_PROMPT} {extra}"[:420]
    return BASE_PROMPT


def notify(summary: str, body: str = "") -> None:
    try:
        sp.Popen(
            ["notify-send", "-a", "Brontes Dive", "-t", "2200", summary, body],
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
        )
    except OSError:
        pass


def write_state(payload: dict) -> None:
    try:
        tmp = STATE_JSON.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(STATE_JSON)
    except OSError:
        pass


class UiBroadcaster:
    """Owner-only Unix stream server pushing live ~15 Hz NDJSON UI frames to Omarchy shell."""

    def __init__(self, sock_path: Path = UI_SOCK) -> None:
        self.sock_path = sock_path
        self._clients: list[socket.socket] = []
        self._lock = threading.Lock()
        self._server: socket.socket | None = None
        self._stop = threading.Event()
        self._last_line = b""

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
        srv.listen(16)
        srv.settimeout(0.5)
        self._server = srv
        threading.Thread(target=self._accept_loop, daemon=True).start()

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
                if self._last_line:
                    try:
                        conn.sendall(self._last_line)
                    except OSError:
                        pass

    def publish(self, payload: dict) -> None:
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        with self._lock:
            self._last_line = line
            alive: list[socket.socket] = []
            for c in self._clients:
                try:
                    c.sendall(line)
                    alive.append(c)
                except OSError:
                    try:
                        c.close()
                    except OSError:
                        pass
            self._clients = alive

    def stop(self) -> None:
        self._stop.set()
        if self._server:
            try:
                self._server.close()
            except OSError:
                pass
        with self._lock:
            for c in self._clients:
                try:
                    c.close()
                except OSError:
                    pass
            self._clients.clear()
        try:
            self.sock_path.unlink(missing_ok=True)
        except OSError:
            pass


class LaliaWatcher:
    """Watches `lalia watch` NDJSON so Brontes Dive yields the mic whenever Lalia dictates."""

    ACTIVE_STATES = {"recording", "listening", "transcribing", "processing", "typing", "dictating"}

    def __init__(self) -> None:
        self.active = False
        self.idle_since = 0.0
        self._stop = threading.Event()
        self._proc: sp.Popen[str] | None = None

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True).start()

    def is_yielding(self) -> bool:
        if self.active:
            return True
        return self.idle_since > 0.0 and (time.monotonic() - self.idle_since) < 0.45

    def _consume_line(self, raw_line: str) -> None:
        line = raw_line.strip()
        if not line:
            return
        try:
            data = json.loads(line)
        except json.JSONDecodeError:
            return
        state = str(data.get("state") or data.get("status") or "").lower()
        now_active = state in self.ACTIVE_STATES or bool(data.get("recording"))
        if self.active and not now_active:
            self.idle_since = time.monotonic()
        self.active = now_active

    def _run_watch_once(self) -> None:
        self._proc = sp.Popen(
            ["lalia", "watch"],
            stdout=sp.PIPE,
            stderr=sp.DEVNULL,
            text=True,
        )
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            if self._stop.is_set():
                break
            self._consume_line(line)

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self._run_watch_once()
            except OSError:
                self.active = False
                time.sleep(3.0)
            except Exception:
                self.active = False
                time.sleep(1.5)

    def stop(self) -> None:
        self._stop.set()
        if self._proc and self._proc.poll() is None:
            try:
                self._proc.terminate()
            except Exception:
                pass


def pcm_to_wav_bytes(pcm: bytes, sample_rate: int = SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


def frame_rms(pcm: bytes) -> float:
    n = len(pcm) // 2
    if n == 0:
        return 0.0
    samples = struct.unpack(f"<{n}h", pcm)
    mean_sq = sum(s * s for s in samples) / float(n)
    return math.sqrt(mean_sq) / 32768.0


def rms_to_ui_level(rms: float) -> float:
    if rms <= 0.0025:
        return 0.0
    norm = (rms - 0.0025) / 0.095
    return round(max(0.0, min(1.0, math.pow(norm, 0.62))), 3)


def _is_hallucination(text: str) -> bool:
    t = text.strip()
    if not t or len(t) <= 1:
        return True
    if HALLUCINATION_RE.fullmatch(t):
        return True
    # Drop repetitive stutter loops like "a a a a" or "obrigado obrigado obrigado".
    words = [w for w in fold(t).lower().split() if w]
    if len(words) >= 3 and len(set(words)) == 1:
        return True
    return False


class WhisperServerClient:
    """Resident Vulkan whisper-server with built-in Silero VAD v5.1.2 & bilingual auto-detect."""

    def __init__(
        self,
        model_path: Path = DEFAULT_MODEL,
        port: int = WHISPER_PORT,
        lang: str = "auto",
    ) -> None:
        self.model_path = model_path
        self.port = port
        self.lang = lang
        self.proc: sp.Popen[str] | None = None
        self.base_url = f"http://127.0.0.1:{port}"
        self._lock = threading.Lock()

    def _healthy(self) -> bool:
        try:
            with urllib.request.urlopen(f"{self.base_url}/", timeout=0.6) as r:
                return r.status == 200
        except Exception:
            return False

    def ensure_started(self) -> None:
        if self._healthy():
            return
        if not WHISPER_BIN.exists():
            raise RuntimeError(f"whisper-server not found at {WHISPER_BIN}")
        if not self.model_path.exists():
            raise RuntimeError(f"Whisper model not found at {self.model_path}")
        cmd = [
            str(WHISPER_BIN),
            "-m",
            str(self.model_path),
            "--host",
            "127.0.0.1",
            "--port",
            str(self.port),
            "-l",
            self.lang,
            "-t",
            "6",
            "--suppress-nst",
            "--no-speech-thold",
            "0.60",
            "--prompt",
            BASE_PROMPT,
        ]
        if VAD_MODEL.exists():
            cmd.extend(["--vad", "--vad-model", str(VAD_MODEL), "--vad-threshold", "0.50"])
        self.proc = sp.Popen(
            cmd,
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
            text=True,
        )
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if self._healthy():
                return
            if self.proc.poll() is not None:
                raise RuntimeError(f"whisper-server exited early ({self.proc.returncode})")
            time.sleep(0.12)
        raise RuntimeError("whisper-server health timeout")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except sp.TimeoutExpired:
                self.proc.kill()
        self.proc = None

    def _build_multipart_body(self, wav_bytes: bytes, boundary: str) -> bytes:
        prompt = _build_dynamic_prompt()
        parts = [
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
            f"Content-Type: audio/wav\r\n\r\n".encode("ascii")
            + wav_bytes,
            f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\nverbose_json".encode(
                "ascii"
            ),
            f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{self.lang}".encode(
                "ascii"
            ),
            f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"prompt\"\r\n\r\n{prompt}".encode(
                "utf-8"
            ),
            f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"temperature\"\r\n\r\n0.0".encode(
                "ascii"
            ),
            f"\r\n--{boundary}--\r\n".encode("ascii"),
        ]
        return b"".join(parts)

    def _post_inference(self, wav_bytes: bytes) -> tuple[dict | None, float]:
        with self._lock:
            self.ensure_started()
            t0 = time.monotonic()
            boundary = "----BrontesDiveBoundary"
            req = urllib.request.Request(
                f"{self.base_url}/inference",
                data=self._build_multipart_body(wav_bytes, boundary),
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            try:
                with urllib.request.urlopen(req, timeout=15) as res:
                    raw = json.load(res)
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                stt_ms = round((time.monotonic() - t0) * 1000.0, 2)
                if exc.code == 500 and "construction from null" in err_body:
                    return None, stt_ms
                raise
            return raw, round((time.monotonic() - t0) * 1000.0, 2)

    @staticmethod
    def _classify_rejection(
        text: str, segments: list, lang_probs: dict, det_lang: str
    ) -> tuple[str, float, float]:
        max_no_speech = max((float(s.get("no_speech_prob", 0.0)) for s in segments), default=0.0)
        min_logprob = min((float(s.get("avg_logprob", 0.0)) for s in segments), default=0.0)
        pt_en_prob = float(lang_probs.get("pt", 0.0)) + float(lang_probs.get("en", 0.0))

        if _is_hallucination(text):
            return "hallucination", max_no_speech, min_logprob
        if segments and max_no_speech >= 0.72:
            return f"no_speech:{max_no_speech:.2f}", max_no_speech, min_logprob
        if segments and min_logprob <= -1.25:
            return f"low_logprob:{min_logprob:.2f}", max_no_speech, min_logprob
        if lang_probs and pt_en_prob < 0.12 and len(text.split()) <= 3:
            return f"non_pt_en:{det_lang}", max_no_speech, min_logprob
        return "", max_no_speech, min_logprob

    def transcribe_wav(self, wav_bytes: bytes) -> dict:
        """Transcribe WAV with dynamic screen vocabulary prompt + verbose_json quality metrics."""
        raw, stt_ms = self._post_inference(wav_bytes)
        if raw is None:
            # whisper.cpp server with --vad + verbose_json returns HTTP 500 when Silero VAD
            # finds zero speech segments (lang_id is null). Treat cleanly as VAD silence!
            return {
                "text": "",
                "raw_text": "",
                "stt_ms": stt_ms,
                "lang": "none",
                "no_speech_prob": 1.0,
                "avg_logprob": 0.0,
                "rejected": "vad_no_speech",
            }

        text = str(raw.get("text", "")).strip()
        text = re.sub(r"\[[^\]]*\]|\([^)]*\)|♪[^♪]*♪", "", text).strip()
        text = re.sub(r"\s+", " ", text)

        segments = raw.get("segments") or []
        lang_probs = raw.get("language_probabilities") or {}
        det_lang = str(raw.get("detected_language") or self.lang)
        rejected_reason, max_no_speech, min_logprob = self._classify_rejection(
            text, segments, lang_probs, det_lang
        )
        return {
            "text": "" if rejected_reason else text,
            "raw_text": text,
            "stt_ms": stt_ms,
            "lang": det_lang,
            "no_speech_prob": round(max_no_speech, 3),
            "avg_logprob": round(min_logprob, 3),
            "rejected": rejected_reason,
        }


@dataclass(frozen=True)
class VoiceConfig:
    always_awake: bool = True
    display: str | None = None
    speed: float | None = None
    model_path: Path | None = None
    lang: str = "auto"
    verbose: bool = False


@dataclass(frozen=True)
class UtteranceMeta:
    partial: bool = False
    stt_ms: float = 0.0
    utterance_id: int = 0
    lang: str = "auto"
    stt_confidence: float = 1.0


@dataclass
class _CaptureState:
    noise_floor: float = 0.004
    in_speech: bool = False
    preroll: collections.deque[bytes] = field(default_factory=lambda: collections.deque(maxlen=2))
    speech_buf: bytearray = field(default_factory=bytearray)
    silence_frames: int = 0
    speech_frames: int = 0
    current_uid: int = 0
    last_partial_t: float = 0.0
    last_disk_t: float = 0.0


HANGING_WORD_RE = re.compile(
    r"\b(?:and|in|into|on|for|to|of|with|type|search|the|my|a|an|e|no|na|em|para|pro|pra|com|de|do|da|o)$"
)


def _extract_action_label(reply: dict) -> str:
    plan = reply.get("plan") or {}
    for candidate in (reply.get("summary"), reply.get("matched_reflex"), plan.get("reason")):
        if candidate:
            return str(candidate)
    return "executado"


class VoiceDive:
    """Async Skydive-style voice controller with non-blocking capture, STT, and execution."""

    def __init__(self, config: VoiceConfig | None = None) -> None:
        cfg = config or VoiceConfig()
        model_path = cfg.model_path or DEFAULT_MODEL
        self.always_awake = cfg.always_awake
        self.display = cfg.display
        self.speed = cfg.speed
        self.verbose = cfg.verbose
        self.stt = WhisperServerClient(model_path=model_path, lang=cfg.lang)
        self.ledger = Ledger()
        self.ui = UiBroadcaster()
        self.lalia = LaliaWatcher()
        self.awake_until = float("inf") if cfg.always_awake else 0.0
        self.waiting_confirmation = False
        self.stop_event = threading.Event()
        self.state = "awake" if cfg.always_awake else "asleep"

        # Decoupled worker queues so mic capture NEVER blocks on STT or execution.
        self._stt_q: queue.Queue[tuple[int, bytes, bool]] = queue.Queue(maxsize=4)
        self._exec_q: queue.Queue[tuple[int, dict]] = queue.Queue(maxsize=4)
        self._utt_seq = 0
        self._last_interrupt_t = 0.0
        self._last_accepted_cmd_t = 0.0
        self._last_warm_t = float("-inf")

        # Live UI snapshot state
        self.audio_level = 0.0
        self.hearing = False
        self.working = False
        self.working_status = ""
        self.transcript = ""
        self._partial_preview = ""
        self.last_action = ""
        self.action_ok: bool | None = None
        self.action_until = 0.0
        self.tier = ""
        self.stt_ms = 0
        self.pending_text = ""

    def _is_muted(self) -> bool:
        return MUTED_FLAG.exists()

    @staticmethod
    def _read_live_step() -> str:
        try:
            if STEP_FILE.exists() and (time.time() - STEP_FILE.stat().st_mtime) < 15.0:
                data = json.loads(STEP_FILE.read_text(encoding="utf-8"))
                if data.get("active") and data.get("text"):
                    return str(data["text"]).strip()
        except Exception:
            pass
        return ""

    def _effective_phase(self) -> str:
        if self._is_muted():
            return "muted"
        if self.lalia.is_yielding():
            return "paused_lalia"
        if self.waiting_confirmation:
            if CONFIRM_DONE_FLAG.exists():
                try:
                    CONFIRM_DONE_FLAG.unlink(missing_ok=True)
                except OSError:
                    pass
                self.waiting_confirmation = False
                self.pending_text = ""
                self.last_action = ""
            else:
                return "confirming"
        if self.hearing:
            return "hearing"
        if self.working:
            return "thinking"
        if time.monotonic() < self.action_until and self.last_action:
            return "acting"
        if self.always_awake or time.monotonic() <= self.awake_until:
            return "awake"
        return "asleep"

    def _snapshot(self, *, running: bool = True, event: str = "frame", extra: dict | None = None, include_partial: bool = False) -> dict:
        phase = self._effective_phase() if running else "off"
        muted = self._is_muted()
        paused = muted or self.lalia.is_yielding()
        shown_tx = self._partial_preview if (include_partial and self._partial_preview) else self.transcript
        shown_action = (self._read_live_step() or self.working_status or "Pensando...") if phase == "thinking" else self.last_action
        payload = {
            "ok": True,
            "ts": round(time.time(), 3),
            "event": event,
            "running": running,
            "handsRunning": HANDS_SOCK.exists(),
            "alwaysAwake": self.always_awake,
            "waiting_confirmation": self.waiting_confirmation,
            "state": phase,
            "phase": phase,
            "level": self.audio_level if not paused else 0.0,
            "hearing": self.hearing and not paused,
            "laliaPaused": self.lalia.is_yielding(),
            "muted": muted,
            "transcript": _clean_text(shown_tx, 90),
            "lastAction": _clean_text(shown_action, 64),
            "actionOk": None if phase == "thinking" else self.action_ok,
            "tier": _clean_text(self.tier, 20),
            "sttMs": int(round(self.stt_ms)),
            "stt_ms": int(round(self.stt_ms)),
            "pendingText": _clean_text(self.pending_text, 64),
        }
        if extra:
            payload.update(extra)
        return payload

    def _emit_ui(self, *, write_disk: bool = False, log: bool = False, running: bool = True, event: str = "frame", extra: dict | None = None) -> None:
        # Live socket stream may show in-flight partial preview; disk state JSON NEVER persists unclassified partials.
        snap_live = self._snapshot(running=running, event=event, extra=extra, include_partial=True)
        self.ui.publish(snap_live)
        if write_disk:
            snap_disk = self._snapshot(running=running, event=event, extra=extra, include_partial=False)
            write_state(snap_disk)
        if log and self.verbose:
            print(json.dumps(snap_live, ensure_ascii=False), flush=True)

    def _fire_instant_interrupt(self, uid: int, raw_text: str) -> None:
        now = time.monotonic()
        if now - self._last_interrupt_t < 0.6:
            return
        self._last_interrupt_t = now
        # Drain any queued future utterances immediately.
        while True:
            try:
                self._exec_q.get_nowait()
            except queue.Empty:
                break
        try:
            hands_rpc({"cmd": "abort", "utterance_id": uid}, timeout=2.0)
        except Exception:
            pass
        self.waiting_confirmation = False
        self.working = False
        self.working_status = ""
        self.pending_text = ""
        self.last_action = "interrompido"
        self.action_ok = True
        self.action_until = time.monotonic() + 2.2
        self.transcript = raw_text
        self._emit_ui(write_disk=True, log=True, event="barge_in")

    def _build_do_request(
        self, cmd_text: str, addressed: bool, now: float, meta: UtteranceMeta
    ) -> dict:
        recent_age = round(now - self._last_accepted_cmd_t, 2) if self._last_accepted_cmd_t else 999.0
        req: dict = {
            "cmd": "do",
            "text": cmd_text,
            "partial": False,
            "utterance_id": meta.utterance_id,
            "addressed": addressed,
            "recent_cmd_age_s": recent_age,
            "lang": meta.lang,
            "stt_confidence": meta.stt_confidence,
        }
        if self.display:
            req["display"] = self.display
        if self.speed is not None:
            req["speed"] = self.speed
        return req

    def _apply_reply_state(self, reply: dict, done_t: float) -> None:
        self.tier = str(reply.get("tier") or "")
        self.action_ok = bool(reply.get("ok"))
        if reply.get("sleep"):
            self.awake_until = 0.0
            self.state = "asleep"
            self.waiting_confirmation = False
            self.pending_text = ""
            self.last_action = "em espera"
            self.action_until = done_t + 2.2
            return
        if reply.get("needs_confirmation"):
            self.waiting_confirmation = True
            self.state = "confirming"
            self.awake_until = done_t + 30.0
            pending = reply.get("pending", {})
            self.pending_text = f"{pending.get('action', '')} {pending.get('target', '')}".strip()
            self.last_action = f"confirmar: {self.pending_text}"
            notify("Confirmar ação?", f"{self.pending_text} — diga 'confirma' ou clique no overlay")
            return
        if reply.get("clarify"):
            self.waiting_confirmation = False
            self.pending_text = ""
            self._last_accepted_cmd_t = done_t
            self.state = "awake"
            self.action_ok = False
            opts = reply.get("candidates") or []
            short_opts = " · ".join(f"{i+1}:{c.get('label', '')[:16]}" for i, c in enumerate(opts[:3]))
            self.last_action = short_opts or "qual deles?"
            self.action_until = done_t + 6.0
            return
        self._apply_standard_reply(reply, done_t)

    def _apply_standard_reply(self, reply: dict, done_t: float) -> None:
        self.waiting_confirmation = False
        self.pending_text = ""
        self.awake_until = float("inf") if self.always_awake else (done_t + EXCHANGE_WINDOW_S)
        self.state = "awake"
        if reply.get("ok"):
            self._last_accepted_cmd_t = done_t
            if reply.get("verified") is False:
                self.action_ok = False
            self.last_action = _extract_action_label(reply)
        else:
            err = str(reply.get("error") or "").strip()
            self.last_action = err[:44] if err else "não encontrado na tela"
        self.action_until = done_t + 3.6

    def _handle_chatter_reply(self, cmd_text: str, meta: UtteranceMeta, reply: dict, done_t: float) -> dict:
        self.tier = str(reply.get("tier") or "")
        self.waiting_confirmation = False
        self.pending_text = ""
        self.awake_until = float("inf") if self.always_awake else (done_t + EXCHANGE_WINDOW_S)
        self.state = "awake"
        self.transcript = ""
        self.last_action = ""
        self.action_ok = None
        self.action_until = 0.0
        # Privacy: scrub background room chatter from state file, stdout logs, and daily ledger.
        self.ledger.append("chatter.ignored", chars=len(cmd_text), stt_ms=meta.stt_ms, tier=self.tier)
        self._emit_ui(write_disk=True, log=False, event="chatter_ignored")
        return reply

    def _record_turn_outcome(
        self, cmd_text: str, addressed: bool, meta: UtteranceMeta, reply: dict
    ) -> None:
        self._partial_preview = ""
        log_fields: dict = {
            "utterance_id": meta.utterance_id,
            "lang": meta.lang,
            "stt_ms": meta.stt_ms,
            "tier": reply.get("tier"),
            "route_ms": reply.get("route_ms"),
            "act_ms": reply.get("act_ms"),
            "ok": bool(reply.get("ok")),
            "verified": reply.get("verified"),
        }
        keep_tx = any((addressed, reply.get("ok"), reply.get("needs_confirmation"), reply.get("clarify")))
        if keep_tx:
            log_fields["transcript"] = cmd_text[:140]
        else:
            self.transcript = ""
            log_fields["chars"] = len(cmd_text)
        self.ledger.append("voice.turn", **log_fields)
        self._emit_ui(write_disk=True, log=keep_tx, event="turn", extra={"reply": reply})

    def dispatch_text(self, text: str, *, meta: UtteranceMeta | None = None) -> dict:
        m = meta or UtteranceMeta()
        text = text.strip()
        if not text:
            return {"ok": True, "ignored": "empty"}

        self.transcript = text
        self.stt_ms = m.stt_ms
        addressed, cleaned = strip_wake_word(text)
        now = time.monotonic()

        low_clean = fold(cleaned if addressed else text).lower().strip(" .,!?;:")
        if low_clean in INTERRUPT_WORDS:
            self._fire_instant_interrupt(m.utterance_id, text)
            return {"ok": True, "aborted": True, "tier": "barge_in"}

        if m.partial:
            self._emit_ui(event="partial")
            return {"ok": True, "tier": "partial_preview"}

        awake = self.always_awake or (now <= self.awake_until) or self.waiting_confirmation
        if not awake and not addressed:
            self.transcript = ""
            self.ledger.append("room_talk.ignored", chars=len(text), stt_ms=m.stt_ms)
            self._emit_ui(write_disk=True, log=False, event="ignored")
            return {"ok": True, "ignored": "not_awake"}

        if addressed and not cleaned:
            self.awake_until = float("inf") if self.always_awake else (now + EXCHANGE_WINDOW_S)
            self.state = "awake"
            self.last_action = "ouvindo"
            self.action_ok = True
            self.action_until = now + 2.0
            play_earcon("wake")
            self._emit_ui(write_disk=True, log=True, event="wake")
            return {"ok": True, "wake": True}

        cmd_text = cleaned if addressed else text
        self.working = True
        self.working_status = "Pensando..."
        self.transcript = cmd_text
        self.action_ok = None
        self._emit_ui(write_disk=False, event="thinking")

        req = self._build_do_request(cmd_text, addressed, now, m)
        try:
            reply = hands_rpc(req, timeout=38.0)
        finally:
            self.working = False
            self.working_status = ""

        done_t = time.monotonic()
        if reply.get("ignored") == "chatter":
            return self._handle_chatter_reply(cmd_text, m, reply, done_t)

        self._apply_reply_state(reply, done_t)
        self._record_turn_outcome(cmd_text, addressed, m, reply)
        return reply

    def _handle_stt_empty(self, res: dict, is_partial: bool) -> None:
        if is_partial:
            return
        self._partial_preview = ""
        if self._exec_q.empty():
            self.working = False
            self.working_status = ""
        if res.get("rejected"):
            self.ledger.append("stt.rejected", reason=res["rejected"], stt_ms=res["stt_ms"])
        self._emit_ui(write_disk=False, event="stt_empty")

    def _try_live_steer(self, steer_txt: str) -> bool:
        if not self.working or parse_steering_cue(steer_txt) is None:
            return False
        try:
            steer_rep = hands_rpc({"cmd": "steer", "text": steer_txt}, timeout=1.2)
            if steer_rep.get("applied_live"):
                self.transcript = steer_txt
                self.working_status = "Ajustando rota..."
                self._emit_ui(write_disk=False, event="steer")
                return True
        except Exception:
            pass
        return False

    def _enqueue_exec(self, uid: int, res: dict) -> None:
        try:
            self._exec_q.put_nowait((uid, res))
        except queue.Full:
            try:
                self._exec_q.get_nowait()
            except queue.Empty:
                pass
            self._exec_q.put_nowait((uid, res))

    def _process_stt_item(self, uid: int, wav: bytes, is_partial: bool) -> None:
        try:
            res = self.stt.transcribe_wav(wav)
        except Exception as exc:
            self.ledger.append("stt.error", error=str(exc))
            return
        text = res["text"]
        if not text:
            self._handle_stt_empty(res, is_partial)
            return
        addressed, cleaned = strip_wake_word(text)
        active_text = cleaned if addressed else text
        if addressed:
            self._warm_planner(time.monotonic())
        if fold(active_text).lower().strip(" .,!?;:") in INTERRUPT_WORDS:
            self._partial_preview = ""
            self._fire_instant_interrupt(uid, text)
            return
        if is_partial:
            self._partial_preview = text
            self.stt_ms = res["stt_ms"]
            self._emit_ui(write_disk=False, event="partial")
            return
        if self._try_live_steer(active_text):
            return
        self._enqueue_exec(uid, res)

    def _stt_worker(self) -> None:
        while not self.stop_event.is_set():
            try:
                uid, wav, is_partial = self._stt_q.get(timeout=0.25)
            except queue.Empty:
                continue
            if self._is_muted() or self.lalia.is_yielding():
                continue
            self._process_stt_item(uid, wav, is_partial)

    def _exec_worker(self) -> None:
        while not self.stop_event.is_set():
            try:
                uid, res = self._exec_q.get(timeout=0.25)
            except queue.Empty:
                continue
            if self._is_muted() or self.lalia.is_yielding():
                continue
            try:
                conf = max(0.0, min(1.0, 1.0 - float(res.get("no_speech_prob", 0.0))))
                self.dispatch_text(
                    res["text"],
                    meta=UtteranceMeta(
                        partial=False,
                        stt_ms=float(res.get("stt_ms", 0.0)),
                        utterance_id=uid,
                        lang=str(res.get("lang", "auto")),
                        stt_confidence=conf,
                    ),
                )
            except Exception as exc:
                self.ledger.append("exec.error", utterance_id=uid, error=str(exc))

    def _enqueue_stt(self, uid: int, wav: bytes, is_partial: bool) -> None:
        try:
            self._stt_q.put_nowait((uid, wav, is_partial))
        except queue.Full:
            if is_partial:
                return
            try:
                self._stt_q.get_nowait()
            except queue.Empty:
                pass
            try:
                self._stt_q.put_nowait((uid, wav, False))
            except queue.Full:
                pass

    def _handle_paused_frame(self, st: _CaptureState) -> None:
        if st.in_speech:
            st.in_speech = False
            st.speech_buf.clear()
        self.hearing = False
        self.audio_level = 0.0
        now = time.monotonic()
        write_disk = (now - st.last_disk_t) > 0.4
        self._emit_ui(
            write_disk=write_disk,
            event="muted" if self._is_muted() else "lalia_yield",
        )
        if write_disk:
            st.last_disk_t = now

    def _warm_planner(self, now: float) -> None:
        """Boot the cloud planner off the capture thread while the user is still speaking."""
        if now - self._last_warm_t < 60.0 or not HANDS_SOCK.exists():
            return
        self._last_warm_t = now
        threading.Thread(
            target=send_socket_rpc, args=({"cmd": "warm"}, HANDS_SOCK, 5.0), daemon=True, name="brontes-warm"
        ).start()

    def _handle_speech_frame(self, st: _CaptureState, frame: bytes) -> None:
        if not st.in_speech:
            st.in_speech = True
            self.hearing = True
            self._utt_seq += 1
            st.current_uid = self._utt_seq
            st.speech_buf.clear()
            for pre in st.preroll:
                st.speech_buf.extend(pre)
            st.silence_frames = 0
            st.speech_frames = 0
            st.last_partial_t = time.monotonic()
            if self.always_awake or st.last_partial_t <= self.awake_until:
                self._warm_planner(st.last_partial_t)
        st.speech_buf.extend(frame)
        st.speech_frames += 1
        st.silence_frames = 0

        now = time.monotonic()
        if st.speech_frames >= 3 and now - st.last_partial_t >= 0.36:
            st.last_partial_t = now
            self._enqueue_stt(st.current_uid, pcm_to_wav_bytes(bytes(st.speech_buf)), True)

    def _finalize_utterance(self, st: _CaptureState) -> None:
        st.in_speech = False
        self.hearing = False
        if st.speech_frames >= 2:
            self.working = True
            self.working_status = "Entendendo..."
            if self._partial_preview:
                self.transcript = self._partial_preview
            trim_bytes = max(0, st.silence_frames - 1) * FRAME_BYTES
            has_trim = trim_bytes > 0 and len(st.speech_buf) > trim_bytes + FRAME_BYTES
            trimmed_pcm = bytes(st.speech_buf[:-trim_bytes]) if has_trim else bytes(st.speech_buf)
            self._enqueue_stt(st.current_uid, pcm_to_wav_bytes(trimmed_pcm), False)
        st.speech_buf.clear()

    def _handle_silence_frame(self, st: _CaptureState, frame: bytes, rms: float) -> None:
        st.preroll.append(frame)
        if not st.in_speech:
            st.noise_floor = 0.96 * st.noise_floor + 0.04 * min(rms, 0.02)
            return
        st.speech_buf.extend(frame)
        st.silence_frames += 1
        part_low = fold(self._partial_preview or "").lower().strip(" .,!?;:")
        eos_frames = 8 if (part_low and HANGING_WORD_RE.search(part_low)) else 4
        if st.silence_frames >= eos_frames:
            self._finalize_utterance(st)

    def _process_audio_frame(self, st: _CaptureState, frame: bytes) -> None:
        if self._is_muted() or self.lalia.is_yielding():
            self._handle_paused_frame(st)
            return
        rms = frame_rms(frame)
        self.audio_level = rms_to_ui_level(rms)
        threshold = max(0.010, st.noise_floor * 2.8)
        if rms >= threshold:
            self._handle_speech_frame(st, frame)
        else:
            self._handle_silence_frame(st, frame, rms)
        now = time.monotonic()
        write_disk = (now - st.last_disk_t) >= 0.6
        if write_disk:
            st.last_disk_t = now
        self._emit_ui(write_disk=write_disk, event="frame")

    def run_mic_loop(self) -> None:
        self.ui.start()
        self.lalia.start()
        self._emit_ui(write_disk=True, event="starting")
        self.stt.ensure_started()
        play_earcon("wake" if self.always_awake else "heard")
        self._emit_ui(
            write_disk=True,
            log=True,
            event="started",
            extra={"model": self.stt.model_path.name, "vad": VAD_MODEL.exists(), "lang": self.stt.lang},
        )

        threading.Thread(target=self._stt_worker, daemon=True, name="brontes-stt").start()
        threading.Thread(target=self._exec_worker, daemon=True, name="brontes-exec").start()

        rec = sp.Popen(
            ["pw-record", "--raw", "--rate", str(SAMPLE_RATE), "--channels", "1", "--format", "s16", "-"],
            stdout=sp.PIPE,
            stderr=sp.DEVNULL,
        )
        assert rec.stdout is not None
        st = _CaptureState()

        def _stop(_sig, _frame):
            self.stop_event.set()
            try:
                rec.terminate()
            except Exception:
                pass

        signal.signal(signal.SIGINT, _stop)
        signal.signal(signal.SIGTERM, _stop)

        try:
            while not self.stop_event.is_set():
                frame = rec.stdout.read(FRAME_BYTES)
                if not frame or len(frame) < FRAME_BYTES:
                    break
                self._process_audio_frame(st, frame)
        finally:
            try:
                rec.terminate()
            except Exception:
                pass
            self.lalia.stop()
            self._emit_ui(write_disk=True, running=False, event="stopped")
            self.ui.stop()
            self.stt.stop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="brontes-dive")
    parser.add_argument("--wake-word", action="store_true", help="Require wake word 'Brontes'")
    parser.add_argument("--always-awake", action="store_true", help="Listen directly without wake word")
    parser.add_argument("--display", default=None, help="Target X11 display (default: Wayland)")
    parser.add_argument("--speed", type=float, default=None, help="Pointer speed multiplier")
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    parser.add_argument("--lang", default="auto")
    parser.add_argument("--once-text", default=None, help="Dispatch one text utterance and exit")
    parser.add_argument("--once-wav", type=Path, default=None, help="Transcribe one WAV file and dispatch")
    args = parser.parse_args(argv)

    always_awake = True if args.always_awake else (False if args.wake_word else _read_mode_default())
    dive = VoiceDive(
        VoiceConfig(
            always_awake=always_awake,
            display=args.display,
            speed=args.speed,
            model_path=args.model,
            lang=args.lang,
            verbose=True,
        )
    )
    if args.once_text:
        reply = dive.dispatch_text(args.once_text, meta=UtteranceMeta(partial=False))
        print(json.dumps(reply, ensure_ascii=False, indent=2))
        return 0 if reply.get("ok") else 1
    if args.once_wav:
        res = dive.stt.transcribe_wav(args.once_wav.read_bytes())
        reply = dive.dispatch_text(
            res["text"],
            meta=UtteranceMeta(partial=False, stt_ms=res["stt_ms"], lang=res["lang"]),
        )
        print(json.dumps({"stt": res, "reply": reply}, ensure_ascii=False, indent=2))
        return 0 if reply.get("ok") else 1

    dive.run_mic_loop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
