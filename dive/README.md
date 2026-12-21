# Brontes Dive

Brontes Dive controls a Linux desktop through local speech recognition, fast pointer motion, and live UI indexing. Speech recognition, reflexes, matching, OCR and input all run on your machine. Only commands those steps cannot resolve go to a cloud model.

The voice controller in `voice_dive.py` records microphone audio, runs local Whisper transcription while voice mode is on, and sends spoken commands to `hands_daemon.py`. The hands daemon coordinates smooth pointer glides in `motion.py`, instant text reflexes in `reflex.py`, safety checks in `policy.py`, and cross-turn context in `session_memory.py`. To locate controls, `ui_index.py` combines accessibility trees and OCR from `a11y.py` with live browser snapshots from the MV3 extension in `browser_ext/` through `brontes_native_host.py`. The `matcher.py` module ranks candidate controls, and `earcons.py` plays short audio cues with cooldown throttling.

## Cloud planner

`cloud_planner.py` plans steps, picks controls and reads screenshots through the `claude` CLI and the Claude subscription it is signed in to. It passes no API keys to the CLI, refuses a CLI signed in with an API key and stops at the first reply that reports the included allowance as used up. Turn off usage credits in your Claude account if you want no paid overage at all. If the network, the login or the allowance fails, Dive shows a warning, plays the error sound and does nothing. There is no local fallback model. Run `claude` once to sign in before you use Dive.

Each request uses a new process, so screen text from one command never reaches the next. One spare process starts when you begin to speak and exits after five minutes without use. Set `BRONTES_PLANNER_MODEL` or `BRONTES_CLAUDE_BIN` to change the model or the CLI.

A text request contains the transcript, the active window, up to 60 control labels and a short summary of recent commands. Dive sends a screenshot of the active window only when no label matches. These rules live in `policy.py`:

- Speech that does not look like a command and does not follow one stays on your machine.
- Password managers, banks, mail and chat apps are never described to the model, not even as background tabs.
- A command that mentions a password or code, or a page with a password field, never reaches the model.
- Dive sends no screenshot while a password, code or card field is visible, and drops OCR text next to one. An older browser extension cannot report these fields, so reload it to use screenshots in the browser.
- URL queries and token-like values are removed. Clipboard links stay on your machine.

## Setup

The `bin/` directory holds four portable launchers: `brontes-dive`, `brontes-dive-ctl`, `brontes-hands`, and `brontes-handsd`. Each launcher resolves its own directory through `SCRIPT_DIR` and picks `BRONTES_PYTHON`, a local virtual environment, or `python3`. Symlink these launchers into `~/.local/bin/` before you enable the user units.

The `systemd/` directory provides user service templates for `brontes-handsd.service` and `brontes-dive.service`. Copy the templates into `~/.config/systemd/user/` and set local overrides in `~/.config/brontes/*.env` such as `BRONTES_PLANNER_MODEL`. Enable the units with `systemctl --user enable --now brontes-handsd.service brontes-dive.service`.

To verify end-to-end behavior safely without touching your host display, run `python3 dive/eval_matrix.py`. The script starts an explicit free Xvfb display, opens an interactive mock web app in Chromium, and executes 50 English and Portuguese checks against `HandsEngine`. The run needs a signed-in `claude` CLI. It writes the pass summary and latencies to `dive/eval_matrix_report.json`. Run `python3 dive/test_suite.py` for motion physics, policy safety, native messaging round-trips, and isolated Xvfb pointer tests.
