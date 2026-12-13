---
name: pickforge-nextjs
description: >-
  Start a Next.js 16+ dev server, open it in a Pickforge browser session, read
  live build and runtime errors through next-devtools-mcp, fix the cause, and
  record bounded evidence.
---

<!-- pickforge-managed: pickforge-nextjs -->

# Pickforge Next.js 16+ workflow

1. Protect pre-existing work. Inspect the current Git state and relevant Next.js
   routes, layouts, components, and configuration before changing anything.
2. Start the project's Next.js 16+ dev server (for example `npm run dev`,
   `pnpm dev`, or `bun run dev`) and confirm the localhost port it listens on.
   Next.js 16 exposes its built-in MCP endpoint at `/_next/mcp`.
3. Open the running dev server URL in a Pickforge browser session
   (`pickforge-lab` / Chrome DevTools MCP) and reproduce the target user flow.
   Next.js runtime error inspection (`get_errors`) and `get_page_metadata`
   require an active browser session connected to the dev server.
4. Inspect framework errors and runtime state via the `pickforge-nextjs` MCP
   server (`next-devtools-mcp`):
   - Call `nextjs_index` (passing the `port` confirmed when you started the dev
     server if multiple servers may be running) to discover the server's
     `/_next/mcp` tools.
   - Call `nextjs_call` with `port` set to that dev server's port and
     `toolName: "get_errors"` to read build, global, and browser runtime errors
     with source-mapped stack traces.
   - Use `nextjs_call` on the same `port` with `get_compilation_issues`,
     `get_page_metadata`, `get_logs`, or `get_routes` when needed to isolate
     compile or routing failures.
5. Make the smallest source-only fix. Re-trigger the route in the browser
   session and call `nextjs_call` with that same `port` and
   `toolName: "get_errors"` again to verify zero framework errors remain.
   Review every screenshot before recording: Pickforge cannot redact secret or
   private pixels.
6. Record the complete bounded evidence envelope in one call:

   ```sh
   pickforge evidence record --project-dir "$PWD" --input - <<'JSON'
   {
     "schemaVersion": 4,
     "scenario": "Dashboard route renders without Next.js runtime errors",
     "outcome": "passed",
     "before": {"summary":"Route failed with a runtime error in get_errors.","observations":[{"label":"Next.js errors","value":"1 runtime error"}],"artifacts":[]},
     "steps": [
       {"label":"Fix applied","summary":"Updated component and reloaded route in Pickforge browser session.","observations":[{"label":"Next.js errors","value":"0 errors"}],"artifacts":[]}
     ],
     "after": {"summary":"Dashboard renders cleanly with zero runtime or build errors.","observations":[{"label":"Next.js errors","value":"0 errors"}],"artifacts":[]},
     "sourceChanges": ["app/dashboard/page.tsx"],
     "checks": [
       {"name":"next-devtools get_errors","status":"passed","summary":"get_errors reported zero build or runtime errors.","step":"Fix applied"}
     ],
     "limitations": []
   }
   JSON
   ```

   Never guess unobserved values; omit them so Pickforge records `unknown`.

If `node`, `npx`, the Next.js dev server, or the browser runtime is unavailable,
name that exact capability and run `pickforge doctor`; never fabricate evidence.
