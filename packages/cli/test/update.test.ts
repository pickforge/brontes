import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpdate } from "../src/commands/update.js";
import { buildProgram, withoutNotice } from "../src/program.js";
import { findInstall, runArchiveTool, uninstall, update, type UpdateDeps } from "../src/update/install.js";
import { afterCommand, updateStatus, type NoticeDeps } from "../src/update/notice.js";
import {
  downloadUrl,
  httpsFetch,
  isNewer,
  MANIFEST_URL,
  UPDATE_PUBLIC_KEY,
  type Fetch,
} from "../src/update/release.js";

// The fixtures are release 9.9.9: a manifest that real minisign signed with a
// throwaway key, and the two "binaries" it names, which are shell scripts.
const FIXTURES = fileURLToPath(new URL("./fixtures/update/", import.meta.url));
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));
// update.pub is a minisign public file: a comment line, then the key.
const TEST_KEY = fixture("update.pub").toString("utf8").trim().split("\n")[1] ?? "";
const DAY_MS = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-update-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** An in-memory release server. `requests` lists the URLs that were read. */
function server(overrides: Record<string, Buffer> = {}) {
  const files: Record<string, Buffer> = {
    [MANIFEST_URL]: fixture("update.json"),
    [downloadUrl("9.9.9", "update.json.minisig")]: fixture("update.json.minisig"),
    [downloadUrl("9.9.9", "pickforge-linux-x86_64")]: fixture("pickforge-linux-x86_64"),
    [downloadUrl("9.9.9", "pickforge-viewer-linux-x86_64")]: fixture(
      "pickforge-viewer-linux-x86_64",
    ),
    ...overrides,
  };
  const requests: string[] = [];
  const fetch: Fetch = async (url, limit) => {
    requests.push(url);
    const body = files[url];
    if (body === undefined || body.length > limit) {
      throw new Error(`${url} is missing or larger than ${limit} bytes`);
    }
    return body;
  };
  return { fetch, requests };
}

function script(file: string, line: string): void {
  fs.writeFileSync(file, `#!/bin/sh\necho "${line}"\n`, { mode: 0o755 });
}

/**
 * A global install of 0.7.1 in the layout of npm or bun: the
 * `@pickforge/brontes` package, or with `legacy` the `pickforge` package.
 */
function install(
  manager: "npm" | "bun",
  binaries = ["pickforge", "pickforge-viewer"],
  legacy = false,
) {
  const root = path.join(dir, manager);
  const modules =
    manager === "npm"
      ? path.join(root, "lib", "node_modules")
      : path.join(root, "install", "global", "node_modules");
  const packageRoot = legacy
    ? path.join(modules, "pickforge")
    : path.join(modules, "@pickforge", "brontes");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  fs.mkdirSync(binDir);
  const write = (version: string): void => {
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ version }));
    fs.writeFileSync(
      path.join(packageRoot, "dist", "pickforge-lab.js"),
      `console.log("${version}");\n`,
    );
  };
  write("0.7.1");
  fs.symlinkSync(
    path.join(packageRoot, "dist", "pickforge-lab.js"),
    path.join(binDir, "pickforge-lab"),
  );
  for (const name of binaries) {
    script(path.join(binDir, name), `${name} 0.7.1`);
  }
  const run = vi.fn(async () => 0);
  const deps: UpdateDeps = {
    fetch: server().fetch,
    publicKey: TEST_KEY,
    current: "0.7.1",
    packageRoot,
    platform: "linux",
    arch: "x64",
    run,
    env: {},
  };
  return { root, binDir, deps, run };
}

const read = (file: string): string => fs.readFileSync(file, "utf8");

const SIGNATURE_URL = downloadUrl("9.9.9", "update.json.minisig");
/** The signature of the fixture, with its four lines changed. */
function signature(change: (lines: string[]) => Array<string | undefined>): Buffer {
  const lines = fixture("update.json.minisig").toString("utf8").split("\n");
  return Buffer.from(change(lines).join("\n"));
}

describe("isNewer", () => {
  it.each([
    ["0.8.0", "0.7.1", true],
    ["0.7.1", "0.7.1", false],
    ["0.7.0", "0.7.1", false],
    ["0.10.0", "0.9.9", true],
    ["0.8.0", "0.8.0-beta.1", true],
    ["0.9.0-beta.1", "0.7.1", false],
    ["0.9", "0.7.1", false],
  ])("%s over %s is %s", (candidate, current, expected) => {
    expect(isNewer(candidate, current)).toBe(expected);
  });
});

describe("pickforge-lab update", () => {
  it("does not follow a redirect to a URL that is not HTTPS, and stops at the size limit", async () => {
    const answer = (status: number, headers: Record<string, string>, body = "") =>
      vi.spyOn(https, "get").mockImplementation(((
        _url: unknown,
        _options: unknown,
        callback: (response: unknown) => void,
      ) => {
        const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers });
        queueMicrotask(() => callback(response));
        return new EventEmitter();
      }) as never);

    const request = answer(302, { location: "http://localhost/update.json" });
    await expect(httpsFetch("test")(MANIFEST_URL, 10, 1000)).rejects.toThrow("not HTTPS");
    expect(request).toHaveBeenCalledTimes(1);

    answer(200, {}, "x".repeat(11));
    await expect(httpsFetch("test")(MANIFEST_URL, 10, 1000)).rejects.toThrow("larger than 10 bytes");
  });

  it.each(["npm", "bun"] as const)("keeps both forms of a %s install intact and gives explicit migration instructions", async (manager) => {
    const { binDir, deps, run } = install(manager, ["pickforge"], true);
    const unrelated = path.join(binDir, "brontes-lab");
    fs.symlinkSync("unrelated", unrelated);
    expect(await update(deps, true)).toMatchObject({ status: "available", migration: expect.stringContaining("--migrate") });
    await expect(update(deps, false)).rejects.toThrow("https://pickforge.dev/install.sh | sh -s -- --migrate");
    await expect(update({ ...deps, arch: "arm64" }, false)).rejects.toThrow("only on Linux x86_64");
    expect(() => uninstall(deps.packageRoot, false)).toThrow("No packages were changed");
    expect(run).not.toHaveBeenCalled();
    expect(read(path.join(binDir, "pickforge"))).toContain("0.7.1");
    expect(fs.readlinkSync(unrelated)).toBe("unrelated");
    expect(read(path.join(deps.packageRoot, "package.json"))).toContain("0.7.1");
  });

  it.each([
    [
      "an edited manifest",
      { [MANIFEST_URL]: Buffer.concat([fixture("update.json"), Buffer.from(" ")]) },
      TEST_KEY,
      "does not match update.json",
    ],
    ["a signature from another key", {}, UPDATE_PUBLIC_KEY, "from another key"],
    [
      "a changed trusted comment",
      { [SIGNATURE_URL]: signature((lines) => [lines[0], lines[1], `${lines[2]}!`, lines[3]]) },
      TEST_KEY,
      "does not match update.json",
    ],
    [
      "a signature that is not prehashed",
      {
        [SIGNATURE_URL]: signature((lines) => {
          const legacy = Buffer.from(lines[1] ?? "", "base64");
          legacy.write("Ed", "latin1");
          return [lines[0], legacy.toString("base64"), lines[2], lines[3]];
        }),
      },
      TEST_KEY,
      "not a prehashed signature",
    ],
  ])("refuses %s and changes nothing", async (_name, overrides, publicKey, reason) => {
    const { binDir, deps, run } = install("npm");
    const before = read(path.join(binDir, "pickforge"));

    await expect(
      update({ ...deps, fetch: server(overrides).fetch, publicKey }, true),
    ).rejects.toThrow(reason);

    expect(run).not.toHaveBeenCalled();
    expect(read(path.join(binDir, "pickforge"))).toBe(before);
    expect(fs.readdirSync(binDir).sort()).toEqual(["pickforge", "pickforge-lab", "pickforge-viewer"]);
  });

  it("refuses an install that no package manager owns", async () => {
    const { deps } = install("npm");
    const checkout = path.join(dir, "checkout", "packages", "cli");
    fs.mkdirSync(checkout, { recursive: true });

    await expect(update({ ...deps, packageRoot: checkout }, true)).rejects.toThrow(
      "This copy cannot update itself",
    );
  });

  it("prints the result and records it for the notice", async () => {
    const { packageRoot } = bundleInstall();
    const deps = {
      ...bundleRelease(bundleArchive()), packageRoot, current: "0.7.1", platform: "linux", arch: "x64", run: runArchiveTool,
    };
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    const env = { PICKFORGE_HOME: home };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await runUpdate({ check: true }, { ...deps, env })).toBe(0);
    expect(log).toHaveBeenLastCalledWith(
      "pickforge 9.9.9 is available (this is 0.7.1); run 'brontes update'",
    );
    expect(updateStatus(env, "0.7.1", true)).toContain("pickforge 9.9.9 is available");

    expect(await runUpdate({}, { ...deps, env })).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toContain("updated pickforge 0.7.1 to 9.9.9");
    expect(await runUpdate({}, { ...deps, env, current: "9.9.9" })).toBe(0);
    expect(log).toHaveBeenLastCalledWith("pickforge 9.9.9 is up to date");
    expect(updateStatus(env, "9.9.9", true)).toBe("up to date at the last check");
    expect(updateStatus(env, "9.9.9", false)).toBe("checks are off (this is not a global install)");
  });
});

/** A minisign key pair, and the prehashed signature that `minisign -S -H` makes. */
function minisignKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const id = crypto.randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const sign = (message: Buffer): Buffer => {
    const digest = crypto.createHash("blake2b512").update(message).digest();
    const signed = crypto.sign(null, digest, privateKey);
    const comment = "timestamp:1 file:update.json hashed";
    const global = crypto.sign(null, Buffer.concat([signed, Buffer.from(comment)]), privateKey);
    return Buffer.from(
      [
        "untrusted comment: test",
        Buffer.concat([Buffer.from("ED"), id, signed]).toString("base64"),
        `trusted comment: ${comment}`,
        global.toString("base64"),
        "",
      ].join("\n"),
    );
  };
  return { publicKey: Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64"), sign };
}

const BUNDLE = "brontes-bundle-linux-x86_64.tar.gz";

/**
 * A bundle folder named `brontes` in `parent`, as build-standalone-bundle.mjs
 * lays it out. Its commands are shell scripts that print `version`.
 */
function bundleTree(parent: string, version: string, lab = version): string {
  const root = path.join(parent, "brontes");
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "app", "dist"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, "app", "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(root, "brontes-bundle.json"),
    JSON.stringify({ format: 1, name: "brontes-bundle", version, target: "linux-x86_64" }),
  );
  script(path.join(bin, "brontes"), `pickforge ${version}`);
  script(path.join(bin, "brontes-viewer"), `pickforge-viewer ${version}`);
  script(path.join(bin, "brontes-lab"), lab);
  script(path.join(bin, "brontes-mcp"), version);
  for (const [alias, name] of [
    ["pickforge", "brontes"],
    ["pickforge-viewer", "brontes-viewer"],
    ["pickforge-lab", "brontes-lab"],
    ["pickforge-mcp", "brontes-mcp"],
  ]) {
    fs.symlinkSync(name, path.join(bin, alias));
  }
  return root;
}

/** A standalone install of 0.7.1 in `<dir>/prefix`, as install.sh leaves it. */
function bundleInstall() {
  const root = path.join(dir, "prefix");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(binDir);
  const bundleRoot = bundleTree(path.join(root, "lib"), "0.7.1");
  for (const name of ["brontes", "brontes-viewer", "brontes-lab", "brontes-mcp", "pickforge-lab"]) {
    fs.symlinkSync(path.join("..", "lib", "brontes", "bin", name), path.join(binDir, name));
  }
  return { root, binDir, bundleRoot, packageRoot: path.join(bundleRoot, "app") };
}

/** A signed release 9.9.9 whose manifest names `archive`, unless `archive` is undefined. */
function bundleRelease(archive: Buffer | undefined, listed: Buffer | undefined = archive) {
  const key = minisignKey();
  const assets =
    listed === undefined
      ? {}
      : { [BUNDLE]: { size: listed.length, sha256: crypto.createHash("sha256").update(listed).digest("hex") } };
  const manifest = Buffer.from(JSON.stringify({ version: "9.9.9", assets }, null, 2));
  const files: Record<string, Buffer> = {
    [MANIFEST_URL]: manifest,
    [downloadUrl("9.9.9", "update.json.minisig")]: key.sign(manifest),
  };
  if (archive !== undefined) {
    files[downloadUrl("9.9.9", BUNDLE)] = archive;
  }
  const fetch: Fetch = async (url, limit) => {
    const body = files[url];
    if (body === undefined || body.length > limit) {
      throw new Error(`${url} is missing or larger than ${limit} bytes`);
    }
    return body;
  };
  return { fetch, publicKey: key.publicKey };
}

/** The archive of a 9.9.9 bundle, made with the tar of this host. */
function bundleArchive(lab = "9.9.9"): Buffer {
  const work = fs.mkdtempSync(path.join(dir, "archive-"));
  bundleTree(work, "9.9.9", lab);
  const file = path.join(work, BUNDLE);
  const result = spawnSync("tar", ["-czf", file, "-C", work, "brontes"]);
  expect(result.status).toBe(0);
  return fs.readFileSync(file);
}

describe("standalone bundle update", () => {
  function bundleDeps(fetch: Fetch, publicKey: string, packageRoot: string): UpdateDeps {
    return {
      fetch,
      publicKey,
      current: "0.7.1",
      packageRoot,
      platform: "linux",
      arch: "x64",
      run: runArchiveTool,
      env: process.env,
    };
  }
  const marker = (bundleRoot: string): string =>
    (JSON.parse(read(path.join(bundleRoot, "brontes-bundle.json"))) as { version: string }).version;
  const leftovers = (root: string): string[] =>
    fs.readdirSync(path.join(root, "lib")).filter((name) => name.startsWith(".brontes-update-"));

  it("finds a bundle only when its bin folder runs it", () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    expect(findInstall(packageRoot)).toEqual({
      manager: "bundle",
      root,
      binDir,
      bundleRoot,
      packageRoot,
      target: "linux-x86_64",
    });
    for (const name of ["brontes-lab", "pickforge-lab"]) {
      fs.rmSync(path.join(binDir, name));
    }
    expect(findInstall(packageRoot)).toBeUndefined();
  });

  it("previews and removes only the bundle, its own backup and exact links", async () => {
    const { binDir, bundleRoot, packageRoot } = bundleInstall();
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    const deps = bundleDeps(fetch, publicKey, packageRoot);
    const lock = path.join(binDir, ".pickforge-update.lock");
    fs.symlinkSync(String(process.pid), lock);
    await expect(update(deps, false)).rejects.toThrow("another pickforge update");
    expect(() => uninstall(packageRoot, false)).toThrow("another pickforge update");
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, "unrelated");
    expect(() => uninstall(packageRoot, false)).toThrow("unrecognized lock");
    expect(read(lock)).toBe("unrelated");
    fs.unlinkSync(lock);
    const foreign = path.join(binDir, "pickforge");
    fs.symlinkSync("other-product", foreign);
    expect(await update(deps, false)).toMatchObject({ status: "updated", skipped: [foreign] });
    const plan = uninstall(packageRoot, true);
    expect(plan).not.toContain(foreign);
    expect(marker(bundleRoot)).toBe("9.9.9");
    expect(uninstall(packageRoot, false)).toEqual(plan);
    expect(fs.readlinkSync(foreign)).toBe("other-product");
    expect(fs.readdirSync(binDir)).toEqual(["pickforge"]);
    expect(fs.existsSync(bundleRoot)).toBe(false);
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
  });

  it("refuses to replace or remove a bundle containing the configured data directory", async () => {
    const { packageRoot } = bundleInstall();
    const data = path.join(packageRoot, "data");
    fs.mkdirSync(data);
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    vi.stubEnv("BRONTES_HOME", data);
    try {
      await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow("data directory");
      expect(() => uninstall(packageRoot, false)).toThrow("data directory");
      expect(fs.existsSync(data)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves an unrelated backup alone during update and uninstall", async () => {
    const { bundleRoot, packageRoot } = bundleInstall();
    const previous = `${bundleRoot}.prev`;
    fs.mkdirSync(previous);
    fs.writeFileSync(path.join(previous, "notes"), "mine");
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow("unrecognized backup");
    vi.stubEnv("BRONTES_HOME", previous);
    try {
      uninstall(packageRoot, false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(read(path.join(previous, "notes"))).toBe("mine");
  });

  it("swaps in the signed bundle, keeps the old one, and links new commands", async () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    const deps = bundleDeps(fetch, publicKey, packageRoot);

    expect(await update(deps, true)).toEqual({ status: "available", current: "0.7.1", latest: "9.9.9" });
    expect(marker(bundleRoot)).toBe("0.7.1");

    expect(await update(deps, false)).toEqual({
      status: "updated",
      from: "0.7.1",
      to: "9.9.9",
      kept: [`${bundleRoot}.prev`],
      skipped: [],
    });
    expect(marker(bundleRoot)).toBe("9.9.9");
    expect(marker(`${bundleRoot}.prev`)).toBe("0.7.1");
    expect(spawnSync(path.join(binDir, "brontes-lab"), ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(
      "9.9.9",
    );
    expect(fs.readlinkSync(path.join(binDir, "pickforge-mcp"))).toBe(path.join("..", "lib", "brontes", "bin", "pickforge-mcp"));
    expect(leftovers(root)).toEqual([]);
    expect(fs.existsSync(path.join(binDir, ".pickforge-update.lock"))).toBe(false);

    // The bundle on disk is the release now, so a second run has nothing to do.
    expect(await update({ ...deps, current: "9.9.9" }, false)).toEqual({ status: "current", version: "9.9.9" });
  });

  it.each([
    [
      "the archive does not match update.json",
      () => {
        const archive = bundleArchive();
        const listed = Buffer.from(archive);
        listed[listed.length - 1] ^= 1;
        return bundleRelease(archive, listed);
      },
      "does not match update.json",
    ],
    ["update.json has no bundle", () => bundleRelease(undefined), `update.json of 9.9.9 has no ${BUNDLE}`],
    ["the new brontes-lab does not start", () => bundleRelease(bundleArchive("broken")), 'the new brontes-lab reported "broken"'],
  ])("leaves the install as it was when %s", async (_case, makeRelease, error) => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const { fetch, publicKey } = makeRelease();

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(error);

    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.existsSync(path.join(binDir, "pickforge-mcp"))).toBe(false);
    expect(leftovers(root)).toEqual([]);
  });

  it("stops before running a foreign command in bin", async () => {
    const { binDir, bundleRoot, packageRoot } = bundleInstall();
    // `pickforge-lab` still finds the bundle, but `brontes-lab` is a file of its own.
    fs.rmSync(path.join(binDir, "brontes-lab"));
    script(path.join(binDir, "brontes-lab"), "0.7.1");
    const { fetch, publicKey } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(
      "Leaving unrelated command",
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
  });

  it("puts the old bundle and commands back when a link cannot be added", async () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const before = fs.readdirSync(binDir).sort();
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    const deps = bundleDeps(fetch, publicKey, packageRoot);
    const symlink = fs.symlinkSync.bind(fs);
    const failing = path.join(binDir, "pickforge-viewer");
    let failed = false;
    const spy = vi.spyOn(fs, "symlinkSync").mockImplementation((target, link) => {
      if (link === failing) {
        failed = true;
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      symlink(target, link);
    });
    try {
      await expect(update(deps, false)).rejects.toThrow("ENOSPC: no space left on device. 0.7.1 was put back");
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.readdirSync(binDir).sort()).toEqual(before);
    expect(leftovers(root)).toEqual([]);

    // The install is still 0.7.1, so a retry updates it.
    expect(await update(deps, false)).toMatchObject({ status: "updated", from: "0.7.1", to: "9.9.9" });
    expect(fs.readlinkSync(path.join(binDir, "pickforge-mcp"))).toBe(path.join("..", "lib", "brontes", "bin", "pickforge-mcp"));
  });

  it("stops before the swap when a command in bin is a directory", async () => {
    const { binDir, bundleRoot, packageRoot } = bundleInstall();
    fs.mkdirSync(path.join(binDir, "pickforge-mcp"));
    const { fetch, publicKey } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(
      `${path.join(binDir, "pickforge-mcp")} is a directory`,
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.existsSync(path.join(binDir, "pickforge"))).toBe(false);
  });

  it("refuses a bundle release whose signature is from another key", async () => {
    const { bundleRoot, packageRoot } = bundleInstall();
    const { fetch } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, minisignKey().publicKey, packageRoot), false)).rejects.toThrow(
      "from another key",
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
  });

  it("is what install.sh trusts: both embed the same update key", () => {
    const installer = read(fileURLToPath(new URL("../../../scripts/install.sh", import.meta.url)));
    expect(installer).toContain(`UPDATE_PUBLIC_KEY="${UPDATE_PUBLIC_KEY}"`);
  });
});

describe("update notice", () => {
  function notice(overrides: Partial<NoticeDeps> = {}) {
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true });
    const { fetch, requests } = server();
    const notes: string[] = [];
    const deps: NoticeDeps = {
      fetch,
      publicKey: TEST_KEY,
      current: "0.7.1",
      env: { PICKFORGE_HOME: home },
      now: () => START,
      installed: true,
      note: (line) => notes.push(line),
      ...overrides,
    };
    return { deps, requests, notes, home };
  }

  it("asks once and tells once in 24 hours", async () => {
    const { deps, requests, notes } = notice();

    await afterCommand(deps);
    await afterCommand({ ...deps, now: () => START + DAY_MS - 1 });

    expect(notes).toEqual([
      "pickforge 9.9.9 is available (this is 0.7.1); run 'brontes update'",
    ]);
    expect(requests).toHaveLength(2);

    await afterCommand({ ...deps, now: () => START + DAY_MS });
    expect(notes).toHaveLength(2);
    expect(requests).toHaveLength(4);
  });

  it("knows the commands that get no notice in the real command tree", () => {
    const program = buildProgram();
    const command = (line: string) =>
      line.split(" ").reduce((group, name) => {
        const found = group.commands.find((entry) => entry.name() === name);
        if (found === undefined) {
          throw new Error(`pickforge-lab has no command ${line}`);
        }
        return found;
      }, program);
    const internal = command("internal").commands[0]?.name() ?? "";

    for (const line of ["mcp serve", "browser devtools-mcp", "doctor", "update", "uninstall", `internal ${internal}`]) {
      expect(withoutNotice(command(line)), line).toBe(true);
    }
    expect(withoutNotice(command("init"))).toBe(false);
  });

  const silent: Array<[string, Partial<NoticeDeps>]> = [
    ["CI has a value", { env: { CI: "false" } }],
    ["the opt-out has a value", { env: { PICKFORGE_NO_UPDATE_CHECK: "0" } }],
    [
      "Node.js uses a proxy from the environment",
      { env: { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.example:3128" } },
    ],
    ["the install is not a global install", { installed: false }],
    ["the state home does not exist", { env: { PICKFORGE_HOME: "/nonexistent/pickforge-home" } }],
  ];
  it.each(silent)("makes no request when %s", async (_name, overrides) => {
    const { deps, requests, notes, home } = notice();
    const env = { PICKFORGE_HOME: home, ...overrides.env };

    await afterCommand({ ...deps, ...overrides, env });

    expect(requests).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("stays silent for a day after a lookup that got no answer", async () => {
    const { deps, notes } = notice();
    let calls = 0;
    const fetch: Fetch = async () => {
      calls += 1;
      throw new Error("offline");
    };

    await afterCommand({ ...deps, fetch });
    await afterCommand({ ...deps, fetch, now: () => START + 1000 });

    expect(calls).toBe(1);
    expect(notes).toEqual([]);
    expect(updateStatus(deps.env, "0.7.1", true)).toBe("the last check failed");
  });

  it("asks again when the last lookup stored no answer", async () => {
    const { deps, requests, home } = notice();
    // A command that was stopped in its lookup left this state two minutes ago.
    fs.writeFileSync(
      path.join(home, "update-check.json"),
      JSON.stringify({ checkedAt: START - 120_000, noticedAt: 0, failed: false, pending: true }),
    );
    expect(updateStatus(deps.env, "0.7.1", true)).toBe("the last check did not finish");

    await afterCommand(deps);

    expect(requests).toHaveLength(2);
    expect(updateStatus(deps.env, "0.7.1", true)).toContain("pickforge 9.9.9 is available");
  });

  it("tells once when two commands run at the same moment", async () => {
    const { deps, notes, home } = notice();
    const old = START - 2 * DAY_MS;
    fs.writeFileSync(
      path.join(home, "update-check.json"),
      JSON.stringify({ checkedAt: old, latest: "9.9.9", noticedAt: old, failed: false }),
    );
    let answer = (): void => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: Fetch = async (url, limit, timeoutMs) => {
      await waiting;
      return deps.fetch(url, limit, timeoutMs);
    };

    // One clock for both commands. The second one starts a moment later.
    let clock = START;
    const now = (): number => clock;

    const first = afterCommand({ ...deps, now, fetch: slow });
    clock += 1;
    await afterCommand({ ...deps, now });
    answer();
    await first;

    expect(notes).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("does not fail when it cannot write the state", async () => {
    const { deps, notes, home } = notice();
    fs.chmodSync(home, 0o000);

    await expect(afterCommand(deps)).resolves.toBeUndefined();

    fs.chmodSync(home, 0o700);
    expect(notes).toEqual([]);
  });
});
