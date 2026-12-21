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

export interface BrowserSandboxSpec {
  /** Args for pasta or bwrap up to and including Chrome. */
  plainArgs: string[];
}

export interface BrowserSandboxSpecOptions {
  binaries: SandboxBinaries;
  sessionId: string;
  display: string;
  homeDir: string;
  profileDir: string;
  chromeBinary: string;
  network?: SandboxNetworkMode;
  resolvConf?: SandboxResolvConf;
  /** Host port behind sandbox port 1080 when `network` is `"forward"`. */
  forwardPort?: number;
  /** Host files hidden from the sandbox (see `BuildSandboxCommandOptions.maskFiles`). */
  maskFiles?: readonly string[];
  sourceEnv?: EnvLike;
  /** Session extension and native messaging host, mounted read-only. */
  extraBinds?: readonly { source: string; target: string }[];
  uid?: number;
  gid?: number;
}

export function buildBrowserSandboxSpec(opts: BrowserSandboxSpecOptions): {
  binaryPath: string;
  spec: BrowserSandboxSpec;
} {
  const plain = buildSandboxCommand({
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
      { source: opts.profileDir, target: SANDBOX_PROFILE_DIR, mode: "rw" },
      ...sandboxExecutableBinds(opts.chromeBinary),
      ...(opts.extraBinds ?? []).map((bind) => ({ ...bind, mode: "ro" as const })),
    ],
    command: opts.chromeBinary,
    args: [],
  });
  return {
    binaryPath: plain.command,
    spec: { plainArgs: plain.args },
  };
}
