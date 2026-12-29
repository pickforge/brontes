# Use your own phone from an agent

Brontes can take your own Android phone, do a task and give it back. The phone
runs a small companion app. The PC dials the phone over your private network,
so there is no cable and no wireless debugging in daily use.

Status: experimental. Android 14 or later.

## Pair once, by cable

Pairing needs USB debugging for a moment. The cable is how each side knows it
is talking to the right one.

```sh
brontes-lab phone pair --serial "$SERIAL" --apk brontes-phone.apk
```

The command installs the app, grants what it needs and connects through the
cable. The phone shows the name of the PC and a four digit code. The PC prints the
same code. Nothing is saved until you check it and tap **Allow** on the phone.
You can turn USB debugging off afterwards.

`phone.json` in the Brontes state directory (mode 0600) keeps the phone address,
the fingerprint of its certificate and a random token. The phone keeps only the
hash of the token. `brontes-lab phone forget` removes the pairing on both sides.

| Granted while pairing | Why |
|---|---|
| `WRITE_SECURE_SETTINGS` | Turn the app's own accessibility service on for a task and off after it |
| Battery optimisation exemption | Answer while the phone is idle |
| Notifications, local network | Show that control is on, accept the PC |

## Take it, use it, give it back

`session_create` with `type: "phone"`, or `brontes-lab session create --type phone`.
The session works with the same tools as an Android emulator session:
`android_get_ui_tree`, `android_screenshot`, `android_tap`, `android_swipe`,
`android_type`, `android_back`, `android_home` and `android_launch_app`.
`session_destroy` gives the phone back. So do **Stop** on the phone,
`brontes-lab phone stop` and five minutes without a command (ten while the person has control).

Always pass the phone's session id. A call without one never picks the phone.
`android_run_adb`, `android_install_apk`, `android_logcat`, `android_sequence` and
`android_device_state` do not exist for a phone and return `unsupported_on_phone`.

Brontes records no evidence for a phone session: no pictures, screen text or
typed text are kept in the run. A screenshot is written only when `out` asks for it.

## One command for the three places

`brontes-lab use [place] --task <task>` or the MCP tool `use_place`. The answer names
the place it uses in `place`.

| Place | What happens |
|---|---|
| `phone` | Takes the paired phone, as above |
| `isolated` | Makes a computer for the task: `browser`, `desktop-app` or `phone-app` (an emulator) |
| `pc` | The person's real PC, only when they asked for it. Opens no session. Returns `drive`, the `brontes-use` command that controls the PC with its own limits |
| `auto` (default) | The person's phone for `phone-app`, an isolated computer for the rest. Never the PC |

If a place cannot be used, the call fails with the reason and takes no other place.

## The person is in charge

- The phone shows a border and a capsule with a stop button while an agent has it. The capsule
  says what the agent does and for how long, such as "Watching 4s". "Thinking" means
  that the phone waits for the agent. The button stays next to the edge that holds the capsule.
- A cursor shows where the agent taps, swipes and types, and fades out shortly after.
  Screenshots that the agent takes do not show it.
- The capsule moves away from buttons, text fields and the keyboard by itself, also while the
  person has control. It reads only where they are. On a screen full of buttons it goes where
  it hides the least.
- Drag the capsule out of the way. It rests against the nearest side and stays there next
  time. Dragging it does not stop the agent. A gesture under way may finish, and the next
  action waits until the finger lifts.
- Any touch by the person stops the agent. The capsule changes to **Give back**,
  and the agent waits until the person taps it. `takeover_wait` waits for that.
- When the agent ends its session, the phone goes back to the app that was open when the
  person handed it over, or to the home screen. Most apps reopen where they were, but the
  app decides that. If the person presses Stop, has control or the session ends by itself,
  the screen stays as it is. Brontes does not reopen a bank, wallet, password or
  authenticator app, or a split screen.
- **Allow control** in the app turns the whole thing off.
- **Car mode** keeps an unlocked phone awake for a chosen time, so it can be used
  while driving. It does not change the lock. The power button ends it.

## What it refuses

The app enforces these on the phone, whatever the PC sends.

| Code | When | What to do |
|---|---|---|
| `phone_unreachable` | No network, phone off, or not unlocked since it restarted | Say so and offer another place |
| `phone_not_allowed` | The person turned control off | Ask them |
| `phone_locked` | The screen is locked. Brontes never enters or stores the PIN | Ask the person to unlock |
| `phone_busy` | Another session has the phone | Wait or ask |
| `not_taken` | The session ended: stopped by the person, idle or released | Do not take it again without a new request |
| `human_control_active` | The person touched the screen | `takeover_wait` |
| `blocked_app` | Bank, wallet, password or authenticator app. The session ends at once | Stop |
| `protected_window` | The app hides its screen, or it is the Brontes app itself | Go home or open another app |
| `no_text_field` | Nothing that takes text has the focus | Tap the field first |
| `app_not_open` | The app did not come to the front | Read the screen |
| `app_not_responding` | The app on the screen is frozen or still starting | Wait a moment, read again |
| `capsule_moved` | The person dragged the capsule during a gesture | Read the screen and go on |
| `phone_not_ready` | Android did not start the app's accessibility service | Pair again |
| `app_not_found` | No such app, or it has no screen to open | Check the package name |
| `sensitive_field` | Password, code or card field | Stop |
| `payment_refused` | Pay, buy, subscribe, send an amount | Stop. A yes does not change this |
| `needs_confirmation` | Send, post, delete, call, or a control without a readable name | See below |
| `unsupported_on_phone` | The tool needs ADB | Use another tool |
| `outcome_unknown` | The connection broke after an input was sent | Read the screen before you repeat it |
| `not_paired`, `certificate_changed` | The phone does not know this PC, or is not the phone that was paired | Pair again |
| `pairing_refused`, `no_private_network` | Nobody allowed the PC, or Tailscale is off on the phone | Turn it on, pair again |
| `bad_request`, `bad_answer` | One side did not understand the other | Update the app and Brontes |

The person's own request can be the yes. "Open TikTok and like two videos" names the
action, so tap with `asked: "Like"`, the label of the control as you read it, and nobody is
asked again. For a message or a deletion the request must also name what and to whom. The
phone compares `asked` with the control under the finger, so "Send to Ana" does not reach
Bruno, a button that turned into "Delete" is refused, and so is a list of actions. A like
needs only its action word, because its label counts the others. `asked` works for a tap on
a control with a readable name, never for a long press, an install, a permission or a plain
"OK". On a screen that shows an amount of money it works only for a like. The phone cannot
check what the person said.

Otherwise `needs_confirmation` returns the control's `label`, the `app` and a `confirmId`.
Ask the person. After a yes to that exact action, repeat the call with
`confirmed: "<confirmId>"`. It works once, for two minutes, and only while the
same control is on the same screen.

Say what you do between two calls with `meanwhile`: `watching`, `listening`, `reading` or
`waiting`. Without it the capsule says that you are thinking. Say `your_turn` when the
person has to do something on the phone. The capsule turns orange, its hand taps and the border
beats until your next input, or a read without it. The phone does the same after `needs_confirmation`.

One-time codes in messages and notifications are replaced by dots in the tree.

Known limits: a screenshot can still show such a code, or a view that an app marks as
sensitive and the tree leaves out. App lists for banks can never be complete.

## Protocol

TLS 1.2 or later on port 47705, one JSON object per line, at most 16 MiB. The phone
listens only on its VPN address (100.64.0.0/10), never on Wi-Fi or mobile data, and on
loopback only while pairing. The PC pins the SHA-256 of the phone's certificate (DER).

First line from the PC, then one answer:

```json
{"v":1,"token":"<64 hex>"}
{"ok":true,"data":{"device":"Pixel","app":"0.1.0"}}
```

Pairing, over `adb forward` while the pairing screen is open:

```json
{"v":1,"pair":{"name":"desk","token":"<64 hex>"}}
{"ok":true,"data":{"device":"Pixel","app":"0.1.0","addresses":["100.64.0.9"]}}
```

Both sides show the pairing code: the first four bytes of the SHA-256 of the token
text as an unsigned big-endian number, modulo 10000, padded to four digits.

The answer comes when the person taps Allow, or `{"ok":false,"error":{"code":"pairing_refused"}}`.

Requests carry an `id` and an `op`. Answers may arrive out of order:

```json
{"id":1,"op":"take","session":"phone-0a1b2c","title":"Nimbo"}
{"id":1,"ok":true,"data":{}}
{"id":2,"ok":false,"error":{"code":"needs_confirmation","message":"…","label":"Send","app":"Messages","confirmId":"…"}}
```

| `op` | Fields | `data` |
|---|---|---|
| `status` | | `allowed`, `locked`, `screenOn`, `carModeUntil` (ms or null), `session` (or null), `control`: `none`, `agent`, `human` |
| `take` | `session`, `title` | |
| `release` | `session`, or `any: true` to stop whichever session has it | |
| `forget` | | removes this PC from the phone |
| `tree` | `session`, `meanwhile?` | `xml` in uiautomator format, `density`, `package` |
| `screenshot` | `session` | `png` (base64), `width`, `height` |
| `tap` | `session`, `x`, `y`, `confirmed?`, `asked?`, `meanwhile?` | |
| `swipe` | `session`, `fromX`, `fromY`, `toX`, `toY`, `durationMs?`, `confirmed?`, `meanwhile?` | |
| `type` | `session`, `text` | |
| `back`, `home` | `session` | |
| `launch` | `session`, `package`, `activity?`, `meanwhile?` | |
| `wait` | `session`, `timeoutMs` (at most 25000) | `control`. Returns when the person gives control back or the time ends |

A dropped connection does not end the session. If the answer to an input is lost,
its result is unknown: read the screen before you repeat it.
