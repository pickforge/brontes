import fs from "node:fs";
import path from "node:path";
import { runCommand } from "@pickforge/lab-core";
import { readBundleMarker } from "../update/install.js";
import { isNewer } from "../update/release.js";

function generation(root: string, store: string) {
  const relative = path.relative(store, root);
  if (!path.isAbsolute(root) || !/^[a-f0-9]{40}\.[a-zA-Z0-9]{8}\/lib\/brontes$/.test(relative)) return;
  const marker = readBundleMarker(root);
  if (!marker || !/^\d+\.\d+\.\d+-nightly\.[a-f0-9]{8}$/.test(marker.version)
      || !marker.version.endsWith(`.${relative.slice(0, 8)}`)) return;
  const stamp = fs.lstatSync(path.join(root, ".devloop-package"));
  if (!stamp.isFile() || stamp.uid !== process.getuid?.()) return;
  const runtime = path.join(root, "runtime/node");
  const cliEntry = path.join(root, "app/dist/pickforge-lab.js");
  const binary = path.join(root, "bin/brontes-viewer");
  for (const file of [runtime, cliEntry, binary]) {
    const stat = fs.lstatSync(file);
    if (fs.realpathSync(file) !== file || !stat.isFile() || stat.uid !== stamp.uid || (stat.mode & 0o022) !== 0) return;
  }
  return { runtime, cliEntry, binary, version: marker.version, installed: stamp.mtimeMs };
}

/** Resolve only siblings of the running immutable Devloop package. Never execute a path from session data. */
export function nextNightly(version: string, skip?: string) {
  if (!version.includes("-nightly.")) return;
  try {
    const root = path.dirname(path.dirname(process.execPath));
    const store = path.resolve(root, "../../..");
    const local = path.resolve(store, "../../..");
    if (path.basename(local) !== ".local" || store !== path.join(local, "share/devloop/pickforge")) return;
    const link = path.join(local, "lib/brontes");
    const target = fs.readlinkSync(link);
    if (target === root) return;
    const own = generation(root, store);
    if (!own || own.version !== version || own.runtime !== process.execPath || own.cliEntry !== process.argv[1]) return;
    const next = generation(target, store);
    if (!next || next.installed <= own.installed || next.version === skip || next.version === version) return;
    if (isNewer(version.split("-")[0]!, next.version.split("-")[0]!)) return;
    return next;
  } catch { return; }
}

export async function probeNightly(next: NonNullable<ReturnType<typeof nextNightly>>): Promise<boolean> {
  const probe = async (cmd: string, args: string[], expected: string) => {
    const result = await runCommand(cmd, [...args, "--version"], { timeoutMs: 3_000, maxOutputBytes: 1024 });
    return result.ok && !result.stdoutTruncated && result.stdout.trim() === expected;
  };
  return await probe(next.runtime, [next.cliEntry], next.version)
    && await probe(next.binary, [], `brontes-viewer ${next.version}`);
}
