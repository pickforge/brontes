"""Quiet, assertive, zero-spam earcons for Brontes Dive.

Design rules:
- At most ONE crisp, warm, low-volume cue per completed user turn.
- Intermediate sub-steps ('working', 'step') are silent no-ops; visual status lives on the overlay.
- Global thread-safe cooldown prevents accidental double chimes.
- Versioned cache directory ensures regenerated softer WAVs replace any older loud files.
"""

from __future__ import annotations

import math
import os
import struct
import subprocess as sp
import threading
import time
import wave
from pathlib import Path

SAMPLE_RATE = 24000
SOUND_DIR = (
    Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / "brontes-dive-earcons-v2"
)

# Warm, lower-pitched D-major pentatonic palette (no shrill high bells).
NOTES = {
    "A3": 220.00,
    "D4": 293.66,
    "E4": 329.63,
    "Fs4": 369.99,
    "A4": 440.00,
    "D5": 587.33,
    "E5": 659.25,
}

# Silent no-op cues kept in API for backwards compatibility (never spam audio on sub-steps).
SILENT_CUES = frozenset({"working", "step", "heard"})

CUES: dict[str, list[tuple[str, float, float]]] = {
    # (note, start_sec, dur_sec) — short, decisive tactile wood/marimba pulses
    "wake": [("D5", 0.0, 0.065)],
    "act": [("A4", 0.0, 0.045), ("D5", 0.036, 0.065)],
    "confirm": [("E4", 0.0, 0.06), ("A4", 0.055, 0.08)],
    "stop": [("E5", 0.0, 0.045), ("A4", 0.04, 0.075)],
    "sleep": [("D5", 0.0, 0.055), ("A4", 0.045, 0.08)],
    "error": [("A4", 0.0, 0.055), ("D4", 0.048, 0.095)],
}

PRIORITY_CUES = frozenset({"stop", "error", "confirm"})

_LOCK = threading.Lock()
_LAST_PLAY_T = 0.0
_PLAY_COUNT = 0
_PLAY_HISTORY: list[tuple[float, str]] = []


def get_play_count() -> int:
    with _LOCK:
        return _PLAY_COUNT


def get_play_history() -> list[str]:
    with _LOCK:
        return [cue for _, cue in _PLAY_HISTORY]


def reset_play_count() -> None:
    global _PLAY_COUNT, _LAST_PLAY_T
    with _LOCK:
        _PLAY_COUNT = 0
        _LAST_PLAY_T = 0.0
        _PLAY_HISTORY.clear()


def _synth_wav(path: Path, notes: list[tuple[str, float, float]], gain: float = 0.15) -> None:
    total_s = max(start + dur for _, start, dur in notes) + 0.03
    n_samples = int(SAMPLE_RATE * total_s)
    buf = [0.0] * n_samples
    for note_name, start_s, dur_s in notes:
        freq = NOTES[note_name]
        i0 = int(start_s * SAMPLE_RATE)
        length = int(dur_s * SAMPLE_RATE)
        for k in range(length):
            idx = i0 + k
            if idx >= n_samples:
                break
            t = k / SAMPLE_RATE
            attack = min(1.0, t / 0.006)
            decay = math.exp(-t * 16.0)
            # Soft muted wood-tick timbre (mostly fundamental, very gentle 2nd harmonic).
            val = (
                math.sin(2.0 * math.pi * freq * t)
                + 0.10 * math.sin(2.0 * math.pi * (2.0 * freq) * t)
            )
            buf[idx] += val * attack * decay * gain

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        frames = bytearray()
        for sample in buf:
            clamped = max(-0.95, min(0.95, sample))
            frames.extend(struct.pack("<h", int(clamped * 32767)))
        wf.writeframes(bytes(frames))


def ensure_cues() -> Path:
    SOUND_DIR.mkdir(parents=True, exist_ok=True)
    for name, spec in CUES.items():
        target = SOUND_DIR / f"{name}.wav"
        if not target.exists():
            _synth_wav(target, spec)
    return SOUND_DIR


def play(cue: str) -> bool:
    """Play an assertive, low-volume earcon with cooldown. Returns True if actually played."""
    global _LAST_PLAY_T, _PLAY_COUNT
    if cue in SILENT_CUES or cue not in CUES:
        return False

    now = time.monotonic()
    min_gap = 0.25 if cue in PRIORITY_CUES else 0.75
    with _LOCK:
        if (now - _LAST_PLAY_T) < min_gap:
            return False
        _LAST_PLAY_T = now
        _PLAY_COUNT += 1
        _PLAY_HISTORY.append((now, cue))
        if len(_PLAY_HISTORY) > 64:
            del _PLAY_HISTORY[:-64]

    log_path = os.getenv("BRONTES_EARCON_LOG")
    if log_path:
        try:
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(f"{cue}\n")
        except OSError:
            pass

    if os.getenv("BRONTES_DIVE_MUTE_EARCONS") == "1":
        return True
    try:
        ensure_cues()
        path = SOUND_DIR / f"{cue}.wav"
        vol = os.getenv("BRONTES_DIVE_EARCON_VOLUME", "0.30")
        sp.Popen(
            ["pw-play", "--volume", vol, str(path)],
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
        )
        return True
    except Exception:
        return False
