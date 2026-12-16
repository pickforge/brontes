# CAPTCHA handling guide for agents

What to do when a Pickforge session hits a CAPTCHA or anti-bot challenge. This
guide ships as the `captcha-handling.md` shared snippet written by
`pickforge-lab agents install`, and the same text is embedded in the MCP prompts
as `CAPTCHA_GUIDELINE`.

The order of escalation is: the driving model solves it itself with its own
vision first, GLM 5.3 Flash through OpenCode Go is the fallback when the driving
model keeps failing, and then the model keeps escalating (new challenges, the
audio route, the GLM bridge) instead of handing the challenge to a human. A
human takeover is never the answer to a CAPTCHA; it is for credentials, 2FA,
and payment only.

## 1. Identify the challenge

Capture the challenge at 2x-3x zoom with `desktop_screenshot` and read the
image. Confirm the type from the page markup, outside the challenge iframes:
`iframe[src*="recaptcha"]`, `iframe[src*="hcaptcha"]`,
`iframe[src*="arkoselabs"]`, `div[data-sitekey]`, Cloudflare `#challenge-form`
or `cf-challenge`, `div.geetest_*` for GeeTest sliders, or a distorted-text
image with a simple prompt.

## 2. Act with the lab input tools

- **Cloudflare interstitial / Turnstile checkbox**: usually nothing to click;
  wait 10-15 seconds, interact with the page normally, and recapture. Click the
  checkbox once when it appears.
- **reCAPTCHA v2 and hCaptcha image grids**: reread the challenge prompt every
  round, it changes each time. Identify the matching tiles by eye on the zoomed
  capture, convert each tile to absolute page coordinates (the challenge lives
  in a cross-origin iframe, so add the iframe's page offset to the tile's
  position inside the capture), and click each tile with real pointer moves.
  Refresh for a new challenge instead of guessing an ambiguous tile. Click
  Verify only when no valid tile remains.
- **Slider puzzles (GeeTest and similar)**: locate the gap in the capture,
  compute the pixel delta between the slider center and the gap, and drag
  gradually over about a second. Recapture and confirm the slider locked in
  place; on rejection, retry slower with a pause at the end.
- **Distorted text or a simple question**: read the capture and type the
  answer.
- **Invisible score-based checks (reCAPTCHA v3, Turnstile invisible)**: nothing
  to click. Slow down, interact with the page naturally once, and retry once
  before escalating.

Verify every click with a fresh screenshot before the next action.

## 3. Fall back to GLM 5.3 Flash through OpenCode Go

If the driving model fails two rounds in a row, save the capture to a file and
hand it to GLM 5.3 Flash, then execute its answer with the input tools:

```sh
opencode run -m opencode-go/glm-5.3-flash --auto -f /tmp/captcha-1.png \
  "Attached, capture of a reCAPTCHA v2 challenge. Prompt: <challenge prompt>. Answer with the tiles to click as (row, column), or the typed answer, or REFRESH if ambiguous."
```

In a T3 Code thread, the equivalent is a `delegate_task` with provider
`opencode` and model `opencode-go/glm-5.3-flash`, passing the capture path in
the brief. Recapture after applying each answer and send the next capture in a
follow-up call. If `opencode` is not installed, keep solving it yourself within
the 3-round cap.

## 4. Keep going, never hand the challenge to a human

Do not call `request_takeover` or `request_user_input` for a CAPTCHA you can
retry. When rounds keep failing, escalate instead: refresh for a new challenge,
try the challenge's audio route once (download the challenge audio and
transcribe it with a local transcription tool), use the GLM bridge, and repeat.
Only if the page physically cannot proceed, record the run blocked with a fresh
capture and describe the challenge honestly; never mark a journey passed over a
skipped captcha. Never close the tab or reload while a challenge is open, that
loses the challenge state.

Credentials, 2FA, and payment steps always go straight to the human without
attempting them.

## 5. Never do this

- Never send page data or captures to captcha-solving services, or to any
  external service beyond the bridge defined in section 3. Sending a capture to
  GLM 5.3 Flash through OpenCode Go is the approved fallback because it is the
  user's own configured provider; ask the user before pointing that bridge
  anywhere else.
- Never solve challenges to support mass account creation or scraping that the
  user did not ask for.

## See also

- [Logged-in browser guide for agents](logged-in-browser.md) for named
  profiles, DevTools relay, and human takeover mechanics.
- `request_takeover` and `request_user_input` tool descriptions for handoff.
