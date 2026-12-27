import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PHONE_TOKEN, startFakePhone, writePairing, type FakePhone } from "../../android/test/fake-phone.js";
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

afterEach(() => phone.close());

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
