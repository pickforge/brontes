import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runMac } from "../src/commands/macos.js";
import { makeEnv, parseJson, runCli, tmpDir } from "./commands-harness.js";

const key = "ssh-ed25519 " + "A".repeat(68);
const mac = {
  ID: "node1", Online: true, OS: "macOS", Tags: ["tag:brontes-mac"],
  TailscaleIPs: ["100.65.0.1"], sshHostKeys: [key + "\n"],
};
const target = ["--node", mac.ID, "--user", "builder", "--json"];

function fixture(peer: Partial<typeof mac> = mac, exit = 0) {
  const state = { BackendState: "Running", Peer: { test: peer } };
  return makeEnv({ bins: {
    tailscale: `[ "$*" = "status --json" ] || exit 1
printf '%s\\n' '${JSON.stringify(state)}'`,
    ssh: `printf '%s\\n' "$@" > "$HOME/args"
for arg do
  case "$arg" in UserKnownHostsFile=*) /bin/cat "\${arg#*=}" > "$HOME/pin";; esac
done
printf 'private-banner\\n__BRONTES_XCODE__\\n26.6.2\\nXcode 27.2\\nBuild version 27B52\\n27.2\\niOS 27.2 (27.2 - 24B8117) - com.apple.CoreSimulator.SimRuntime.iOS-27-2\\n'
echo private-output >&2
exit ${exit}`,
  } });
}

it("pins the selected node's host key and reports only iOS tool versions", async () => {
  const env = fixture();
  const result = await runCli(["macos", "doctor", ...target], env);
  expect(result.stdout).not.toContain("private-banner");
  expect(parseJson(result)).toMatchObject({ ok: true, macOS: "26.6.2", runtimes: ["27.2"] });
  expect(fs.readFileSync(path.join(env.HOME, "pin"), "utf8")).toBe(`100.65.0.1 ${key}\n`);
  const args = fs.readFileSync(path.join(env.HOME, "args"), "utf8");
  expect(args).toContain("StrictHostKeyChecking=yes");
  expect(args).toContain("builder@100.65.0.1");
  expect(fs.existsSync(args.match(/UserKnownHostsFile=(.*)/)![1])).toBe(false);
});

it("refuses a replacement, offline, untagged, non-Mac or unverified peer before SSH", async () => {
  for (const patch of [{ ID: "other" }, { Online: false }, { Tags: [] }, { OS: "linux" },
    { sshHostKeys: [] }, { TailscaleIPs: undefined }, { TailscaleIPs: ["192.0.2.1"] }]) {
    const result = await runCli(["macos", "doctor", ...target], fixture({ ...mac, ...patch }));
    expect(parseJson(result).ok).toBe(false);
  }
  expect(fs.existsSync(path.join(tmpDir, "home", "args"))).toBe(false);
});

it("limits builds to quoted simulator targets and suppresses remote errors", async () => {
  const env = fixture(mac, 255);
  const args = ["macos", "build", ...target, "--project", "Code/My App", "--scheme"];
  expect(parseJson(await runCli([...args, "App'"], env)).ok).toBe(false);
  expect(fs.existsSync(path.join(env.HOME, "args"))).toBe(false);
  const result = await runCli([...args, "My App"], env);
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).not.toContain("private-output");
  expect(fs.readFileSync(path.join(env.HOME, "args"), "utf8")).toContain(
    "-scheme 'My App' -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build",
  );
});

it("selects the prepared iOS workspace for a Flutter app", async () => {
  const env = fixture();
  const result = await runCli(["macos", "build", ...target, "--project",
    "App/ios/Runner.xcworkspace", "--scheme", "Runner"], env);
  expect(parseJson(result)).toMatchObject({ ok: true, built: true });
  expect(fs.readFileSync(path.join(env.HOME, "args"), "utf8")).toContain(
    `-workspace "$HOME"/'App/ios/Runner.xcworkspace' -scheme 'Runner'`,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function useFixture(env: Record<string, string>) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

it("rechecks the default node and preserves it when switching fails", async () => {
  const env = fixture();
  const output = useFixture(env);
  const options = { node: mac.ID, user: "builder", json: true };
  expect(await runMac(options, "use")).toBe(0);
  const file = path.join(env.PICKFORGE_HOME, "mac.json");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(await runMac({ ...options, node: "other" }, "use")).toBe(1);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ node: mac.ID, user: "builder" });
  expect(await runMac({ json: true }, "doctor")).toBe(0);
  fixture({ ...mac, Online: false });
  expect(await runMac({ json: true }, "doctor")).toBe(1);
  expect(output.mock.calls.at(-1)?.[0]).toContain("online macOS node");
});

it("filters out non-iOS devices after a shell banner and strips control characters", async () => {
  const udid = "00000000-1234-4567-89AB-0123456789AB";
  const device = { name: "iPhone\u001b", udid, state: "Booted" };
  const devices = {
    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [device],
    "com.apple.CoreSimulator.SimRuntime.tvOS-27-2": [device],
  };
  const env = fixture();
  makeEnv({ bins: { ssh: `printf '%s\\n' private-banner __BRONTES_XCODE__ '${JSON.stringify({ devices })}'` } });
  const output = useFixture(env);
  expect(await runMac({ node: mac.ID, user: "builder", json: true }, "simulators")).toBe(0);
  expect(JSON.parse(output.mock.calls[0][0]).devices).toEqual([{ name: "iPhone", udid, runtime: "27-2", booted: true }]);
});

it("rejects malformed device and commit selectors before SSH", async () => {
  const env = fixture();
  for (const args of [["view", "--simulator", "$(id)"],
    ["build", "--project", "App", "--scheme", "App", "--revision", "HEAD"]]) {
    expect((await runCli(["macos", ...args, ...target], env)).code).toBe(1);
  }
  expect(fs.existsSync(path.join(env.HOME, "args"))).toBe(false);
});

it("keeps malformed simulator responses private", async () => {
  const result = await runCli(["macos", "simulators", ...target], fixture());
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).not.toContain("private-banner");
  expect(result.stdout).toContain("Invalid simulator list");
});
