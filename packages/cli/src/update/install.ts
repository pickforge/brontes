import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { lock, LockBusy } from "./lock.js";
import {
  downloadUrl,
  isNewer,
  latestRelease,
  type Fetch,
  type Release,
} from "./release.js";

const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_OUTPUT_LIMIT = 4096;
const LOCK_FILE = ".pickforge-update.lock";
export const INSTALLER = "curl -fsSL https://pickforge.dev/install.sh | sh";
/** The npm package that releases publish. */
const PACKAGE = "@pickforge/brontes";
/** The npm package of releases before the rename. Kept for migration detection. */
const LEGACY_PACKAGE = "pickforge";
/** The names that the lab entry point can have in the `bin` folder. */
const LAB_BINS = ["brontes-lab", "pickforge-lab"];

/** A global install that a package manager owns. */
export interface Install {
  manager: "npm" | "bun";
  /** The npm prefix, or the bun install root. */
  root: string;
  /** Where `pickforge-lab` and the Rust binaries are. */
  binDir: string;
  packageRoot: string;
  /** The npm package that is installed: `PACKAGE` or `LEGACY_PACKAGE`. */
  packageName: string;
}

/**
 * A standalone bundle that `install.sh` put in `<root>/lib/brontes`, with its
 * commands linked from `<root>/bin`. It needs no Node.js on the host.
 */
export interface BundleInstall {
  manager: "bundle";
  /** The install folder, `~/.local` by default. */
  root: string;
  binDir: string;
  /** `<root>/lib/brontes`. */
  bundleRoot: string;
  /** `<bundleRoot>/app`, the npm package that runs. */
  packageRoot: string;
  /** The release target of the bundle, such as `linux-x86_64`. */
  target: string;
}

/** The marker file of a bundle, which also names its version. */
const BUNDLE_MARKER = "brontes-bundle.json";
const bundleSchema = z.object({
  format: z.literal(1),
  name: z.literal("brontes-bundle"),
  version: z.string(),
  target: z.literal("linux-x86_64"),
});
type BundleMarker = z.infer<typeof bundleSchema>;
/** Only the installer’s fixed command list can create or remove links. */
const BUNDLE_COMMANDS = [
  "brontes",
  "brontes-viewer",
  "brontes-lab",
  "brontes-mcp",
  "pickforge",
  "pickforge-viewer",
  "pickforge-lab",
  "pickforge-mcp",
];

export function readBundleMarker(bundleRoot: string): BundleMarker | undefined {
  try {
    const marker = path.join(bundleRoot, BUNDLE_MARKER);
    if (!fs.lstatSync(bundleRoot).isDirectory() || !fs.lstatSync(marker).isFile()) return undefined;
    return bundleSchema.parse(JSON.parse(fs.readFileSync(marker, "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * The bundle that `real` is the `app` folder of, when `<root>/bin` runs it.
 * The layout is `<root>/lib/brontes/app`.
 */
function findBundle(real: string): BundleInstall | undefined {
  const bundleRoot = path.dirname(real);
  const lib = path.dirname(bundleRoot);
  if (path.basename(real) !== "app" || path.basename(bundleRoot) !== "brontes" || path.basename(lib) !== "lib") {
    return undefined;
  }
  const marker = readBundleMarker(bundleRoot);
  if (marker === undefined) {
    return undefined;
  }
  const root = path.dirname(lib);
  const binDir = path.join(root, "bin");
  if (!fs.lstatSync(binDir).isDirectory()) return undefined;
  const runsThis = LAB_BINS.some((name) => ownedLink(binDir, name));
  if (!runsThis) {
    return undefined;
  }
  return { manager: "bundle", root, binDir, bundleRoot, packageRoot: real, target: marker.target };
}

/**
 * The standalone bundle that `packageRoot` belongs to (see `BundleInstall`),
 * or else the global npm or bun install that it is, by its place on disk:
 * `<prefix>/lib/node_modules/<package>` or
 * `<bun>/install/global/node_modules/<package>`, where the package is
 * `@pickforge/brontes` or the legacy `pickforge`. `undefined` for anything
 * else, such as a source checkout or a `node_modules` of a project, and when
 * neither `bin/brontes-lab` nor `bin/pickforge-lab` runs this package.
 */
export function findInstall(packageRoot: string): Install | BundleInstall | undefined {
  try {
    const real = fs.realpathSync(packageRoot);
    const bundle = findBundle(real);
    if (bundle !== undefined) {
      return bundle;
    }
    let packageName: string;
    let modules: string;
    if (path.basename(real) === "brontes" && path.basename(path.dirname(real)) === "@pickforge") {
      packageName = PACKAGE;
      modules = path.dirname(path.dirname(real));
    } else if (path.basename(real) === LEGACY_PACKAGE) {
      packageName = LEGACY_PACKAGE;
      modules = path.dirname(real);
    } else {
      return undefined;
    }
    if (path.basename(modules) !== "node_modules") {
      return undefined;
    }
    const parent = path.dirname(modules);
    const above = path.dirname(parent);
    let manager: Install["manager"];
    let root: string;
    if (path.basename(parent) === "lib") {
      manager = "npm";
      root = above;
    } else if (path.basename(parent) === "global" && path.basename(above) === "install") {
      manager = "bun";
      root = path.dirname(above);
    } else {
      return undefined;
    }
    const binDir = path.join(root, "bin");
    const entry = path.join(real, "dist", "pickforge-lab.js");
    const runsThis = LAB_BINS.some((name) => {
      try {
        return fs.realpathSync(path.join(binDir, name)) === entry;
      } catch {
        return false;
      }
    });
    if (!runsThis) {
      return undefined;
    }
    return { manager, root, binDir, packageRoot: real, packageName };
  } catch {
    return undefined;
  }
}

/** Runs the archive tool and returns its exit code. */
export type Run = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<number>;

/** The real `Run`. The output of the child goes to stderr, so stdout stays clean. */
export const runArchiveTool: Run = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", 2, 2] });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

export interface UpdateDeps {
  fetch: Fetch;
  publicKey: string;
  /** The version of the code that runs. */
  current: string;
  packageRoot: string;
  platform: string;
  arch: string;
  run: Run;
  env: NodeJS.ProcessEnv;
}

export type UpdateResult =
  | { status: "current"; version: string }
  | { status: "available"; current: string; latest: string; migration?: string }
  | { status: "updated"; from: string; to: string; kept: string[]; skipped: string[] };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What `<file> [args] --version` prints, or the reason it did not run. */
function versionOf(file: string, args: string[] = []): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args, "--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROBE_TIMEOUT_MS,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(0, PROBE_OUTPUT_LIMIT);
    });
    child.on("error", (error) => resolve(`no version: ${message(error)}`));
    child.on("close", (code) =>
      resolve(code === 0 ? output.trim() : `no version: exit code ${String(code)}`),
    );
  });
}

/** Takes the update lock of an install and returns the function that frees it. */
function lockInstall(binDir: string): () => void {
  try {
    return lock(path.join(binDir, LOCK_FILE));
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new Error(`another pickforge update is running (${error.message})`);
    }
    throw error;
  }
}

export const MIGRATE = `${INSTALLER} -s -- --migrate`;

export function supportsLab(platform: string, arch: string): boolean {
  return platform === "linux" && arch === "x64";
}

function ownedLink(binDir: string, name: string): boolean {
  const link = path.join(binDir, name);
  return fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    fs.readlinkSync(link) === path.join("..", "lib", "brontes", "bin", name);
}

function managedBundle(root: string, env: NodeJS.ProcessEnv): boolean {
  if (readBundleMarker(root) === undefined) return false;
  for (const home of [env.BRONTES_HOME, env.PICKFORGE_HOME, env.PICKLAB_HOME, env.HOME]) {
    if (!home || !fs.existsSync(home)) continue;
    const data = fs.realpathSync(home);
    if (data === root || data.startsWith(root + path.sep)) {
      throw new Error(`Move your data directory ${home} outside ${root} before continuing.`);
    }
  }
  return fs.readdirSync(root).every((entry) => [BUNDLE_MARKER, "app", "bin", "runtime"].includes(entry));
}

/** Only the standalone installer owns the bundle and its exact relative links. */
export function uninstall(packageRoot: string, dryRun: boolean): string[] {
  const install = findInstall(packageRoot);
  if (install?.manager !== "bundle") {
    throw new Error("Only a standalone Brontes installation can remove itself. No packages were changed.");
  }
  const { binDir, bundleRoot } = install;
  const unlock = dryRun ? undefined : lockInstall(binDir);
  try {
    if (!managedBundle(bundleRoot, process.env) || !LAB_BINS.some((name) => ownedLink(binDir, name))) {
      throw new Error("Unrecognized files in the installation. Nothing was removed.");
    }
    const links = BUNDLE_COMMANDS.filter((name) => ownedLink(binDir, name)).map((name) => path.join(binDir, name));
    const previous = `${bundleRoot}.prev`;
    const roots = managedBundle(previous, process.env) ? [previous, bundleRoot] : [bundleRoot];
    if (!dryRun) {
      for (const link of links) fs.unlinkSync(link);
      for (const root of roots) fs.rmSync(root, { recursive: true });
    }
    return [...links, ...roots];
  } finally {
    unlock?.();
  }
}

export async function update(deps: UpdateDeps, checkOnly: boolean): Promise<UpdateResult> {
  if (!supportsLab(deps.platform, deps.arch)) {
    throw new Error("The standalone lab is available only on Linux x86_64. Keep the existing package or run the lab on a supported host.");
  }
  const install = findInstall(deps.packageRoot);
  if (install === undefined) {
    throw new Error(`This copy cannot update itself. Install Brontes with ${INSTALLER}`);
  }
  if (install.manager !== "bundle" && !checkOnly) {
    throw new Error(`Package-managed install left intact. Migrate to standalone with ${MIGRATE}`);
  }
  const release = await latestRelease(deps.fetch, deps.publicKey, LOOKUP_TIMEOUT_MS);
  if (install.manager !== "bundle") {
    return isNewer(release.version, deps.current)
      ? { status: "available", current: deps.current, latest: release.version, migration: MIGRATE }
      : { status: "current", version: deps.current };
  }
  return updateBundle(deps, install, release, checkOnly);
}

/**
 * Brings a standalone bundle to `release`. The new bundle is downloaded,
 * checked against the signed manifest, unpacked and run next to the live one.
 * Only then does `<root>/lib/brontes` move to `brontes.prev` and the new one
 * take its place. When the new `brontes-lab` does not start from `<root>/bin`,
 * the old bundle goes back.
 */
async function updateBundle(
  deps: UpdateDeps,
  install: BundleInstall,
  release: Release,
  checkOnly: boolean,
): Promise<UpdateResult> {
  if (!isNewer(release.version, deps.current)) {
    return { status: "current", version: deps.current };
  }
  const asset = `brontes-bundle-${install.target}.tar.gz`;
  if (release.assets[asset] === undefined) {
    throw new Error(`update.json of ${release.version} has no ${asset}`);
  }
  if (checkOnly) {
    return { status: "available", current: deps.current, latest: release.version };
  }
  const unlock = lockInstall(install.binDir);
  try {
    // Another update can have finished since this process started.
    const onDisk = readBundleMarker(install.bundleRoot)?.version;
    if (onDisk === undefined || !managedBundle(install.bundleRoot, deps.env)) {
      throw new Error("Unrecognized installation. Nothing was changed.");
    }
    if (!isNewer(release.version, onDisk)) {
      return { status: "current", version: onDisk };
    }
    return await installBundle(deps, install, release, onDisk);
  } finally {
    unlock();
  }
}

async function stageBundle(deps: UpdateDeps, install: BundleInstall, release: Release, staging: string): Promise<string> {
  const asset = `brontes-bundle-${install.target}.tar.gz`;
  const entry = release.assets[asset];
  if (entry === undefined) {
    throw new Error(`update.json of ${release.version} has no ${asset}`);
  }
  const data = await deps.fetch(downloadUrl(release.version, asset), entry.size, DOWNLOAD_TIMEOUT_MS);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  if (data.length !== entry.size || sha256 !== entry.sha256) {
    throw new Error(`${asset} does not match update.json`);
  }
  const archive = path.join(staging, asset);
  fs.writeFileSync(archive, data);
  const code = await deps.run("tar", ["-xzf", archive, "-C", staging, "--no-same-owner"], deps.env);
  if (code !== 0) {
    throw new Error(`tar could not unpack ${asset}: exit code ${code}`);
  }
  const next = path.join(staging, "brontes");
  const marker = readBundleMarker(next);
  if (marker?.version !== release.version || marker.target !== install.target) {
    throw new Error(`${asset} is not the ${install.target} bundle of ${release.version}`);
  }
  await probeBundle(next, release.version);
  return next;
}

async function installBundle(
  deps: UpdateDeps,
  install: BundleInstall,
  release: Release,
  from: string,
): Promise<UpdateResult> {
  const staging = fs.mkdtempSync(path.join(path.dirname(install.bundleRoot), ".brontes-update-"));
  try {
    const next = await stageBundle(deps, install, release, staging);
    const { links, skipped } = missingCommandLinks(install, BUNDLE_COMMANDS);

    // The new bundle runs. Only now does anything of the install change.
    // The swap, the new links and the live check succeed together, or all go back.
    const previous = `${install.bundleRoot}.prev`;
    if (fs.lstatSync(previous, { throwIfNoEntry: false }) !== undefined) {
      if (!managedBundle(previous, deps.env)) throw new Error(`Leaving unrecognized backup ${previous} untouched`);
      fs.rmSync(previous, { recursive: true });
    }
    fs.renameSync(install.bundleRoot, previous);
    const linked: string[] = [];
    try {
      fs.renameSync(next, install.bundleRoot);
      for (const { link, target } of links) {
        fs.symlinkSync(target, link);
        linked.push(link);
      }
      const live = await versionOf(path.join(install.binDir, "brontes-lab"));
      if (live !== release.version) {
        throw new Error(`after the update, brontes-lab reported "${live}"; expected "${release.version}"`);
      }
    } catch (error) {
      for (const link of linked) {
        fs.rmSync(link, { force: true });
      }
      if (fs.lstatSync(install.bundleRoot, { throwIfNoEntry: false }) !== undefined) {
        fs.renameSync(install.bundleRoot, path.join(staging, "failed"));
      }
      fs.renameSync(previous, install.bundleRoot);
      throw new Error(`${message(error)}. ${from} was put back`);
    }
    return { status: "updated", from, to: release.version, kept: [previous], skipped };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Runs the commands of an unpacked bundle and compares their versions with `version`. */
async function probeBundle(bundleRoot: string, version: string): Promise<void> {
  const bin = path.join(bundleRoot, "bin");
  const checks: Array<[string, string[]]> = [
    ["brontes", [`brontes ${version}`, `pickforge ${version}`]],
    ["brontes-viewer", [`brontes-viewer ${version}`, `pickforge-viewer ${version}`]],
    ["brontes-lab", [version]],
    ["brontes-mcp", [version]],
  ];
  for (const [name, accepted] of checks) {
    const reported = await versionOf(path.join(bin, name));
    if (!accepted.includes(reported)) {
      throw new Error(`the new ${name} reported "${reported}"; expected "${accepted[0]}"`);
    }
  }
}

/**
 * The links to add in `<root>/bin` for the commands of the bundle that are not
 * there yet. It throws, before anything changes, when a command is a folder.
 */
function missingCommandLinks(install: BundleInstall, commands: string[]) {
  const links: Array<{ link: string; target: string }> = [];
  const skipped: string[] = [];
  for (const name of commands) {
    const link = path.join(install.binDir, name);
    const stat = fs.lstatSync(link, { throwIfNoEntry: false });
    if (stat?.isDirectory() === true) {
      throw new Error(`${link} is a directory, so the ${name} command cannot go there`);
    }
    if (stat !== undefined && !ownedLink(install.binDir, name)) {
      if (name === "brontes-lab") throw new Error(`Leaving unrelated command ${link} untouched`);
      skipped.push(link);
    }
    if (stat === undefined) {
      links.push({ link, target: path.join("..", "lib", "brontes", "bin", name) });
    }
  }
  return { links, skipped };
}
