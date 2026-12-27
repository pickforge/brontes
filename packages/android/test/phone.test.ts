import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSession, listSessions } from "@pickforge/lab-core";
import {
  callPhone,
  createPhoneSession,
  destroyPhoneSession,
  getPhoneScreenshot,
  getPhoneStatus,
  getPhoneTakeover,
  getPhoneUiTree,
  pairPhone,
  PhoneError,
  waitForPhoneReturn,
  withPhoneSession,
} from "../src/index.js";
import { PHONE_TOKEN, startFakePhone, writePairing, type FakePhone } from "./fake-phone.js";

let root: string;
let home: string;
let phone: FakePhone;
let env: Record<string, string>;
let adbLog: string;

/** adb whose `forward` reaches `port`, as the cable would. */
function writeAdb(port: number, extra = ""): void {
  const adb = path.join(root, "sdk", "platform-tools", "adb");
  fs.mkdirSync(path.dirname(adb), { recursive: true });
  fs.writeFileSync(adb, `#!/bin/sh
printf '%s\\n' "$*" >> "${adbLog}"
case "$*" in
  ${extra}
  *ACCESS_LOCAL_NETWORK*) echo "Unknown permission" >&2; exit 255 ;;
  *"forward tcp:0"*) echo ${port} ;;
  *"dumpsys power"*) echo "  mWakefulness=Awake" ;;
  *"am start"*) echo "Status: ok" ;;
  *pidof*) echo 4242 ;;
esac
exit 0
`, { mode: 0o755 });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-phone-"));
  home = path.join(root, "state");
  adbLog = path.join(root, "adb.log");
  fs.writeFileSync(adbLog, "");
  phone = await startFakePhone();
  env = { PICKFORGE_HOME: home, HOME: root, PATH: "/usr/bin:/bin", ANDROID_HOME: path.join(root, "sdk") };
});

afterEach(async () => {
  await phone.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const failure = (promise: Promise<unknown>) =>
  promise.then(() => { throw new Error("expected a failure"); }, (error: Error & { code?: string }) => error);

describe("phone client", () => {
  beforeEach(() => void writePairing(home, phone));

  it("sends nothing to a phone whose certificate is not the paired one", async () => {
    await getPhoneStatus({ env });
    expect(phone.lines[0]).toContain(PHONE_TOKEN);
    phone.lines.length = 0;
    phone.useNewCertificate();
    expect((await failure(getPhoneStatus({ env }))).code).toBe("certificate_changed");
    expect(phone.lines).toEqual([]);
  });

  it("reports a lost input as unknown without resending it, and repeats only reads", async () => {
    phone.on.tap = () => "drop";
    const error = await failure(callPhone("tap", { session: "phone-000001", x: 1, y: 2 }, { env }));
    expect(error.code).toBe("outcome_unknown");
    expect(phone.requests.filter(({ op }) => op === "tap")).toHaveLength(1);

    phone.on.type = () => "hang";
    expect((await failure(callPhone("type", { text: "x" }, { env, timeoutMs: 50 }))).code).toBe("outcome_unknown");
    const cancelled = new AbortController();
    phone.on.swipe = () => {
      cancelled.abort();
      return "hang";
    };
    expect((await failure(callPhone("swipe", {}, { env, signal: cancelled.signal }))).code).toBe("outcome_unknown");

    const status = phone.on.status!;
    phone.on.status = (request) => {
      phone.on.status = status;
      expect(request.op).toBe("status");
      return "drop";
    };
    expect((await getPhoneStatus({ env })).allowed).toBe(true);
    expect(phone.requests.filter(({ op }) => op === "status")).toHaveLength(2);
  });

  it("never stops a second session because the answer about the first was lost", async () => {
    phone.on.release = () => "drop";
    expect((await failure(callPhone("release", { any: true }, { env }))).code).toBe("phone_unreachable");
    expect(phone.requests).toHaveLength(1);
  });

  it("does not report a return that came after the time was over", async () => {
    const lateAnswer = (control: string) => {
      const until = Date.now() + 60;
      while (Date.now() < until);
      return { control };
    };
    phone.on.wait = () => lateAnswer("agent");
    expect(await waitForPhoneReturn("phone-000001", { env, timeoutMs: 40 })).toBe(false);
    phone.on.wait = () => ({ control: "agent" });
    expect(await waitForPhoneReturn("phone-000001", { env, timeoutMs: 0 })).toBe(true);
  });

  it("keeps waiting while the phone changes network", async () => {
    phone.on.wait = () => {
      phone.on.wait = () => ({ control: "agent" });
      return "drop";
    };
    expect(await waitForPhoneReturn("phone-000001", { env, timeoutMs: 4_000 })).toBe(true);
  });

  it("trusts nothing a broken or hostile app answers", async () => {
    const reads: Array<[string, () => Promise<unknown>, Array<Record<string, unknown>>]> = [
      ["status", () => getPhoneStatus({ env }), [{ control: "root" }, { error: {} }, { error: { code: "Not A Code" } }]],
      ["tree", () => getPhoneUiTree("phone-000001", { env }), [{}, { xml: "<html>" }]],
      ["screenshot", () => getPhoneScreenshot("phone-000001", { env }), [{}, { png: "bm90IGEgcG5n" }]],
      ["tap", () => callPhone("tap", {}, { env }), [{ error: { code: "needs_confirmation" } }, { error: { code: "needs_confirmation", confirmId: "a b" } }]],
    ];
    for (const [op, read, answers] of reads) {
      for (const answer of answers) {
        phone.on[op] = () => answer;
        expect((await failure(read())).code, `${op} ${JSON.stringify(answer)}`).toBe("bad_answer");
      }
    }
    phone.on.tree = () => ({ xml: "<hierarchy></hierarchy>", density: -1 });
    expect(await getPhoneUiTree("phone-000001", { env })).toEqual({ xml: "<hierarchy></hierarchy>", density: null, package: "" });
    phone.on.status = () => ({ control: "human", session: 7, carModeUntil: 1_800_000_000_000 });
    expect(await getPhoneStatus({ env })).toEqual({
      allowed: false, locked: false, screenOn: false, carModeUntil: 1_800_000_000_000, session: null, control: "human",
    });
    expect(await getPhoneTakeover("phone-000001", { env })).toMatchObject({ active: false, control: "none" });
  });

  it("explains a refusal it does not know, and a control without a name", async () => {
    const refusal = async (error: Record<string, unknown>) => {
      phone.on.tap = () => ({ error });
      return (await failure(callPhone("tap", {}, { env }))).message;
    };
    expect(await refusal({ code: "battery_low", message: "Charge\u202e it first" })).toBe("The phone refused: Charge  it first");
    expect(await refusal({ code: "battery_low" })).toBe("The phone refused: battery_low.");
    expect(await refusal({ code: "needs_confirmation", confirmId: "c-1" })).toContain("a control without a readable name in this app");
  });

  it("refuses a pairing file with a wrong field, and an address that is none", async () => {
    const file = writePairing(home, phone);
    const good = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const change of [{ device: 1 }, { address: 5 }, { address: "a b" }, { address: "host:70000" }, { fingerprint: "ab" }, { fingerprint: 1 }, { token: "short" }, { token: 1 }]) {
      fs.writeFileSync(file, JSON.stringify({ ...good, ...change }));
      expect((await failure(getPhoneStatus({ env }))).code, JSON.stringify(change)).toBe("not_paired");
    }
    fs.writeFileSync(file, " ".repeat(100_000));
    expect((await failure(getPhoneStatus({ env }))).code).toBe("not_paired");
    fs.rmSync(file);
    fs.symlinkSync("/etc/hostname", file);
    expect((await failure(getPhoneStatus({ env }))).message).toContain("ELOOP");
  });

  it("stops at once when the caller cancels", async () => {
    const cancelled = AbortSignal.abort();
    expect((await failure(getPhoneStatus({ env, signal: cancelled }))).message).toContain("cancelled");
    expect(phone.lines).toEqual([]);
    const later = new AbortController();
    phone.on.token = () => {
      later.abort();
      return "hang";
    };
    expect((await failure(getPhoneStatus({ env, signal: later.signal }))).message).toContain("cancelled");
  });

  it("never quotes a damaged pairing file, which holds the token", async () => {
    fs.writeFileSync(path.join(home, "phone.json"), `{"token":"${PHONE_TOKEN}" "address"`);
    const error = await failure(getPhoneStatus({ env }));
    expect(error.code).toBe("not_paired");
    expect(`${error.message} ${error.stack}`).not.toContain(PHONE_TOKEN);
  });
});

describe("phone session", () => {
  beforeEach(() => void writePairing(home, phone));

  it("keeps no record when the phone refuses, and gives the phone back when the answer is lost", async () => {
    phone.on.take = () => ({ error: { code: "phone_locked", message: "locked" } });
    expect((await failure(createPhoneSession({ projectDir: root, registryEnv: env, env }))).code).toBe("phone_locked");
    expect(phone.requests.map(({ op }) => op)).toEqual(["take"]);

    phone.on.take = () => "drop";
    expect((await failure(createPhoneSession({ projectDir: root, registryEnv: env, env }))).code).toBe("phone_unreachable");
    const [, take, release] = phone.requests;
    expect(release).toMatchObject({ op: "release", session: take!.session });
    expect(await listSessions(env)).toEqual([]);
  });

  it("removes the record once the phone says that the session is over, and only then", async () => {
    const { id } = await createPhoneSession({ projectDir: root, registryEnv: env, env });
    const refuse = (code: string) => failure(withPhoneSession(id, env, () => Promise.reject(new PhoneError(code))));
    expect((await refuse("human_control_active")).code).toBe("human_control_active");
    expect(await getSession(id, env)).toBeDefined();
    expect((await refuse("not_taken")).code).toBe("not_taken");
    expect(await getSession(id, env)).toBeUndefined();
  });

  it("removes the record of an unreachable phone and says so", async () => {
    const { id } = await createPhoneSession({ projectDir: root, title: "Nimbo", registryEnv: env, env });
    expect(phone.requests).toEqual([expect.objectContaining({ op: "take", session: id, title: "Nimbo" })]);
    expect(await getSession(id, env)).toMatchObject({ type: "phone", status: "running", phone: { device: "Pixel Test" } });
    await phone.close();
    const notes: string[] = [];
    await destroyPhoneSession(id, env, { env, onNote: (note) => notes.push(note) });
    expect(await getSession(id, env)).toBeUndefined();
    expect(notes).toEqual([expect.stringContaining("phone_unreachable")]);
  });
});

describe("phone pairing", () => {
  const removed = () => fs.readFileSync(adbLog, "utf8").includes(`forward --remove tcp:${phone.port}`);

  it("stores the certificate seen over the cable and shows the code of the token", async () => {
    writeAdb(phone.port);
    const progress: string[] = [];
    const paired = await pairPhone({ serial: "SERIAL1", apkPath: "/tmp/app.apk", env, onProgress: (line) => progress.push(line) });
    expect(paired).toEqual({ device: "Pixel Test", address: "100.64.0.9", app: "0.1.0" });

    const file = path.join(home, "phone.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(stored).toMatchObject({ address: "100.64.0.9", fingerprint: phone.fingerprint });
    const { pair } = JSON.parse(phone.lines[0]!);
    expect(stored.token).toBe(pair.token);
    const code = parseInt(createHash("sha256").update(pair.token).digest("hex").slice(0, 8), 16) % 10_000;
    expect(progress.join("\n")).toContain(` ${String(code).padStart(4, "0")},`);

    const log = fs.readFileSync(adbLog, "utf8");
    expect(log).toContain("install -r /tmp/app.apk");
    expect(log).toContain("pm grant dev.pickforge.brontes.phone android.permission.WRITE_SECURE_SETTINGS");
    expect(log).toContain("dumpsys deviceidle whitelist +dev.pickforge.brontes.phone");
    expect(removed()).toBe(true);
    expect(log + progress.join() + JSON.stringify(paired)).not.toContain(stored.token);
  });

  it("keeps the old pairing and removes the forward when a new pairing fails", async () => {
    writeAdb(phone.port);
    const file = writePairing(home, phone);
    const before = fs.readFileSync(file, "utf8");
    const refusals: Array<[() => ReturnType<FakePhone["on"][string]>, RegExp]> = [
      [() => ({ error: { code: "pairing_refused" } }), /did not allow/],
      [() => ({ error: { code: "no_private_network" } }), /Turn Tailscale on/],
      [() => ({ device: "Pixel Test", addresses: ["192.168.0.4", "100.128.0.1"] }), /no private network address/],
      [() => "drop", /closed the pairing screen/],
    ];
    for (const [answer, message] of refusals) {
      fs.writeFileSync(adbLog, "");
      phone.on.pair = answer;
      expect((await failure(pairPhone({ serial: "SERIAL1", env }))).message).toMatch(message);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(removed()).toBe(true);
    }
  });

  it("ends without a pairing when the person or the cable stops it", async () => {
    writeAdb(phone.port);
    const later = new AbortController();
    phone.on.pair = () => {
      later.abort();
      return "hang";
    };
    expect((await failure(pairPhone({ serial: "SERIAL1", env, signal: later.signal }))).message).toBe("Pairing was cancelled");
    expect(removed()).toBe(true);
    writeAdb(0);
    expect((await failure(pairPhone({ serial: "SERIAL1", env }))).message).toContain("did not report the forwarded port");
    expect(fs.existsSync(path.join(home, "phone.json"))).toBe(false);
  });

  it("stops before it opens the app when a grant is refused", async () => {
    writeAdb(phone.port, '*WRITE_SECURE_SETTINGS*) echo "java.lang.SecurityException: not allowed"; exit 255 ;;');
    expect((await failure(pairPhone({ serial: "SERIAL1", env }))).message).toContain("grant WRITE_SECURE_SETTINGS");
    expect(fs.readFileSync(adbLog, "utf8")).not.toContain("am start");
  });
});
