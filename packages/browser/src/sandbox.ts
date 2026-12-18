import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSandboxCommand,
  sandboxExecutableBinds,
  type EnvLike,
  type SandboxBinaries,
  type SandboxNetworkMode,
  type SandboxResolvConf,
} from "@pickforge/lab-core";

/**
 * Lightweight Linux namespace sandbox (`bwrap` + `pasta`) for browser sessions
 * (#631). Runs the pinned/host Chromium binary inside private user, mount,
 * PID, IPC, UTS, and network namespaces with Chrome's own sandbox kept on.
 */

export const SANDBOX_PROFILE_DIR = "/home/lab-profile";
export const SANDBOX_PIPE_SHIM_TARGET = "/tmp/pickforge-pipe-shim";

/** What the supervisor needs to spawn CDP and plain Chromium inside the sandbox. */
export interface BrowserSandboxSpec {
  /** Args for `binary` (`pasta` or `bwrap`) up to and including Chrome (via pipe shim). */
  cdpArgs: string[];
  /** Args for `binary` (`pasta` or `bwrap`) up to and including Chrome (plain mode, no pipe). */
  plainArgs: string[];
}

export interface BrowserSandboxSpecOptions {
  binaries: SandboxBinaries;
  sessionId: string;
  display: string;
  homeDir: string;
  profileDir: string;
  chromeBinary: string;
  pipeShimPath: string;
  network?: SandboxNetworkMode;
  resolvConf?: SandboxResolvConf;
  /** Host port behind sandbox port 1080 when `network` is `"forward"`. */
  forwardPort?: number;
  /** Host files hidden from the sandbox (see `BuildSandboxCommandOptions.maskFiles`). */
  maskFiles?: readonly string[];
  sourceEnv?: EnvLike;
  uid?: number;
  gid?: number;
}

/** Locate the executable pipe shim next to the bundled module or in `src`. */
export function resolveBrowserPipeShim(moduleUrl: string = import.meta.url): string {
  const shim = path.join(path.dirname(fileURLToPath(moduleUrl)), "pickforge-pipe-shim");
  if (!fs.existsSync(shim)) {
    throw new Error(`Browser sandbox pipe shim is missing: ${shim}`);
  }
  return shim;
}

/**
 * Build both the CDP (stdin/stdout -> fd 3/4 via shim) and plain (human
 * takeover) sandbox commands for a browser session. Both share the same outer
 * binary (`pasta` or `bwrap`) and deterministic hostname so Chrome's profile
 * lock stays consistent across Take Control relaunches.
 */
export function buildBrowserSandboxSpec(opts: BrowserSandboxSpecOptions): {
  binaryPath: string;
  spec: BrowserSandboxSpec;
} {
  const shared = {
    binaries: opts.binaries,
    sessionId: opts.sessionId,
    display: opts.display,
    homeDir: opts.homeDir,
    ...(opts.network === undefined ? {} : { network: opts.network }),
    ...(opts.resolvConf === undefined ? {} : { resolvConf: opts.resolvConf }),
    ...(opts.forwardPort === undefined ? {} : { forwardPort: opts.forwardPort }),
    ...(opts.maskFiles === undefined ? {} : { maskFiles: opts.maskFiles }),
    ...(opts.sourceEnv === undefined ? {} : { sourceEnv: opts.sourceEnv }),
    ...(opts.uid === undefined ? {} : { uid: opts.uid }),
    ...(opts.gid === undefined ? {} : { gid: opts.gid }),
    binds: [
      { source: opts.profileDir, target: SANDBOX_PROFILE_DIR, mode: "rw" as const },
      { source: opts.pipeShimPath, target: SANDBOX_PIPE_SHIM_TARGET, mode: "ro" as const },
      ...sandboxExecutableBinds(opts.chromeBinary),
    ],
  };
  const cdp = buildSandboxCommand({
    ...shared,
    command: SANDBOX_PIPE_SHIM_TARGET,
    args: [opts.chromeBinary],
  });
  const plain = buildSandboxCommand({
    ...shared,
    command: opts.chromeBinary,
    args: [],
  });
  return {
    binaryPath: cdp.command,
    spec: { cdpArgs: cdp.args, plainArgs: plain.args },
  };
}
