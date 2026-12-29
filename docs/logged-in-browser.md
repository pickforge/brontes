# Logged-in browser guide for agents

This guide covers working in a logged-in Pickforge browser session: reusing a named
profile, handing control to a person for login or 2FA, and resuming after control returns.

## 1. Create (or reuse) a browser session with a named profile

Host and sandbox profiles keep cookies, local storage, and site sessions across runs under
`~/.pickforge/lab/profiles/<name>` (mode `0700`, names match `[a-z0-9][a-z0-9-]{0,31}`).

Container profiles use `container-profiles/<name>` in the lab home and keep logins separate.

CLI:

```sh
pickforge-lab session create --type browser --profile ops
```

MCP (`session_create`):

```json
{
  "type": "browser",
  "profile": "ops",
  "title": "Billing dashboard"
}
```

Inspect profiles and see which session holds one:

- CLI: `pickforge-lab profile list [--json]`
- MCP: `profile_list` (read-only; delete via CLI `pickforge-lab profile delete <name>`)

Start the browser MCP server with one live Chromium session in the project.
The command keeps its compatibility name. Page tools use the Brontes extension
without remote debugging.

```sh
pickforge-lab browser devtools-mcp
```

From `about:blank`, use `new_page` with an HTTP(S) URL. Call `list_pages` and
pass the desired `pageId` to `select_page`. Confirm the active tab with `get_tab_id`.
Use Control in the Brontes PiP to answer browser dialogs or choose files. Switch
back to Watch when done. Page tools cannot run arbitrary scripts, emulate a device,
run Lighthouse audits or collect DevTools performance traces.
If the extension is unavailable, use desktop input and screenshots in the same session.

### Let a password manager fill a field

A program that holds a login can write one value without showing it to an agent:

```sh
some-vault read password | brontes-lab browser secret-fill \
  --session brow-1a2b3c4d --origin https://conta.example.com --kind password --submit
```

- The value comes on stdin only. It is never an argument, a log line or evidence.
- `--origin` is the exact HTTPS origin, with the port when it is not 443. The active page and
  every frame around the field must have it. A look-alike name, a subdomain, HTTP or a foreign
  frame gets nothing.
- `--kind` is `user`, `password` or `code`. Exactly one visible field must fit. Two that fit are
  as good as none, so a page to change a password is refused.
- The value goes to one document. If the page moves on first, nothing is written.
- `--submit` then sends the form as the Enter key would, only when it goes to the same origin
  and does not put its fields in the address.

| Answer | Exit | Meaning |
|---|---|---|
| `filled` | 0 | Written. With `--submit`, the form was not seen to be sent |
| `sent` | 0 | Written, and the page was told to send the form. A page that sends by script may still refuse it, so look at the page |
| `wrong_site` | 3 | Nothing written: another origin |
| `no_field` | 3 | Nothing written: no field fits, more than one does, or the page is gone |
| `busy` | 3 | Nothing written: a person has control, an agent action or a demonstration is running, or the page is loading |
| an error | 1 | Not known, also when the page moved on at that moment. Look at the page before another try |

After a password or a code, `take_snapshot`, `wait_for` and every screenshot of the session are
refused until its field is gone or the page changes. A person still sees the page in the viewer.
For the rest of that session, no picture is kept when a person gives control back.

This is a command for programs, not an MCP tool. It does not protect the value from other
programs that run as the same user, or from the page that receives it.

## 2. Ensure the human has a viewer

Human takeover from MCP uses the native viewer:

- If a viewer is already open (via `--viewer`, `pickforge-lab watch --session <id>`, or
  global `viewer.mode: "auto"` in `~/.pickforge/lab/config.json`), `request_takeover`
  expands it and shows your message without taking focus.
- If no viewer is open and `viewer.mode` is not `"auto"` (or no graphical session or
  matching native viewer binary exists), `request_takeover` does **not** launch one. It
  returns `outcome: "viewer_not_open"` with the command to give the user:

```json
{
  "ok": true,
  "sessionId": "<id>",
  "outcome": "viewer_not_open",
  "command": "pickforge-lab watch --session <id>",
  "heldMs": 0,
  "screenshot": null
}
```

Ask the user to run that `command`, then call `request_takeover` again.

## 3. Request human control for login, 2FA, or secrets

For a CAPTCHA or anti-bot challenge, follow [docs/captcha-handling.md](captcha-handling.md):
try to pass it yourself with the lab input tools, fall back to GLM 5.3 Flash
through OpenCode Go after two failed rounds, and keep escalating instead of
handing the challenge to a human.

Call `request_takeover` when you hit a login wall, MFA prompt, or credential
step:

```json
{
  "session": "<id>",
  "message": "Sign in to the staging dashboard and complete MFA",
  "timeoutMs": 600000
}
```

- `message`: up to 500 characters, no control, formatting, or line-separator characters.
- `timeoutMs`: optional; default `600000` ms (10 minutes), max `3600000` ms (1 hour).

### What happens on a browser session during takeover

Watch and Control share one browser from launch. Switching modes does not reload the
page or restart the browser. Recreate legacy sessions that used remote debugging
before taking control.

While the human holds control, agent page tools pause. The viewer forwards input.
**Paste** types host clipboard text into the session without copying it into logs,
evidence or the session clipboard. Hide sensitive information before returning control.
When the human returns control or closes the viewer, Brontes releases held keys and
buttons and captures a fresh screenshot if control has ended.

### Continue after control returns

A completed browser takeover returns:

```json
{
  "ok": true,
  "sessionId": "<id>",
  "outcome": "returned",
  "heldMs": 18420,
  "screenshot": { "path": "...", "width": 1280, "height": 720, "..." : "..." }
}
```

1. Inspect the returned `screenshot` (also attached as inline image content) to check the
   current screen state.
2. The person may have changed tabs or navigated. Call `list_pages`, select the
   intended tab and use `take_snapshot` for fresh element UIDs before acting.

## 4. Cases every agent must handle

### `viewer_not_open`

Show the returned `command` (`pickforge-lab watch --session <id>`) to the user, wait until
they open the viewer, and call `request_takeover` again.

### `timeout` and `cancelled`

Both leave any active human control lease **unchanged** and never revoke control from the
person:

- If the human still holds control when `request_takeover` or `takeover_wait` returns
  `timeout` or `cancelled`, `screenshot` is `null`.
- Call `takeover_wait` (or `takeover_status`) to wait until control ends before resuming,
  then check the active page again.

### `viewer_closed`

Check `takeover_status` and any returned `screenshot`. If the person closed the viewer
during control, Brontes releases the lease. Check the active page before resuming.
If sign-in is still needed, ask the user to run `pickforge-lab watch --session <id>`.

### Human takes control without an agent request

A person can select **Control** (or run `pickforge-lab watch --session <id> --control`)
at any time:

- Your next desktop input, launch, exec, screenshot, wait, or browser tool call fails
  closed with a busy error.
- Call `takeover_status` to confirm control is active, or `takeover_wait` to wait for
  return.
- After control returns, inspect the fresh `screenshot` and confirm the active tab.

### Profile already in use

Each profile store allows one live session per named profile. Creating a second browser session
with the same `profile` fails and names the holding session:

- Call `profile_list` (or `pickforge-lab profile list`) to inspect the holder.
- Reuse that live session or destroy it (`session_destroy` /
  `pickforge-lab session destroy --session <id>`) first. Named profiles survive teardown
  and crash recovery.

## 5. Rules and safety boundaries

- **Never put secrets in `request_takeover.message`.** Do not include passwords, OTPs,
  tokens, or recovery codes: the message appears in the viewer banner and desktop
  notifications and is recorded in evidence. Have the human type secrets directly or use
  the native viewer's **Paste** button.
- **Screenshots and waits fail closed during control.** While a human lease is live,
  `desktop_screenshot`, `desktop_wait`, desktop input/launch/exec, and browser tools
  all fail with a busy error. Only metadata and coordination tools (`takeover_status`,
  `takeover_wait`, `request_takeover`, `desktop_windows`) succeed.
- **Keep high-value personal accounts out of agent profiles.** Profiles use Chrome's basic
  store (`--password-store=basic`), where cookies rely on `0700` filesystem permissions
  rather than an OS keyring. Keep banking, payment, and primary email accounts out of agent
  profiles. See [SECURITY.md](../SECURITY.md).
