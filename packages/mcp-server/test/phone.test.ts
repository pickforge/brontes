import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PHONE_TOKEN, startFakePhone, writePairing, type FakePhone } from "../../android/test/fake-phone.js";
import { listFilesRecursive } from "../../../test/security/util.js";
import {
  adbLogLines,
  connectLab,
  makeLabDirs,
  MINI_PNG,
  parseToolJson,
  removeLabDirs,
  writeFakeAdbSdk,
  writeScript,
  type ConnectedLab,
  type LabDirs,
} from "./helpers.js";

const SCREEN_TEXT = "Dinner at eight";
const TYPED_TEXT = "Até já, tudo certo";
const XML = `<?xml version="1.0"?><hierarchy rotation="0"><node text="${SCREEN_TEXT}" clickable="true" bounds="[0,0][400,400]" /></hierarchy>`;

let dirs: LabDirs;
let lab: ConnectedLab;
let phone: FakePhone;
let adbLog: string;
const replies: string[] = [];

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await lab.client.callTool({ name, arguments: args });
  replies.push(JSON.stringify(result));
  return { ...parseToolJson(result), content: result.content as Array<{ type: string; text?: string }> } as Record<string, any>;
}

async function takePhone(): Promise<string> {
  const { sessions } = await call("session_create", { type: "phone", title: "Nimbo" });
  expect(sessions).toEqual([{ id: expect.stringMatching(/^phone-[0-9a-f]{16}$/), type: "phone", device: "Pixel Test" }]);
  return sessions[0].id;
}

beforeEach(async () => {
  replies.length = 0;
  dirs = makeLabDirs();
  adbLog = path.join(dirs.root, "adb.log");
  phone = await startFakePhone();
  phone.on.tree = () => ({ xml: XML, density: 420, package: "com.example.chat" });
  phone.on.screenshot = () => ({ png: MINI_PNG.toString("base64"), width: 1, height: 1 });
  writePairing(dirs.home, phone);
  lab = await connectLab({
    projectDir: dirs.projectDir,
    env: { PICKFORGE_HOME: dirs.home, PATH: dirs.binDir, ANDROID_HOME: writeFakeAdbSdk(dirs.root, adbLog) },
  });
});

afterEach(async () => {
  await lab.close();
  await phone.close();
  removeLabDirs(dirs);
});

it("drives the phone with the android tools and leaves nothing of it on disk", async () => {
  const session = await takePhone();
  const tree = await call("android_get_ui_tree", { session });
  expect(tree).toMatchObject({ ok: true, sessionId: session, package: "com.example.chat", density: 420 });
  expect(tree.content[1]!.text).toContain(SCREEN_TEXT);
  expect(await call("android_get_ui_tree", { session, known: tree.digest })).toMatchObject({ unchanged: true });
  expect((await call("android_type", { session, text: TYPED_TEXT })).length).toBe(TYPED_TEXT.length);
  expect(phone.requests.at(-1)).toMatchObject({ op: "type", session, text: TYPED_TEXT });
  const shot = await call("android_screenshot", { session });
  expect(shot).toMatchObject({ ok: true, inlineImage: true });
  expect(shot).not.toHaveProperty("path");
  expect(shot.content[1]!.type).toBe("image");
  expect((await call("android_screenshot", { session, runSlug: "x" })).ok).toBe(false);
  expect((await call("android_screenshot", { session, out: "../outside.png" })).ok).toBe(false);
  expect((await call("session_title", { sessionId: session, title: "Dinner" })).title).toBe("Dinner");
  expect((await call("session_status", { sessionId: session })).sessions[0]).toMatchObject({
    status: "running", phone: { device: "Pixel Test", reachable: true, taken: true, control: "agent" },
  });
  expect(await call("session_destroy", { sessionId: session })).toMatchObject({ ok: true, destroyed: [session] });
  expect(phone.requests.at(-1)).toMatchObject({ op: "release", session });

  expect(listFilesRecursive(dirs.projectDir)).toEqual([]);
  const files = listFilesRecursive(dirs.home);
  expect(files.filter((file) => /runs|evidence|\.png$/.test(path.relative(dirs.home, file)))).toEqual([]);
  const kept = files.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  expect(kept).not.toContain(SCREEN_TEXT);
  expect(kept).not.toContain(TYPED_TEXT);
  expect(replies.join("\n")).not.toContain(PHONE_TOKEN);
  expect(adbLogLines(adbLog)).toEqual([]);
});

it("opens an app, swipes and refuses a call that names two devices", async () => {
  const session = await takePhone();
  expect(await call("android_launch_app", { session, packageName: "com.example.chat", activity: ".Main" }))
    .toMatchObject({ ok: true, packageName: "com.example.chat", activity: ".Main" });
  expect(await call("android_launch_app", { session, packageName: "com.example.chat" })).not.toHaveProperty("activity");
  expect(await call("android_swipe", { session, fromX: 1, fromY: 2, toX: 3, toY: 4 })).toMatchObject({ ok: true, toY: 4 });
  expect((await call("android_home", { session, serial: "SERIAL1" })).errors[0]).toContain('either "session" or "serial"');
  phone.on.wait = () => ({ control: "agent" });
  phone.on.screenshot = () => ({ error: { code: "protected_window" } });
  expect(await call("takeover_wait", { session })).toMatchObject({ outcome: "returned", screenshotError: "protected_window" });
  expect((await call("takeover_wait", { session: "phone-0123456789abcdef" })).errors[0]).toContain("Session not found");
});

it("picks the place, names it and never picks the PC by itself", async () => {
  const taken = await call("use_place", { task: "phone-app", title: "Nimbo" });
  expect(taken).toMatchObject({ ok: true, place: "phone", sessions: [{ type: "phone" }] });
  expect(phone.requests.at(-1)).toMatchObject({ op: "take", title: "Nimbo" });
  expect((await call("use_place", { place: "pc", task: "phone-app" })).errors[0]).toContain("cannot run a phone app");
  expect((await call("use_place", { place: "pc" })).errors[0]).toContain("brontes-use is not installed");

  const asked = path.join(dirs.root, "asked");
  writeScript(path.join(dirs.binDir, "brontes-use"), `echo "$*" >> "${asked}"\ncase "$*" in *helium*) echo '{"ok":false,"policy_valid":true,"extension_connected":true,"extension_outdated":true}' ;; *) echo '{"ok":true,"memory":{"app":"private"}}' ;; esac`);
  expect((await call("use_place", { place: "pc" })).errors[0]).toContain("outdated and must be reloaded");
  expect((await call("use_place", { place: "pc", task: "desktop-app", url: "https://example.com" })).errors[0]).toContain("url only works");
  const pc = await call("use_place", { place: "pc", task: "desktop-app" });
  expect(pc).toMatchObject({ ok: true, place: "pc", drive: { command: "brontes-use", args: ["--mode", "host"] } });
  expect(JSON.stringify(pc)).not.toContain("private");
  expect(fs.readFileSync(asked, "utf8")).toBe("--mode helium status\n--mode host status\n");
  writeScript(path.join(dirs.binDir, "brontes-use"), `echo '{"ok":true}'; exit 3`);
  expect((await call("use_place", { place: "pc", task: "desktop-app" })).errors[0]).toContain("does not answer");
  expect((await call("session_status")).sessions).toHaveLength(1);
  const before = phone.requests.length;
  expect((await call("use_place", { place: "phone", task: "desktop-app" })).errors[0]).toContain("cannot run a desktop app");
  expect(phone.requests).toHaveLength(before);
  phone.on.take = () => ({ error: { code: "phone_locked" } });
  expect(await call("use_place", { place: "phone" })).toMatchObject({ ok: false, code: "phone_locked" });
});

it("saves a screenshot only where out asks for it", async () => {
  const session = await takePhone();
  expect((await call("android_screenshot", { session, out: "shots/a.png" })).path).toBe(path.join(dirs.projectDir, "shots/a.png"));
  expect(listFilesRecursive(dirs.projectDir)).toEqual([path.join(dirs.projectDir, "shots/a.png")]);
});

it("never picks the phone for a call without a session, and refuses the tools that need ADB", async () => {
  const session = await takePhone();
  const before = phone.lines.length;
  for (const [name, args] of [
    ["android_tap", { x: 1, y: 2 }], ["android_get_ui_tree", {}], ["android_back", {}],
    ["takeover_wait", {}], ["takeover_status", {}],
  ] as const) {
    expect((await call(name, args)).ok, name).toBe(false);
  }
  for (const [name, args] of [
    ["android_run_adb", { args: ["devices"] }], ["android_install_apk", { apkPath: "a.apk" }], ["android_logcat", {}],
    ["android_sequence", { steps: [{ kind: "home" }] }], ["android_device_state", {}],
  ] as const) {
    expect(await call(name, { session, ...args }), name).toMatchObject({ ok: false, code: "unsupported_on_phone" });
  }
  expect(phone.lines).toHaveLength(before);
  expect(adbLogLines(adbLog)).toEqual([]);
});

it("hands a refused action to the agent and sends it once the person said yes", async () => {
  const session = await takePhone();
  phone.on.tap = ({ confirmed }) => confirmed === "c-1"
    ? {}
    : { error: { code: "needs_confirmation", message: SCREEN_TEXT, label: "Send", app: "Messages", confirmId: "c-1" } };
  const refused = await call("android_tap", { session, x: 5, y: 6 });
  expect(refused).toMatchObject({ ok: false, code: "needs_confirmation", label: "Send", app: "Messages", confirmId: "c-1" });
  expect(refused.errors[0]).toContain('"Send" in Messages');
  expect(await call("android_tap", { session, x: 5, y: 6, confirmed: refused.confirmId })).toMatchObject({ ok: true, x: 5, y: 6 });
});

it("passes on what the person asked for and what the agent does next", async () => {
  const session = await takePhone();
  phone.on.tap = ({ asked }) => asked === "Like" ? {} : { error: { code: "needs_confirmation", label: "Like", app: "Videos", confirmId: "c-1" } };
  phone.on.tree = () => ({ xml: '<hierarchy><node text="Hello" bounds="[0,0][9,9]" /></hierarchy>', density: 420, package: "com.example" });
  expect(await call("android_tap", { session, x: 5, y: 6, asked: "Like", meanwhile: "watching" })).toMatchObject({ ok: true, x: 5, y: 6 });
  expect(phone.requests.at(-1)).toMatchObject({ op: "tap", asked: "Like", meanwhile: "watching" });
  await call("android_swipe", { session, fromX: 1, fromY: 9, toX: 1, toY: 1, meanwhile: "watching" });
  await call("android_launch_app", { session, packageName: "com.example", meanwhile: "waiting" });
  await call("android_get_ui_tree", { session, meanwhile: "reading" });
  expect(phone.requests.slice(-3).map(({ op, meanwhile }) => [op, meanwhile])).toEqual([["swipe", "watching"], ["launch", "waiting"], ["tree", "reading"]]);
  const refused = await call("android_tap", { session, x: 5, y: 6 });
  expect(refused.errors[0]).toMatch(/do not ask again.*"Like" in Videos/);
  phone.on.tap = () => ({ error: { code: "needs_confirmation", label: "", app: "Videos", confirmId: "c-2" } });
  expect((await call("android_tap", { session, x: 5, y: 6, asked: "Like" })).errors[0]).toMatch(/^Ask the person before using a control without a readable name/);
});

it("waits for the person to give the phone back", async () => {
  const session = await takePhone();
  let turns = 0;
  phone.on.back = () => ({ error: { code: "human_control_active" } });
  phone.on.wait = () => ({ control: (turns += 1) < 3 ? "human" : "agent" });
  expect(await call("android_back", { session })).toMatchObject({ ok: false, code: "human_control_active" });
  phone.on.status = () => ({ allowed: true, locked: false, screenOn: true, carModeUntil: null, session, control: "human" });
  expect(await call("takeover_status", { session })).toMatchObject({ active: true, control: "human" });
  expect(await call("takeover_wait", { session, timeoutMs: 0 })).toMatchObject({ outcome: "timeout", screenshot: null });
  const returned = await call("takeover_wait", { session });
  expect(returned).toMatchObject({ outcome: "returned", screenshot: { inlineImage: true } });
  expect(returned.content[1]!.type).toBe("image");
  expect((await call("request_takeover", { session, message: "help" })).errors[0]).toContain("touching its screen");
});

it("forgets the session when the person ends it during a wait", async () => {
  const session = await takePhone();
  phone.on.wait = () => ({ error: { code: "not_taken" } });
  expect(await call("takeover_wait", { session })).toMatchObject({ ok: false, code: "not_taken" });
  expect((await call("session_status")).sessions).toEqual([]);
});

it("lets status and destroy finish when the phone is gone", async () => {
  const session = await takePhone();
  phone.on.release = () => ({});
  await call("session_destroy", { sessionId: await takePhone() });
  await phone.close();
  const [entry] = (await call("session_status")).sessions;
  expect(entry).toMatchObject({ id: session, status: "running", phone: { reachable: false, error: "phone_unreachable" } });
  const destroyed = await call("session_destroy", { sessionId: session });
  expect(destroyed).toMatchObject({ ok: true, destroyed: [session], notes: [expect.stringContaining("could not be told")] });
  expect((await call("session_status")).sessions).toEqual([]);
});
