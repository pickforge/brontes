# Pairing Angular CLI MCP (`ng mcp`) with a Pickforge browser session

## Why there is no dedicated Angular pack

Checked against `@angular/cli` `22.3.1` (`angular-cli-server` `22.3.1`), `ng mcp` registers nine tools:

- Workspace and build/test execution: `list_projects`, `run_target`, `devserver_start`, `devserver_stop`, `devserver_wait_for_build`
- Documentation and migration guidance: `get_best_practices`, `search_documentation`, `ai_tutor`, `onpush_zoneless_migration`

`ng mcp` manages builds, tests, and `ng serve` build status through the workspace's own Angular CLI version, but it does **not** expose live browser runtime context (DOM state, rendered component state, console/client errors, or network failures) beyond build and test output.

Because it adds no browser runtime inspection surface of its own, Pickforge does not ship a dedicated Angular pack. On Linux hosts, use Pickforge's `base` pack together with a Pickforge browser session (`pickforge-lab` + `pickforge-lab-browser`) alongside `ng mcp`.

## Prerequisites

The Pickforge headed browser lab runs on Linux and requires the desktop lab dependencies (`Xvfb`, `xdotool`, and screenshot tooling) plus Chrome or Chromium on `PATH`. See the **Headed browser lab** row in the [README support matrix](../README.md#support-matrix) for current limits.

## Setup

### 1. Initialize Pickforge with the `base` pack

In your Angular workspace root:

```sh
pickforge init --pack base
```

Plain `pickforge init` selects `base` only when framework detection returns no match; pass `--pack base` explicitly in monorepos that contain Flutter or Android child projects.

### 2. Register Pickforge MCP with the browser DevTools relay

```sh
pickforge-lab agents install claude-code --browser   # also supports: codex, pi
```

This registers both `pickforge-lab` (isolated sessions and evidence) and `pickforge-lab-browser` (the Chrome DevTools MCP relay for the project's live browser session).

### 3. Register the workspace's `ng mcp` alongside Pickforge

Start your agent from the Angular workspace root, or set the Angular MCP process working directory to that root. Run `ng mcp` through the workspace's local Angular CLI rather than downloading an unrelated version from npm. Pass `--root` to supply initial workspace root paths when your MCP client does not provide roots on its own (an MCP client can still replace those roots via MCP roots), and add `--local-only` if you want to disable `search_documentation` network requests:

```json
{
  "mcpServers": {
    "pickforge-lab": {
      "command": "pickforge-lab",
      "args": ["mcp", "serve"]
    },
    "pickforge-lab-browser": {
      "command": "pickforge-lab",
      "args": ["browser", "devtools-mcp"]
    },
    "angular-cli": {
      "command": "npx",
      "args": ["--no-install", "ng", "mcp", "--root", "/path/to/angular-workspace"]
    }
  }
}
```

Use `./node_modules/.bin/ng` directly if your harness runs without `npx` on `PATH`. Add `--read-only` to `ng mcp` if you only want read-only workspace and documentation tools.

## Recommended verification loop

1. **Create an isolated Pickforge browser session (and connect the relay)**:
   - `pickforge-lab-browser` looks up the project's single live browser session on startup and exits if none exists yet.
   - Either create the browser session before launching the agent (`pickforge-lab session create --type browser`), or create it from `pickforge-lab` via `session_create` (`type: "browser"`) and then reconnect `pickforge-lab-browser` in your agent harness (for example `/mcp` in Claude Code) without restarting `pickforge-lab`.
2. **Start and wait for the dev server via `angular-cli`**:
   - Call `list_projects` to confirm the target project's name, its workspace directory (the directory containing `angular.json`), and which targets it defines.
   - Pass both the project name and that workspace directory to `devserver_start`, `devserver_wait_for_build`, `devserver_stop`, and `run_target`.
   - Call `devserver_start` (which picks a free local port by default) and note the `address` it returns.
   - Call `devserver_wait_for_build` and inspect both `status` and the build logs (`logs`). Because Angular CLI `22.3.1` can report `status: "success"` after an initial build failure, verify the latest build completion and its diagnostics; use the listening URL printed in the Angular startup logs when it differs from `address` (for example with HTTPS or a `PORT` override), and verify that URL responds before opening the app. Retry `devserver_wait_for_build` a bounded number of times if `status` is `timeout` or `unknown`; if it still times out without logs (for example on workspaces using the legacy Webpack dev-server builder, whose completion output Angular CLI `22.3.1`'s wait tracker does not recognize), call `devserver_stop` and run `npx --no-install ng serve <project>` directly in a terminal from the selected workspace directory to read the startup logs and listening URL.
3. **Inspect the live app in the Pickforge browser session**:
   - Once the build completes and the actual listening URL responds, open it through `pickforge-lab-browser`, exercise the changed flow, and inspect live DOM, console errors, and network requests.
   - Capture and inspect an inline PNG screenshot through `pickforge-lab-browser` so the screenshot is recorded in the active browser evidence run.
4. **Iterate and re-verify**:
   - Edit Angular components or templates.
   - If the dev server was started through `devserver_start`, poll `devserver_wait_for_build` and compare the logs with the previous poll (if the file watcher takes longer than a second to pick up the edit, an immediate call can return the previous build's `status: "success"` and logs). If you fell back to running `npx --no-install ng serve <project>` in a terminal, read the rebuild status and diagnostics from that terminal's output instead (the MCP wait tool only tracks MCP-started servers). Check the latest build completion and its diagnostics—earlier errors can remain in the output when progress is disabled. Stop and fix compilation errors from a fresh failed build before waiting again; if the logs stay unchanged after a short wait, check whether the dev server saw the edit. Run any unit test and lint targets shown by `list_projects` separately with `run_target`.
   - Confirm the current edit is live in the Pickforge browser session with zero client errors, and capture a fresh inline PNG screenshot through `pickforge-lab-browser` before recording evidence.
5. **Record evidence and finalize**:
   - Keep the browser session ID returned when you created the session.
   - Call `artifact_list` on `pickforge-lab` to get candidate Lab run IDs (the list omits session IDs).
   - Call `artifact_report` with a candidate `runId` and confirm its `manifest.sessionId` matches your browser session before reading the run-relative path of the recorded PNG screenshot.
   - Call `evidence_outcome` with `{ runId, scenario, status: "pass" | "fail" | "partial" | "blocked", inspectedScreenshots: ["<run-relative-png-path>"] }` (recording `status: "pass"` requires at least one recorded successful interaction and an inspected screenshot from that same run), or record standalone evidence with `pickforge evidence record`.
6. **Clean up**:
   - Call `devserver_stop` if the dev server was started through `devserver_start`, or stop the terminal `ng serve` process with `Ctrl+C` if you used the terminal fallback, so `ng serve` does not linger.
   - Destroy the Pickforge browser session (`session_destroy` or `pickforge-lab session destroy <id>`) as a separate final step so isolated Chrome exits and its evidence run finalizes.
