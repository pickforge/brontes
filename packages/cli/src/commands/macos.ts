import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { findOnPath, runCommand } from "@pickforge/lab-core";
import { runReported, type BaseCliOptions } from "./shared.js";

interface MacOptions extends BaseCliOptions {
  node: string;
  user: string;
  project?: string;
  scheme?: string;
}

interface Peer {
  ID: string;
  OS: string;
  Online: boolean;
  Expired?: boolean;
  Tags?: string[];
  TailscaleIPs?: string[];
  sshHostKeys?: string[];
}

async function resolveMac(id: string) {
  const status = await runCommand("tailscale", ["status", "--json"], { timeoutMs: 5000 });
  if (!status.ok || status.stdoutTruncated) throw new Error("Cannot read local Tailscale status.");
  return selectMac(status.stdout, id);
}

function selectMac(json: string, id: string) {
  let state: { BackendState: string; Peer?: Record<string, Peer> };
  try {
    state = JSON.parse(json);
  } catch {
    throw new Error("Invalid Tailscale status.");
  }
  if (!state || typeof state !== "object") throw new Error("Invalid Tailscale status.");
  const matches = Object.values(state.Peer ?? {}).filter((peer) => peer?.ID === id);
  const peer = matches[0];
  if (!id.trim() || state.BackendState !== "Running" || matches.length !== 1 ||
      peer.OS !== "macOS" || peer.Online !== true || peer.Expired ||
      !Array.isArray(peer.Tags) || !peer.Tags.includes("tag:brontes-mac")) {
    throw new Error("Expected one online macOS node with this ID and tag:brontes-mac.");
  }
  return sshEndpoint(peer);
}

function sshEndpoint(peer: Peer) {
  const addresses = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : [];
  const keys = Array.isArray(peer.sshHostKeys) ? peer.sshHostKeys : [];
  const ip = addresses.find((address) => {
    if (typeof address !== "string") return false;
    const second = Number(address.split(".")[1]);
    return isIPv4(address) && address.startsWith("100.") && second >= 64 && second <= 127;
  });
  const key = keys.filter((value) => typeof value === "string").map((value) => value.trim())
    .find((value) => /^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(value));
  if (!ip || !key) throw new Error("Missing tailnet IPv4 address or Tailscale SSH host key.");
  return { ip, key };
}

const marker = "__BRONTES_XCODE__";

function remoteCommand({ project, scheme }: MacOptions): string {
  const check = "/usr/bin/sw_vers -productVersion && /usr/bin/xcodebuild -version" +
    " && /usr/bin/xcrun --sdk iphonesimulator --show-sdk-version";
  if (project === undefined && scheme === undefined) {
    return `printf '\\n${marker}\\n' && ${check} && /usr/bin/xcrun simctl list runtimes`;
  }
  // OpenSSH passes a single command to the remote login shell.
  if (!project || !project.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(part)) ||
      !scheme || !/^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(scheme)) {
    throw new Error("Use a relative project directory and a plain Xcode scheme name.");
  }
  const option = project.endsWith(".xcworkspace") ? "-workspace"
    : project.endsWith(".xcodeproj") ? "-project" : undefined;
  const target = option
    ? `/usr/bin/xcodebuild ${option} "$HOME"/'${project}'`
    : `cd "$HOME"/'${project}' && /usr/bin/xcodebuild`;
  return check + ` && ${target} -scheme '${scheme}'` +
    " -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build";
}

export async function runMac(opts: MacOptions): Promise<number> {
  return runReported(opts, async () => {
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(opts.user) || opts.user === "root") {
      throw new Error("Specify a non-root macOS username.");
    }
    const command = remoteCommand(opts);
    const { ip, key } = await resolveMac(opts.node);
    const ssh = findOnPath("ssh");
    if (!ssh) throw new Error("OpenSSH client not found on the local PATH.");
    // Pin this node's public key for this invocation, even if its IP is reassigned.
    const dir = await mkdtemp("/tmp/brontes-mac-");
    try {
      const hosts = dir + "/known_hosts";
      await writeFile(hosts, `${ip} ${key}\n`, { mode: 0o600, flag: "wx" });
      const result = await runCommand(ssh, [
        "-F", "/dev/null", "-T", "-e", "none",
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + hosts,
        "-o", "IdentityAgent=none", "-o", "PubkeyAuthentication=no",
        "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
        "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10", "-o", opts.project ? "ServerAliveCountMax=6" : "ServerAliveCountMax=2",
        opts.user + "@" + ip, command,
      ], { timeoutMs: opts.project ? 1_200_000 : 60_000, maxOutputBytes: 256 * 1024 });
      if (result.timedOut) throw new Error("Mac operation timed out. Check whether the VM is awake.");
      if (!result.ok) throw new Error(result.code === 255
        ? "Tailscale SSH failed. Check connectivity, node identity, SSH policy and account."
        : "Remote Xcode check or build failed. Inspect the project on the Mac.");
      // Never relay arbitrary build logs, shell banners or remote environment values.
      if (opts.project) return { data: { built: true }, lines: ["iOS Simulator build succeeded."] };
      return parseDoctor(result.stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

function parseDoctor(output: string) {
  const lines = output.trim().split("\n");
  const start = lines.lastIndexOf(marker);
  if (start < 0) throw new Error("Missing Xcode diagnostic output.");
  const [macOS, xcode, build, sdk, ...rest] = lines.slice(start + 1);
  const version = /^\d+(?:\.\d+){0,3}$/;
  if (!version.test(macOS) || !/^Xcode \d+[.\d]*$/.test(xcode) ||
      !/^Build version [a-zA-Z0-9]+$/.test(build) || !version.test(sdk)) {
    throw new Error("Unexpected macOS or Xcode version output.");
  }
  const runtimes = rest.flatMap((line) => line.match(/^iOS (\d+(?:\.\d+)+) \(.*\) - com\.apple\.CoreSimulator\.SimRuntime\.iOS-[\d-]+$/)?.[1] ?? []);
  return { data: { macOS, xcode, build, sdk, runtimes },
    lines: [`macOS ${macOS}`, xcode, build, `iOS Simulator SDK ${sdk}`, `iOS runtimes: ${runtimes.join(", ") || "none"}`] };
}
