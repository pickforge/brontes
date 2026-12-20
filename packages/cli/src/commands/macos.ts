import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOnPath, pickforgeHome, runCommand, withAgentPermit } from "@pickforge/lab-core";
import { runReported, type BaseCliOptions } from "./shared.js";

interface MacOptions extends BaseCliOptions {
  node?: string;
  user?: string;
  simulator?: string;
  project?: string;
  scheme?: string;
  revision?: string;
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

function remoteCommand({ project, scheme, revision }: MacOptions): string {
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
  const source = revision ? '"$work"' : '"$HOME"';
  const target = option
    ? `/usr/bin/xcodebuild ${option} ${source}/'${project}'`
    : `cd ${source}/'${project}' && /usr/bin/xcodebuild`;
  const prepare = revision
    ? `umask 077 && work=$(/usr/bin/mktemp -d /tmp/brontes-ci.XXXXXXXX) && ` +
      `trap '/bin/rm -rf "$work"' EXIT && /usr/bin/base64 -D | /usr/bin/tar -xzf - -C "$work" && `
    : "";
  return prepare + check + ` && ${target} -scheme '${scheme}'` +
    (revision ? ' -derivedDataPath "$work/.derived"' : "") +
    " -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build";
}

async function archive(revision: string) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Specify the full Git commit SHA.");
  const result = await runCommand("git", ["--no-replace-objects", "archive", "--format=tar.gz", revision + "^{commit}"], {
    binary: true, timeoutMs: 60_000, maxOutputBytes: 64 * 1024 * 1024,
  });
  if (!result.ok || result.stdoutTruncated || !result.stdoutBuffer.length) {
    throw new Error("Cannot archive the commit. Run in the repository root and keep the archive within 64 MiB.");
  }
  return result.stdoutBuffer.toString("base64");
}

type MacAction = "use" | "doctor" | "build" | "view" | "simulators";
type Target = { node: string; user: string };

async function targetFor(opts: MacOptions): Promise<Target> {
  let { node, user } = opts;
  if (node === undefined && user === undefined) {
    try {
      ({ node, user } = JSON.parse(await readFile(path.join(pickforgeHome(), "mac.json"), "utf8")));
    } catch {
      throw new Error("Choose a default with macos use --node ID --user NAME.");
    }
  }
  if (typeof node !== "string" || !node || typeof user !== "string" ||
      !/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || user === "root") {
    throw new Error("Specify a node ID and a non-root macOS username together.");
  }
  return { node, user };
}

async function setDefault(target: Target) {
  const home = pickforgeHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(home, ".mac-"));
  try {
    const staged = path.join(dir, "target");
    await writeFile(staged, JSON.stringify(target), { mode: 0o600, flag: "wx" });
    await rename(staged, path.join(home, "mac.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withMac<T>(target: Target, build: boolean, use: (ssh: string, args: string[]) => Promise<T>) {
  const { ip, key } = await resolveMac(target.node);
  const ssh = findOnPath("ssh");
  if (!ssh) throw new Error("OpenSSH client not found on the local PATH.");
  const dir = await mkdtemp("/tmp/brontes-mac-");
  try {
    const hosts = dir + "/known_hosts";
    await writeFile(hosts, `${ip} ${key}\n`, { mode: 0o600, flag: "wx" });
    return await use(ssh, [
      "-F", "/dev/null", "-T", "-e", "none",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + hosts,
      "-o", "IdentityAgent=none", "-o", "PubkeyAuthentication=no",
      "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
      "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10", "-o", build ? "ServerAliveCountMax=6" : "ServerAliveCountMax=2",
      target.user + "@" + ip,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function openView(ssh: string, args: string[], simulator?: string) {
  const python = findOnPath("python3");
  if (!python) throw new Error("Python 3 with GTK 3 and PyGObject is required on Linux.");
  if (simulator) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(simulator)) {
      throw new Error("Select an available device UDID from macos simulators.");
    }
    const launch = `/bin/bash -c '/usr/bin/xcrun simctl bootstatus ${simulator} -b && ` +
      `for app in "$(/usr/bin/xcode-select -p)/Applications/Simulator.app" /Applications/Xcode*.app/Contents/Developer/Applications/Simulator.app; do ` +
      `if [ -d "$app" ]; then /usr/bin/open "$app" --args -CurrentDeviceUDID ${simulator}; exit $?; fi; done; exit 1'`;
    const boot = await runCommand(ssh, [...args, launch], { timeoutMs: 300_000 });
    if (!boot.ok) throw new Error("Cannot boot the selected simulator or open Simulator.app.");
  }
  const { createDesktopSession, destroyDesktopSession, ensureDesktopSessionIsolation, execApp } =
    await import("@pickforge/lab-desktop-linux");
  const session = await createDesktopSession({ projectDir: process.cwd(), width: 1280, height: 800,
    title: simulator ? "Mac · iOS Simulator" : "Mac · Desktop" });
  try {
    const client = fileURLToPath(new URL("./macos/view.py", import.meta.url));
    await withAgentPermit(session.id, process.env, async () => {
      const isolation = await ensureDesktopSessionIsolation(session.id);
      await execApp({ ...isolation, command: python, args: ["-I", client, ssh, ...args],
        display: session.display, logDir: session.logDir, windowTimeoutMs: 120_000 });
    });
    return { data: { sessionId: session.id }, lines: [session.id] };
  } catch {
    await destroyDesktopSession(session.id);
    throw new Error("Mac display unavailable. Check Swift, Screen Recording, Accessibility and Linux GTK 3.");
  }
}

function simulators(stdout: string) {
  const { devices } = JSON.parse(stdout.split(marker).at(-1)!) as { devices: Record<string, { name: string; udid: string; state: string }[]> };
  const list = Object.entries(devices).filter(([runtime]) => runtime.includes(".iOS-"))
    .flatMap(([runtime, entries]) => entries.map(({ name, udid, state }) => ({
      name: name.replace(/[^a-zA-Z0-9 ()._-]/g, "").slice(0, 80), udid,
      runtime: runtime.split(".iOS-")[1], booted: state === "Booted",
    }))).filter((item) => /^[a-f0-9-]{36}$/i.test(item.udid) && /^[0-9-]+$/.test(item.runtime));
  return { data: { devices: list }, lines: list.map(d => `${d.udid}  ${d.name} iOS ${d.runtime}${d.booted ? " (booted)" : ""}`) };
}

export async function runMac(opts: MacOptions, action: MacAction): Promise<number> {
  return runReported(opts, async () => {
    const target = await targetFor(opts);
    const command = action === "simulators" ? `printf '\\n${marker}\\n' && /usr/bin/xcrun simctl list devices available --json` : remoteCommand(opts);
    const input = opts.revision === undefined ? undefined : await archive(opts.revision);
    return withMac(target, action === "build", async (ssh, args) => {
      if (action === "view") return openView(ssh, args, opts.simulator);
      const result = await runCommand(ssh, [...args, command],
        { input, timeoutMs: opts.project ? 1_200_000 : 60_000, maxOutputBytes: 256 * 1024 });
      if (result.timedOut) throw new Error("Mac operation timed out. Check whether the VM is awake.");
      if (!result.ok) throw new Error(result.code === 255
        ? "Tailscale SSH failed. Check connectivity, node identity, SSH policy and account."
        : "Remote Xcode check or build failed. Inspect the project on the Mac.");
      // Never relay arbitrary build logs, shell banners or remote environment values.
      if (opts.project) return { data: { built: true }, lines: ["iOS Simulator build succeeded."] };
      if (action === "simulators") return simulators(result.stdout);
      const report = parseDoctor(result.stdout);
      if (action === "use") await setDefault(target);
      return report;
    });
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
