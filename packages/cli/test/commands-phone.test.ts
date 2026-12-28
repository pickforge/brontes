import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PHONE_TOKEN, startFakePhone, writePairing, type FakePhone } from "../../android/test/fake-phone.js";
import {
  runAndroidBack, runAndroidHome, runAndroidLaunchApp, runAndroidScreenshot, runAndroidSwipe, runAndroidTap,
  runAndroidType, runAndroidUiTree,
} from "../src/commands/android.js";
import { runPhoneForget, runPhonePair, runPhoneStatus, runPhoneStop } from "../src/commands/phone.js";
import { runSessionDestroy, runSessionStatus, runUsePlace } from "../src/commands/session.js";
import { runTakeoverStatus, runTakeoverWait } from "../src/commands/takeover.js";
import { adbLogLines, fakeAdbEnv, makeProjectDir, MINI_PNG, parseJson, runCli } from "./commands-harness.js";

let phone: FakePhone;
let env: Record<string, string>;
let adbLog: string;
let projectDir: string;

beforeEach(async () => {
  phone = await startFakePhone();
  ({ env, adbLog } = fakeAdbEnv());
  projectDir = makeProjectDir();
  writePairing(env.PICKFORGE_HOME!, phone);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  return phone.close();
});

const cli = async (...args: string[]) => {
  const result = await runCli([...args, "--json"], env, projectDir);
  expect(result.stdout + result.stderr).not.toContain(PHONE_TOKEN);
  return parseJson(result);
};

it("takes the phone, uses it with the android commands and gives it back", async () => {
  phone.on.screenshot = () => ({ png: MINI_PNG.toString("base64"), width: 1, height: 1 });
  phone.on.tree = () => ({ xml: '<hierarchy><node text="Hello" bounds="[0,0][9,9]" /></hierarchy>', density: 420, package: "com.example" });
  phone.on.tap = ({ confirmed }) => confirmed === "c-1"
    ? {}
    : { error: { code: "needs_confirmation", label: "Send", app: "Messages", confirmId: "c-1" } };
  const id = (await cli("session", "create", "--type", "phone", "--title", "Nimbo")).sessions[0].id;
  expect(await cli("phone", "status")).toMatchObject({ ok: true, device: "Pixel Test", session: id, control: "agent" });

  const target = ["--session", id];
  expect(await cli("android", "tap", "1", "2", ...target)).toMatchObject({ ok: false, code: "needs_confirmation", confirmId: "c-1" });
  expect(await cli("android", "tap", "1", "2", ...target, "--confirmed", "c-1")).toMatchObject({ ok: true, x: 1, y: 2 });
  await cli("android", "tap", "1", "2", ...target, "--asked", "Send", "--meanwhile", "watching");
  expect(phone.requests.at(-1)).toMatchObject({ op: "tap", asked: "Send", meanwhile: "watching" });
  expect(await cli("android", "ui-tree", ...target)).toMatchObject({ ok: true, density: 420, package: "com.example" });
  const out = path.join(projectDir, "a.png");
  expect(await cli("android", "screenshot", ...target, "--out", out)).toMatchObject({ ok: true, path: out });
  expect(fs.readFileSync(out)).toEqual(MINI_PNG);
  expect((await cli("android", "screenshot", ...target)).ok).toBe(false);
  expect(fs.readdirSync(projectDir)).toEqual(["a.png"]);

  expect(await cli("android", "logcat", ...target)).toMatchObject({ ok: false, code: "unsupported_on_phone" });
  expect(await cli("android", "adb", ...target, "devices")).toMatchObject({ ok: false, code: "unsupported_on_phone" });
  expect((await cli("android", "home")).ok).toBe(false);
  expect(adbLogLines(adbLog)).toEqual([]);

  await cli("phone", "stop");
  expect(phone.requests.at(-1)).toMatchObject({ op: "release", any: true });
  expect((await cli("session", "status", id)).sessions[0]).toMatchObject({ status: "dead", phone: { taken: false } });
  expect(await cli("session", "destroy", id)).toMatchObject({ ok: true, destroyed: [id] });
}, 60_000);

it("waits for the person to give the phone back without keeping a picture", async () => {
  const id = (await cli("session", "create", "--type", "phone")).sessions[0].id;
  const target = ["--session", id];
  let turns = 0;
  phone.on.wait = () => ({ control: (turns += 1) < 3 ? "human" : "agent" });
  phone.on.status = () => ({ allowed: true, locked: false, screenOn: true, carModeUntil: null, session: id, control: "human" });
  expect(await cli("takeover", "status", ...target)).toMatchObject({ ok: true, sessionId: id, active: true, control: "human", locked: false });
  expect(await cli("takeover", "wait", ...target, "--timeout", "0")).toMatchObject({ ok: false, outcome: "timeout", screenshot: null });
  expect(await cli("takeover", "wait", ...target)).toMatchObject({
    ok: true, sessionId: id, outcome: "returned", waitedMs: expect.any(Number), screenshot: null,
  });
  expect(phone.requests.some(({ op }) => op === "screenshot")).toBe(false);
  expect(fs.readdirSync(projectDir)).toEqual([]);

  phone.on.wait = () => ({ error: { code: "not_taken" } });
  expect(await cli("takeover", "wait", ...target)).toMatchObject({ ok: false, code: "not_taken" });
}, 60_000);

it("forgets a phone that no longer answers", async () => {
  await phone.close();
  expect(await cli("phone", "status")).toMatchObject({ ok: false, code: "phone_unreachable" });
  expect(await cli("phone", "forget")).toMatchObject({ ok: true, forgotten: true, note: expect.any(String) });
  expect(fs.existsSync(path.join(env.PICKFORGE_HOME!, "phone.json"))).toBe(false);
  expect(await cli("session", "create", "--type", "phone")).toMatchObject({ ok: false, code: "not_paired" });
}, 60_000);

/** Runs a command here and returns its exit code and the lines a person reads. */
async function read(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  for (const stream of ["log", "error"] as const) {
    vi.spyOn(console, stream).mockImplementation((...parts: unknown[]) => void lines.push(parts.join(" ")));
  }
  const code = await run();
  vi.restoreAllMocks();
  const text = lines.join("\n");
  expect(text).not.toContain(PHONE_TOKEN);
  return { code, text };
}

it("tells a person in plain words what the phone did", async () => {
  const id = (await cli("session", "create", "--type", "phone")).sessions[0].id;
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  phone.on.tree = () => ({ xml: '<hierarchy><node text="Hello" bounds="[0,0][9,9]" /></hierarchy>', density: 420, package: "com.example" });
  phone.on.screenshot = () => ({ png: MINI_PNG.toString("base64"), width: 1, height: 1 });
  const target = { session: id };
  const steps: Array<[() => Promise<number>, string]> = [
    [() => runPhoneStatus({}), `Pixel Test: taken by ${id} (control: agent), control allowed, unlocked`],
    [() => runAndroidLaunchApp("com.example", { ...target, activity: ".Main" }), "launched com.example on the phone"],
    [() => runAndroidUiTree(target), "Hello"],
    [() => runAndroidTap("1", "2", target), "tapped (1, 2) on the phone"],
    [() => runAndroidSwipe({ x1: "1", y1: "2", x2: "3", y2: "4" }, "200", target), "swiped (1, 2) to (3, 4) on the phone"],
    [() => runAndroidType("Dinner", target), "typed 6 character(s) on the phone"],
    [() => runAndroidBack(target), "pressed back on the phone"],
    [() => runAndroidHome(target), "pressed home on the phone"],
    [() => runAndroidScreenshot({ ...target, out: path.join(projectDir, "a.png") }), "screenshot saved to"],
    [() => runTakeoverStatus(target), `session ${id} is agent-active`],
    [() => runSessionStatus(id, {}), 'phone="Pixel Test"  control=agent'],
  ];
  for (const [run, expected] of steps) {
    const { code, text } = await read(run);
    expect(text).toContain(expected);
    expect(code, expected).toBe(0);
  }
  const refused = await read(() => runAndroidTap("1", "2", { ...target, serial: "SERIAL1" }));
  expect(refused).toMatchObject({ code: 1, text: expect.stringContaining("Pass either") });

  phone.on.wait = () => ({ control: "agent" });
  expect((await read(() => runTakeoverWait(target))).text).toContain("is back under agent control");
  phone.on.status = () => ({ allowed: false, locked: true, session: null, control: "none" });
  expect((await read(() => runPhoneStatus({}))).text).toBe("Pixel Test: free, control turned off, locked");
  expect((await read(() => runTakeoverStatus(target))).text).toContain("no longer has the phone");
  expect((await read(() => runPhoneStop({}))).text).toBe("the phone is free");
  phone.on.release = () => "drop";
  expect((await read(() => runSessionDestroy(id, {}))).text).toContain("the phone could not be told");
  expect((await read(() => runPhoneForget({}))).text).toBe("this PC forgot the phone");
}, 60_000);

it("says after pairing whether the phone answers without the cable", async () => {
  const adb = path.join(projectDir, "sdk", "platform-tools", "adb");
  fs.mkdirSync(path.dirname(adb), { recursive: true });
  fs.writeFileSync(adb, `#!/bin/sh
case "$*" in
  *"forward tcp:0"*) echo ${phone.port} ;;
  *"dumpsys power"*) echo "  mWakefulness=Awake" ;;
  *"am start"*) echo "Status: ok" ;;
  *pidof*) echo 4242 ;;
esac
`, { mode: 0o755 });
  // The override also keeps the check away from a real private network.
  for (const [name, value] of Object.entries({ ...env, ANDROID_HOME: path.join(projectDir, "sdk"), BRONTES_PHONE_ADDRESS: `127.0.0.1:${phone.port}` })) {
    vi.stubEnv(name, value);
  }
  const paired = await read(() => runPhonePair({ serial: "SERIAL1" }));
  expect(paired).toMatchObject({ code: 0, text: expect.stringContaining("paired Pixel Test at 127.0.0.1") });
  expect(paired.text).not.toContain("does not answer");
  phone.on.status = () => "drop";
  expect((await read(() => runPhonePair({ serial: "SERIAL1" }))).text).toContain("does not answer over the private network yet");
}, 60_000);

it("uses one command for the phone and the PC, and names the place", async () => {
  expect(await cli("use", "phone", "--title", "Nimbo")).toMatchObject({ ok: true, place: "phone", sessions: [{ type: "phone" }] });
  fs.writeFileSync(path.join(projectDir, "brontes-use"), "#!/bin/sh\necho '{\"ok\":true}'\n", { mode: 0o755 });
  for (const [name, value] of Object.entries({ ...env, PATH: `${projectDir}:${env.PATH}` })) vi.stubEnv(name, value);
  expect(await read(() => runUsePlace("pc", {}))).toEqual({ code: 0, text: "using the place: pc\ndrive it with: brontes-use --mode helium <command>" });
  expect(await read(() => runUsePlace("pc", { task: "phone-app" }))).toMatchObject({ code: 1, text: expect.stringContaining("cannot run a phone app") });
}, 60_000);
