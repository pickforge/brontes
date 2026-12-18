# pickforge-viewer

`pickforge-viewer` displays one Pickforge lab session in a native Linux window. It reads
the session's Xvfb display directly over MIT-SHM and DAMAGE, requiring no VNC server,
bridge, or browser. Once the host grants control, it forwards pointer and keyboard input
over XTEST. During control, **Paste** types UTF-8 text from the host clipboard into the
session, and text copied in the session reaches the host clipboard; see
[`PROTOCOL.md`](PROTOCOL.md) for limits.

A viewer host launches the binary and communicates over stdio under the contract in
[`PROTOCOL.md`](PROTOCOL.md). Run `pickforge-viewer --version` to print the version, or
`pickforge-viewer --self-test` for display-free checks.

Rendering uses `winit` and `softbuffer` on the CPU (no GPU). Capture and scaling modules
contain no window code and test against a bare Xvfb. On Linux,
`cargo test -p pickforge-brontes-viewer` launches Xvfb on random free displays between
10000 and 50000, and window tests open on a second Xvfb rather than the host desktop. Tests
skip if Xvfb is absent unless `PICKFORGE_REQUIRE_XVFB=1` is set. Set
`PICKFORGE_VIEWER_SCREENSHOTS=<dir>` to save PNG captures of the viewer window.

The binary embeds Geist Medium and Geist Mono Medium (`assets/OFL.txt`) and GFS Didot
(`src/ui/OFL-Didot.txt`), all under SIL OFL 1.1. Characters absent from Geist (such as CJK
or Arabic) fall back to the first matching host font, scanned lazily on first use. Colors
follow the Pickforge design tokens.
