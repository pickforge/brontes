#!/usr/bin/env python3
"""Chromium/Helium Native Messaging stdio <-> Brontes Dive Unix socket bridge."""

from __future__ import annotations

import json
import os
import socket
import struct
import sys
import threading
import time
from pathlib import Path

SOCK_PATH = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "brontes-browser.sock"

_stdout_lock = threading.Lock()
_sock_lock = threading.Lock()
_sock: socket.socket | None = None
_stop = threading.Event()


def write_native(msg: dict) -> None:
    raw = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    with _stdout_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(raw)))
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()


def read_native() -> dict | None:
    hdr = sys.stdin.buffer.read(4)
    if not hdr or len(hdr) < 4:
        return None
    length = struct.unpack("<I", hdr)[0]
    if length == 0 or length > 4_000_000:
        return None
    data = sys.stdin.buffer.read(length)
    if not data or len(data) < length:
        return None
    return json.loads(data.decode("utf-8"))


def _connect_and_stream() -> None:
    global _sock
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(str(SOCK_PATH))
        with _sock_lock:
            _sock = s
        s.sendall((json.dumps({"type": "hello", "via": "native_host"}) + "\n").encode("utf-8"))
        write_native({"type": "rpc", "reqId": "resync", "cmd": "resync"})
        _sock_reader(s)
    except OSError:
        time.sleep(1.0)


def _connect_loop() -> None:
    while not _stop.is_set():
        if _sock is not None:
            time.sleep(0.5)
            continue
        if not SOCK_PATH.exists():
            time.sleep(1.0)
            continue
        _connect_and_stream()


def _sock_reader(s: socket.socket) -> None:
    global _sock
    buf = b""
    try:
        while not _stop.is_set():
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    write_native(msg)
                except Exception:
                    pass
    except OSError:
        pass
    finally:
        with _sock_lock:
            if _sock is s:
                _sock = None
        try:
            s.close()
        except OSError:
            pass


def main() -> int:
    threading.Thread(target=_connect_loop, daemon=True).start()
    try:
        while not _stop.is_set():
            msg = read_native()
            if msg is None:
                break
            raw = (json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8")
            with _sock_lock:
                s = _sock
            if s is not None:
                try:
                    s.sendall(raw)
                except OSError:
                    pass
    finally:
        _stop.set()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
