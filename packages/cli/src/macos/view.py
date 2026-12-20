"""Map a single authenticated Mac display into a managed Brontes desktop."""

import shlex
import signal
import struct
import subprocess
import sys
import threading
from pathlib import Path

import gi
gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk

KEYS = {
    "Return": 36, "KP_Enter": 76, "Tab": 48, "ISO_Left_Tab": 48, "BackSpace": 51, "Escape": 53,
    "Left": 123, "Right": 124, "Down": 125, "Up": 126, "Home": 115, "End": 119,
    "Page_Up": 116, "Page_Down": 121, "Delete": 117, "space": 49,
}
CODES = dict(zip("asdfhgzxcv", range(10)))
CODES.update(dict(zip("bqweryt123465=97-80]ou[ip", range(11, 36))))
CODES[chr(96)] = 50
SHIFTED = dict(zip('!@#$%^&*()_+{}|:"<>?~', "1234567890-=[]\\;',./" + chr(96)))
CODES.update(dict(zip("lj'k;\\,/nm.", range(37, 48))))
SHIFT, CONTROL, OPTION, COMMAND = 1 << 17, 1 << 18, 1 << 19, 1 << 20

def flags(state):
    masks = Gdk.ModifierType
    return sum(bit for mask, bit in [(masks.SHIFT_MASK, SHIFT), (masks.CONTROL_MASK, COMMAND),
                                     (masks.MOD1_MASK, OPTION), (masks.SUPER_MASK, CONTROL)] if state & mask)

class View:
    def __init__(self):
        source = Path(__file__).with_name("display.swift").read_text()
        self.remote = subprocess.Popen([*sys.argv[1:], "exec /usr/bin/swift -e " + shlex.quote(source)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.win = Gtk.Window(title="Brontes Mac")
        self.win.set_decorated(False)
        monitor = Gdk.Display.get_default().get_monitor(0).get_geometry()
        self.win.set_default_size(monitor.width, monitor.height)
        self.win.fullscreen()
        self.win.add_events(Gdk.EventMask.ALL_EVENTS_MASK)
        self.win.connect("destroy", lambda *_: Gtk.main_quit())
        self.win.connect("key-press-event", self.key)
        for event in ("motion-notify", "button-press", "button-release", "scroll"):
            self.win.connect(event + "-event", self.pointer)
        self.win.connect_after("draw", self.draw)
        self.frame = None
        self.button = 0
        self.clicks = 1
        self.pending = False

    def send(self, op, a, b, c, state):
        try:
            self.remote.stdin.write(f"{op} {a} {b} {c} {flags(state)}\n".encode())
            self.remote.stdin.flush()
        except BrokenPipeError:
            Gtk.main_quit()
        return True

    def key(self, _win, event):
        name = Gdk.keyval_name(event.keyval)
        char = Gdk.keyval_to_unicode(event.keyval)
        code = KEYS.get(name)
        state = event.state
        # Simulator forwards hardware codes. Unicode events alone arrive as key 0 (A).
        if char and code is None:
            letter = chr(char)
            if letter in SHIFTED or letter.isupper():
                state |= Gdk.ModifierType.SHIFT_MASK
            code = CODES.get(SHIFTED.get(letter, letter.lower()))
        if code is not None:
            self.send("key", code, 1, 0, state)
            return self.send("key", code, 0, 0, state)
        if char >= 32:
            return self.send("text", char, 0, 0, event.state)
        return True

    def geometry(self):
        w, h = self.win.get_size()
        scale = min(w / self.frame.get_width(), h / self.frame.get_height())
        width, height = self.frame.get_width() * scale, self.frame.get_height() * scale
        return (w - width) / 2, (h - height) / 2, width, height, scale

    def pointer(self, _win, event):
        if not self.frame:
            return True
        ox, oy, w, h, _ = self.geometry()
        x, y = (event.x - ox) / w, (event.y - oy) / h
        if not self.button and not (0 <= x < 1 and 0 <= y < 1):
            return True
        kind = Gdk.EventType
        if event.type == kind.SCROLL:
            if event.direction == Gdk.ScrollDirection.SMOOTH:
                _, dx, dy = event.get_scroll_deltas()
                return self.send("wheel", round(-3 * dy), round(-3 * dx), 0, event.state)
            return self.send("wheel", {0: 3, 1: -3}.get(event.direction, 0),
                             {2: 3, 3: -3}.get(event.direction, 0), 0, event.state)
        if event.type == kind.BUTTON_PRESS and event.button in (1, 3):
            self.button = event.button
            self.clicks = 1 + int(event.time - getattr(self, "last", -1000) < 350)
            self.last = event.time
            op = self.button
        elif event.type == kind.BUTTON_RELEASE and self.button == event.button:
            op, self.button = self.button + 1, 0
        elif event.type == kind.MOTION_NOTIFY:
            op = {0: 5, 1: 6, 3: 7}[self.button]
        else:
            return True
        coord = lambda v: max(0, min(65535, int(v * 65536)))
        return self.send(op, coord(x), coord(y), self.clicks if op < 5 else 0, event.state)

    def draw(self, _win, context):
        context.set_source_rgb(0, 0, 0)
        context.paint()
        if self.frame:
            x, y, _, _, scale = self.geometry()
            context.translate(x, y)
            context.scale(scale, scale)
            Gdk.cairo_set_source_pixbuf(context, self.frame, 0, 0)
            context.paint()
        return True

    def present(self, data):
        self.pending = False
        loader = GdkPixbuf.PixbufLoader.new_with_type("jpeg")
        loader.connect("size-prepared", lambda obj, w, h: obj.set_size(1, 1) if w*h > 8388608 else None)
        try:
            loader.write(data)
            loader.close()
        except GLib.Error:
            Gtk.main_quit()
            return False
        self.frame = loader.get_pixbuf()
        if not self.win.get_visible():
            self.win.show_all()
            self.win.get_window().focus(Gdk.CURRENT_TIME)
        self.win.queue_draw()
        return False

    def receive(self):
        try:
            remaining = 8192
            while remaining > 0:
                line = self.remote.stdout.readline(remaining)
                if not line:
                    return
                if line == b"__BRONTES_MAC_STREAM_V1__\n":
                    break
                remaining -= len(line)
            else:
                return
            while True:
                header = self.remote.stdout.read(4)
                if len(header) != 4:
                    print("Mac stream closed", flush=True)
                    return
                size, = struct.unpack(">I", header)
                if not 0 < size <= 8388608:
                    print("Invalid Mac frame size", size, flush=True)
                    return
                data = self.remote.stdout.read(size)
                if len(data) != size:
                    print("Truncated Mac frame", flush=True)
                    return
                if not self.pending:
                    self.pending = True
                    GLib.idle_add(self.present, data)
        finally:
            GLib.idle_add(Gtk.main_quit)

    def run(self):
        for sig in (signal.SIGTERM, signal.SIGINT):
            GLib.unix_signal_add(GLib.PRIORITY_HIGH, sig, Gtk.main_quit)
        threading.Thread(target=self.receive, daemon=True).start()
        try:
            Gtk.main()
        finally:
            try:
                self.remote.stdin.close()
            except BrokenPipeError:
                pass
            self.remote.terminate()
            try:
                self.remote.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.remote.kill()
                self.remote.wait()

if __name__ == "__main__":
    View().run()
