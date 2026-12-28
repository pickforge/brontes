# pickforge-viewer host protocol

`pickforge-viewer` renders one lab session in a native Linux window. A TypeScript viewer
host spawns it as a child process and communicates over stdio. This file defines the
contract between both sides (#340 watching, #341 control and session input).

## Launch

```sh
pickforge-viewer \
  --display :N \
  --xvfb-pid P \
  --xvfb-start-ticks T \
  --width W --height H \
  --class pickforge-viewer-<launchId> \
  --thumbnail-width 384 \
  --placement host|self \
  [--label TEXT] [--title TEXT]
```

- `--display`: the session's owned Xvfb display, verified by the host before launch. The
  viewer refuses any display matching its own `DISPLAY`.
- Session connection: connects through `/tmp/.X11-unix/X<N>` with empty authorization and
  never reads `XAUTHORITY` or `~/.Xauthority` for the session display.
- `--xvfb-pid` and `--xvfb-start-ticks`: identify the Xvfb process. A start-time mismatch
  at launch exits `3` with error code `xvfb-mismatch`; a mismatch after launch is treated
  as session end.
- `--width` and `--height`: session size in pixels.
- `--class`: Wayland `app_id` and X11 `WM_CLASS` instance and class.
- `--thumbnail-width`: thumbnail width in logical pixels (default `384`).
- `--placement host`: the host moves and resizes the window via the compositor, so the
  viewer asks before changing size. `--placement self`: the viewer resizes itself and
  reports the result. The default is `self`.
- `--label`: optional session id and project folder (for example, `desk-1a2b3c · my-app`).
  Control, format, bidi, and line/paragraph separator characters are stripped; capped at
  256 characters.
- `--title`: optional agent-set activity title (for example, `Pickforge GitHub issues`).
  Sanitized like `--label` and capped at 80 characters. Empty after sanitization means no
  title.
- Required flags: all flags except `--thumbnail-width`, `--label`, and `--title`.
- Host environment: window creation, Paste, and Copy use the caller's `WAYLAND_DISPLAY` or
  `DISPLAY` with normal authorization. The session display is used strictly for capture,
  input, and reading the session `CLIPBOARD` for Copy.

Other entry points:

- `brontes-viewer --version`: prints `brontes-viewer <version>` and exits `0`.
- `pickforge-viewer --protocol-version`: prints
  `pickforge-viewer-protocol <protocolVersion>` and exits `0`. The CLI checks both
  `--version` and `--protocol-version` so a source build never accepts an older binary with
  the same package version (#491).
- `pickforge-viewer --self-test`: runs headless checks that need no display (scaler
  goldens, protocol framing) and exits `0` on success.

Exit codes: `0` after `closed`, `shutdown`, or stdin EOF; `1` on internal or event-loop
failure after emitting `error`; `2` on invalid arguments; `3` when the session display is
refused or cannot be opened; `4` when no host window system is available or window creation
fails.

`error` event codes: `display-refused`, `xvfb-mismatch`, `display-open`,
`no-window-system`, `window`, `event-loop`, `internal`.

## Framing

- `stdin` carries commands from host to viewer; `stdout` carries events from viewer to host.
- Each message is one UTF-8 JSON object per line, at most 64 KiB.
- `stderr` carries human logs only, never frames, attention text, input, or pasted text.
- Both sides ignore unknown fields; an unknown `cmd` or `event` is logged and ignored.
- Stdin EOF means the host exited; the viewer exits within 1 second.

## Events (viewer to host)

| Event | Fields | Meaning |
| --- | --- | --- |
| `ready` | `version`, `pid`, `backend` (`"wayland"` or `"x11"`), `scale` | Window is mapped and first frame is drawn. |
| `mode` | `mode` (`"thumbnail"`, `"expanded"`, `"fullscreen"`) | Window changed mode, including after a host `setMode` that changed it. |
| `expandRequested` | none | User clicked the thumbnail (`--placement host` only). |
| `collapseRequested` | none | User clicked Collapse or pressed Esc in watch mode (`--placement host` only). |
| `closed` | none | User closed the window; viewer exits afterward. |
| `sessionEnded` | `reason` (`"x11-eof"` or `"xvfb-gone"`) | Session ended; viewer keeps the last frame and displays `"Session ended"`. |
| `error` | `code`, `message` | Fatal error; viewer exits afterward. |
| `takeRequested` | none | User pressed Take control in the bar or banner. Never sent during a live grant; suppressed for 10 s after an unanswered request. |
| `returnRequested` | `reason` (`"button"` or `"closed"`) | User pressed Return control or closed the window while controlling. Sent after releasing all held keys and buttons. On `"closed"`, viewer then emits `closed` and exits. |
| `hover` | `inside` (boolean) | Thumbnail mode only: `true` on first pointer motion inside the window, `false` on leave or mode change while `inside` was `true`. Deduplicated. Triggered by motion rather than pointer enter, so a window moving under a stationary pointer does not trigger hover. Never grants control or forwards input. |
| `hidden` | `hidden` (boolean) | Thumbnail mode: `true` when the user hides the PiP card (pausing capture and showing the compact restore pill), `false` when restored. Never grants control or forwards input. |
| `stackHiddenRequested` | `hidden` (boolean) | Thumbnail mode: user requested hiding or showing all PiP cards in this monitor's stack (`Shift+H`). Never grants control or forwards input. |
| `controlAck` | `leaseId`, `state` (`"granted"` or `"revoked"`) | Viewer applied a `control` command. For `"revoked"`, sent after releasing held input, echoing `leaseId` (empty for `"unavailable"`). |
| `learnRequested` | none | User pressed Learn in the viewer bar to open Brontes Learn by Demonstration for this session. Never grants control or forwards input. |

## Commands (host to viewer)

| Command | Fields | Meaning |
| --- | --- | --- |
| `setMode` | `mode` (`"thumbnail"` or `"expanded"`), optional `width`, `height` in logical pixels | Host placed the window; viewer requests that inner size and updates layout. Dropped if received before `ready`, so the host waits for `ready`. |
| `status` | `code` (`"connecting"`, `"sessionEnded"`, `"stopping"`) | Display status text. `"Connecting"` clears on first frame; `"Stopping"` and `"Session ended"` stay. |
| `sessionEnded` | none | Host detected session end; same UI state as the `sessionEnded` event. |
| `shutdown` | none | Release held input and exit cleanly. |
| `attention` | `message` | Show banner with message and highlighted Take control button without changing mode or focus. Rejects messages over 500 characters or with control characters. |
| `clearAttention` | none | Remove the attention banner. |
| `setTitle` | `title` (string) | Set activity title; empty string clears it so only `--label` shows. Strips format and bidi characters like `--title`; rejects titles over 80 characters or with control characters. |
| `setHidden` | `hidden` (boolean) | Collapse the thumbnail to its compact restore pill and immediately pause capture (`hidden: true`), or restore it and resume capture (`hidden: false`). Ignored while controlling, or when hiding outside thumbnail mode. |
| `setStackInfo` | `count` (integer 1..=256), `fanned` (boolean), `front` (boolean) | Collapsed PiP stack state on this monitor. When `front` is `true`, `fanned` is `false`, and `count > 1`, the strip displays a `+(count - 1)` pill. |
| `pulse` | `x`, `y` | Completed agent click at session pixel `(x, y)` (integers `0..=32767`). Draws a short ember ring in the viewer window only; points past the session edge move to the edge, as X moves the pointer there. Ignored during human control or after session end. |
| `mobileGesture` | `kind` (`"intent"\|"tap"\|"longPress"\|"swipe"\|"pinch"\|"focus"`), `x`, `y`, optional `toX`, `toY`, `secondX`, `secondY`, `bounds` (`[x,y,w,h]`), `label` (max 64 chars, no control/bidi), `agent` (default `true`), `durationMs` (`100..=2000`, default `420`) | Protocol v6 viewer-only mobile touch cursor overlay. Rendered strictly inside the native viewer window (never injected on-device). Agent gestures are ignored during human control and cleared on control transitions. |
| `control` | `state: "granted"`, `leaseId`, `grantMs` | Allow input until `now + grantMs` (monotonic clock; positive integer capped at `120000`). Renewals repeat `leaseId` and extend the grant. Clears the attention banner; a grant in thumbnail mode expands the window as a thumbnail click does. `leaseId` is 1 to 128 bytes without control characters. Ignored after session end or when input is unavailable. |
| `control` | `state: "revoked"`, `leaseId`, `reason` (`"returned"`, `"lease-lost"`, `"session-ended"`, `"stopping"`, `"unavailable"`) | Release all held input, stop forwarding, send `controlAck`, and restore the watch bar. `"unavailable"` answers a denied `takeRequested` with empty `leaseId`. Missing or unknown fields still revoke. |

## Control

- Only the host's `control` command grants input; no socket or other channel can grant
  control or inject input. The host sends it after `takeRequested`, or on startup of
  `pickforge-lab watch --control` where the user asked for control explicitly. The viewer
  does not verify the origin.
- Input goes over XTEST on the viewer's session display connection, only while a grant is
  live and the window is expanded or fullscreen. Without XTEST or XKB, the viewer stays
  read-only and hides Take control.
- The viewer stops input automatically when a grant expires without renewal, on stdin EOF,
  `shutdown`, session end, and window close, releasing all held keys and buttons each
  time. Focus loss and collapsing to thumbnail also release held input while keeping the
  grant active.
- When the host loses a lease, it sends `control` revoke, waits up to 1 second for
  `controlAck`, and kills the viewer if it does not answer.

## Window behavior

- **Thumbnail:** `--thumbnail-width` logical pixels wide, matching session aspect ratio,
  with no session input forwarding. Clicking expands the window and never forwards input,
  even during control. A fixed 48 logical pixel top strip shows a status dot (idle, live
  activity, attention, ended, or hidden), the title (or label alone if no title), muted
  session id, a `+N` stack count pill on the front card of a collapsed stack, and a
  Hide/Show button. Hovering highlights the strip and 1 logical pixel border. Strip height
  is fixed so the host can stack collapsed viewers with every strip visible.
- **Tooltips:** resting the pointer on an icon button for 500 ms shows its name in a bubble
  inside the window. Leaving, clicking, or a mode change hides it at once. The attention
  banner's Take control and the request card keep text buttons.
- **Window title:** `<title> · <label> · Pickforge viewer`, omitting absent parts.
- **Dock:** controls sit in floating stadium groups. The bottom right dock is 56 logical
  pixels high and fits the 68 logical pixel control gutter. Its actions have at
  least 48 by 48 logical pixels. Watch and Control sit in equal segments when
  control is available or held. The other mode takes or returns control. The
  icons and labels stay still. The marble indicator stretches toward the new
  mode over 360 ms on the ease-forge curve, continues from where it is when the
  mode changes again, and snaps with `PICKFORGE_VIEWER_REDUCED_MOTION=1`. Mode names drop
  to icons when they would leave the nameplate less than 180 logical pixels, as on a
  thumbnail. Clicks on any part of a dock, its padding included,
  stay in the viewer: they never reach the session, drag the window, or expand a
  thumbnail.
- **Keyboard focus:** while not controlling, Tab and Shift+Tab move a 2 logical pixel ember
  ring across the strip, bar, and banner controls in reading order, and Enter or Space
  activates the ringed control. A click hides the ring. The key that takes control stays
  in the viewer until it is released.
- **Expanded:** Fullscreen, Collapse, and Close in a top right group of 48 logical pixel
  targets, and Learn, Watch, and Control (when control is available) in the dock. Remaining
  space shows the title and muted session id (or label alone), truncating the title with
  an ellipsis first and hiding the caption before any button. The controlling bar shows this caption too. Close emits
  `closed`. Esc collapses in watch mode.
- **Controlling:** the bottom gutter dock shows Fullscreen, Learn, and Paste, a hairline,
  then Return control beside the marble Control segment, and an ember underline. Narrow
  bars drop Fullscreen first, then Learn and Paste. All keys but the paste shortcuts (including Esc) forward to the
  session, so Esc neither collapses nor leaves fullscreen.
  Closing via the compositor returns control first. Pointer coordinates map through
  current scale and letterbox; clicks on the bar or letterbox stay in the viewer. A button
  pressed inside the image releases in the session wherever the pointer is released. Text
  uses host composed key text and IME commits so dead keys and input methods work across
  layouts.
- **Paste:** triggered by clicking Paste, Ctrl+Shift+V, or Shift+Insert. The shortcut never
  reaches the session, and key repeat starts no second paste. Reads UTF-8 text from the host
  clipboard once with a 1 s timeout. Skips empty clipboards, non-UTF-8 formats, and text
  over 4096 characters. Drops one trailing line break (`\n`, `\r\n`, or `\r`), types tabs
  and internal line breaks as Tab and Return, and rejects other control characters.
  Releases held Control, Alt, or Super before each character, Tab, or line break (and Shift
  before Tab and line break) so pasting never triggers shortcuts. Types 32 characters per
  step, rechecking control before each step so revoke, expiry, Return control, collapse,
  close, stdin EOF, or session end stops within one step. An in-flight read starts no
  further step, reads no further byte, and drops its result; on Wayland, a stop after
  requesting text can still let the source write to a pipe that the viewer closes unread.
  Uses Wayland data-control when offered; otherwise (such as GNOME) reads the selection
  sent to the focused viewer window, noting each selection's text types and requesting
  text only after the click, preferring `text/plain;charset=utf-8`, then `UTF8_STRING`,
  then `text/plain`, and clearing the selection on focus loss. Shows `"Paste unavailable"`
  if a click ends without focus, if the compositor supports neither method (with stderr
  naming the failed setup step), or while a read that never answered is still running.
  Clicks while pasting are ignored. Paste emits no event and never sends text over stdio.
- **Copy:** during a live grant, a copy in the session (such as Ctrl+C) reaches the host
  clipboard. The viewer watches the session `CLIPBOARD` owner through XFixes and, when an
  app takes it, reads UTF-8 text (up to 1 MiB within 1 s, no INCR) and offers it on the
  host through Wayland data-control or an X11 `CLIPBOARD` owner. Copies without a live
  grant stay in the session: each new grant sends a client message on the session display,
  and only owner changes the X server orders after it count. A copy reads only from the
  owner that took the selection, and control loss stops it before it offers anything. A
  copy made while another runs waits for it. Shows `"Copied"`, `"Too long to copy"`, or
  `"Copy unavailable"`; a copy without text, such as an image, shows nothing. Copy emits
  no event and never sends text over stdio.
- **Attention banner:** sits below the bar at the top of the image. Wraps up to three lines
  with an ellipsis if longer. Thumbnail mode omits the button because clicking the
  thumbnail expands it. Hidden while controlling.
- **Cursor:** drawn by `pickforge-brontes-cursor` in the viewer window only. The agent's
  kite has a dark core with a marble rim; the person in control has a marble core with a
  dark rim. It fades in and out, leans and trails at speed, and blends between shapes.
- **Agent cursor:** PiP, expanded and fullscreen views ease large pointer jumps over
  120–200 ms. New positions replace the current destination. A matching click snaps
  the overlay to its target. Human control follows the pointer directly. This effect
  never adds input to the session or delays a command. To still the cursor, set
  `PICKFORGE_VIEWER_REDUCED_MOTION=1` before launching the viewer.
- **Click pulse:** the cursor presses at the clicked session pixel, releases 90 ms later,
  and an ember ring expands and fades over 520 ms. A pulse away from the cursor shows only
  the ring. Reduced motion shows a short still ring.
- **Cursor shape:** the overlay follows the session cursor. Lab sessions load the Brontes
  cursor theme, whose images carry a shape mark. Any other image shows the arrow. Reduced
  motion keeps the busy seal still.
- **Mobile gestures:** the same kite acts out intent, tap, long press and swipe with its tip
  on the touch point. It presses while touching, glides from the last gesture's point and
  fades out at the end. Pinch keeps its two linked seals and focus its halo.
- **Fullscreen:** handled by the viewer and reported via `mode`. Esc or Fullscreen exits it.
- **Status text:** bottom-left corner shows `"Connecting"`, `"Session ended"`, or
  `"Stopping"`. Transient 4 s notices (when no host status is active) show
  `"Control unavailable"` (revoke `"unavailable"`), `"Control ended"` (`"lease-lost"` or
  expired grant), `"Nothing to paste"`, `"Too long to paste"`, `"Paste unavailable"`, `"Copied"`,
  `"Too long to copy"`, and `"Copy unavailable"`.
- **Focus:** viewer never steals keyboard focus; Esc works once the compositor focuses it,
  for example after a click.
- **Capture pause:** pauses when occluded or minimized. Because Wayland does not report
  occlusion to `winit`, Wayland pauses when a redraw waits over 500 ms for a frame callback
  and resumes with a full capture.
