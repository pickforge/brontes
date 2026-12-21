import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const packageDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Ship the passive viewer next to the bundled entry (pickforge/pickforge#207):
 * the page as `dist/viewer/page` and the pinned noVNC runtime with its
 * notices as `dist/viewer/novnc`. `resolveViewerAssets()` looks there first.
 * This runs after the build because `clean: true` empties `dist`.
 */
function copyViewerAssets(): void {
  const viewerDir = path.join(packageDir, "dist", "viewer");
  fs.rmSync(viewerDir, { recursive: true, force: true });
  for (const name of ["index.html", "viewer.js", "viewer.css"]) {
    const from = path.join(packageDir, "src", "viewer", "page", name);
    fs.cpSync(from, path.join(viewerDir, "page", name));
  }
  const require = createRequire(path.join(packageDir, "package.json"));
  // The package exports `./core/rfb.js`; its root is two levels up.
  const novncRoot = path.dirname(path.dirname(require.resolve("@novnc/novnc")));
  const novncOut = path.join(viewerDir, "novnc");
  for (const name of ["core", "vendor", "AUTHORS", "LICENSE.txt"]) {
    fs.cpSync(path.join(novncRoot, name), path.join(novncOut, name), { recursive: true });
  }
  const docsDir = path.join(novncRoot, "docs");
  for (const name of fs.readdirSync(docsDir).filter((file) => file.startsWith("LICENSE."))) {
    fs.cpSync(path.join(docsDir, name), path.join(novncOut, "docs", name));
  }
}

/**
 * Ship the browser supervisor next to the bundled entry (pickforge/pickforge#459).
 * It runs as its own Node process, so `resolveSupervisorScript()` finds it as
 * `dist/supervisor-main.js`. It imports only Node built-ins and `ws`. The proxy
 * egress bridge (#631) ships the same way as `dist/egress-bridge-main.js` and
 * imports only Node built-ins.
 */
function copySupervisorScript(): void {
  fs.copyFileSync(
    path.join(packageDir, "..", "browser", "src", "supervisor-main.js"),
    path.join(packageDir, "dist", "supervisor-main.js"),
  );
  fs.copyFileSync(
    path.join(packageDir, "..", "browser", "src", "egress-bridge-main.js"),
    path.join(packageDir, "dist", "egress-bridge-main.js"),
  );
  for (const file of ["extension", "native.cjs", "extension-broker.mjs"]) {
    fs.cpSync(path.join(packageDir, "..", "browser", "src", file),
      path.join(packageDir, "dist", file), { recursive: true });
  }
}

/**
 * Ship the browser container build context (#621) next to the bundled entry.
 * `resolveBrowserContainerContext()` finds it as `dist/browser-container`.
 */
function copyBrowserContainerContext(): void {
  fs.cpSync(
    path.join(packageDir, "..", "browser", "src", "browser-container"),
    path.join(packageDir, "dist", "browser-container"),
    { recursive: true },
  );
}

/**
 * Ship the pipe-gated writable VNC launcher next to the bundled entry (#369).
 * `resolveVncGateScript()` finds it as `dist/vnc-gate-main.js`.
 */
function copyVncGateScript(): void {
  fs.copyFileSync(
    path.join(packageDir, "..", "desktop-linux", "src", "vnc-gate-main.js"),
    path.join(packageDir, "dist", "vnc-gate-main.js"),
  );
}

function copyRemoteAssets(): void {
  const remoteDir = path.join(packageDir, "dist", "remote", "page");
  fs.rmSync(remoteDir, { recursive: true, force: true });
  for (const name of ["index.html", "remote.js", "remote.css"]) {
    const from = path.join(packageDir, "src", "remote", "page", name);
    fs.cpSync(from, path.join(remoteDir, name));
  }
}

export default defineConfig({
  entry: ["src/pickforge-lab.ts", "src/pickforge-mcp.ts"],
  format: ["esm"],
  platform: "node",
  clean: true,
  sourcemap: true,
  noExternal: [/^@pickforge\//],
  onSuccess: async () => {
    copyViewerAssets();
    fs.cpSync(path.join(packageDir, "src", "macos"), path.join(packageDir, "dist", "macos"), { recursive: true });
    copyRemoteAssets();
    copySupervisorScript();
    copyBrowserContainerContext();
    copyVncGateScript();
  },
});
