# Pairing Angular CLI MCP (`ng mcp`) with a Pickforge browser session

## Why there is no dedicated Angular pack

Checked against `@angular/cli` `22.3.1` (`angular-cli-server` `22.3.1`), `ng mcp` registers nine tools:

- Workspace and build/test execution: `list_projects`, `run_target`, `devserver_start`, `devserver_stop`, `devserver_wait_for_build`
- Documentation and migration guidance: `get_best_practices`, `search_documentation`, `ai_tutor`, `onpush_zoneless_migration`

`ng mcp` manages builds, tests, and `ng serve` build status through the workspace's own Angular CLI version, but it does **not** expose live browser runtime context (DOM state, rendered component state, console/client errors, or network failures) beyond build and test output.

Because it adds no browser runtime inspection surface of its own, Pickforge does not ship a dedicated Angular pack. Use Pickforge's `base` pack together with a Pickforge browser session (`pickforge-lab` + `pickforge-lab-browser`) alongside `ng mcp`.

## Setup

### 1. Initialize Pickforge with the `base` pack

In your Angular workspace root:

```sh
pickforge init --pack base
```

If no Flutter or Android marker is present at the root, plain `pickforge init` selects `base` automatically.

### 2. Register Pickforge MCP with the browser DevTools relay

```sh
pickforge-lab agents install claude-code --browser   # also supports: codex, pi
```

This registers both `pickforge-lab` (isolated sessions and evidence) and `pickforge-lab-browser` (the Chrome DevTools MCP relay for the project's live browser session).

### 3. Register the workspace's `ng mcp` alongside Pickforge

Run `ng mcp` through the workspace's local Angular CLI rather than downloading an unrelated version from npm. Pass `--root` to supply initial workspace root paths when your MCP client does not provide roots on its own (an MCP client can still replace those roots via MCP roots), and add `--local-only` if you want to disable `search_documentation` network requests:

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
   - Call `list_projects` to confirm the target project name.
   - Call `devserver_start` (which picks a free local port by default) and note the `address` it returns.
   - Call `devserver_wait_for_build` to wait for the initial build status and logs.
3. **Inspect the live app in the Pickforge browser session**:
   - Open the `address` returned by `devserver_start` through `pickforge-lab-browser` to inspect live DOM, console errors, network requests, and screenshots.
4. **Iterate and re-verify**:
   - Edit Angular components or templates.
   - Call `devserver_wait_for_build` to confirm the incremental rebuild succeeded (or `run_target` to run unit/lint targets).
   - Re-check the running app in the Pickforge browser session to confirm runtime behavior and zero client errors.
5. **Clean up and finalize evidence**:
   - Call `devserver_stop` so `ng serve` does not linger.
   - Record your explicit outcome (`evidence_outcome`) and destroy the Pickforge browser session (`session_destroy` or `pickforge-lab session destroy <id>`) so isolated Chrome exits and its evidence run finalizes (or record standalone evidence with `pickforge evidence record`).
