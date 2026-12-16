# Brontes Dive

Brontes Dive controls a Linux desktop through local speech recognition, fast pointer motion, and live UI indexing. Every component runs locally over Unix sockets and loopback ports without cloud calls.

The voice controller in `voice_dive.py` records microphone audio, runs local Whisper transcription, and sends spoken commands to `hands_daemon.py`. The hands daemon coordinates smooth pointer glides in `motion.py`, instant text reflexes in `reflex.py`, safety checks in `policy.py`, and cross-turn context in `session_memory.py`. To locate controls, `ui_index.py` combines accessibility trees and OCR from `a11y.py` with live browser snapshots from the MV3 extension in `browser_ext/` through `brontes_native_host.py`. The `matcher.py` module ranks candidate controls, and `earcons.py` plays short audio cues with cooldown throttling.

The `bin/` directory holds four portable launchers: `brontes-dive`, `brontes-dive-ctl`, `brontes-hands`, and `brontes-handsd`. Each launcher resolves its own directory through `SCRIPT_DIR` and picks `BRONTES_PYTHON`, a local virtual environment, or `python3`. Symlink these launchers into `~/.local/bin/` before you enable the user units.

The `systemd/` directory provides user service templates for `brontes-handsd.service`, `brontes-dive.service`, `brontes-fast-llm.service`, and `brontes-ollama.service`. Copy the templates into `~/.config/systemd/user/` and set local overrides in `~/.config/brontes/*.env` such as `BRONTES_FAST_LLM_MODEL` or `OLLAMA_VULKAN=1`. Enable the units with `systemctl --user enable --now brontes-handsd.service brontes-dive.service`.

To verify end-to-end behavior safely without touching your host display, run `python3 dive/eval_matrix.py`. The script starts an explicit free Xvfb display, opens an interactive mock web app in Chromium, and executes 48 English and Portuguese checks against `HandsEngine`. It writes the pass summary and latencies to `dive/eval_matrix_report.json`. Run `python3 dive/test_suite.py` for motion physics, policy safety, native messaging round-trips, and isolated Xvfb pointer tests.
