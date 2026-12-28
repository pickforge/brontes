import fs from "node:fs";
import path from "node:path";
import {
  callPhone,
  getPhoneScreenshot,
  getPhoneStatus,
  getPhoneUiTree,
  loadPhonePairing,
  pairPhone,
  PhoneError,
  removePhonePairing,
  withPhoneSession,
  type PhoneActivity,
  type SwipeGesture,
} from "@pickforge/lab-android";
import {
  resolveSessionRecord,
  runReported,
  type BaseCliOptions,
  type CommandResult,
  type ScreenshotTargetOptions,
} from "./shared.js";

const NETWORK_CHECK_MS = 5_000;

export interface PhonePairCliOptions extends BaseCliOptions {
  serial: string;
  apk?: string;
}

export async function runPhonePair(opts: PhonePairCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const paired = await pairPhone({
      serial: opts.serial,
      ...(opts.apk === undefined ? {} : { apkPath: path.resolve(opts.apk) }),
      onProgress: (message) => console.error(message),
    });
    const lines = [`paired ${paired.device} at ${paired.address}`];
    // The pairing stands either way: one of the two may just be off the private network now.
    const reachable = await getPhoneStatus({ connectTimeoutMs: NETWORK_CHECK_MS, timeoutMs: NETWORK_CHECK_MS }).then(() => true, () => false);
    if (!reachable) lines.push("It does not answer over the private network yet. Check Tailscale on both sides, then run: brontes-lab phone status");
    return { data: { ...paired, reachable }, lines };
  });
}

export async function runPhoneStatus(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const { device } = await loadPhonePairing();
    const status = await getPhoneStatus();
    const holder = status.session === null ? "free" : `taken by ${status.session} (control: ${status.control})`;
    const facts = [status.allowed ? "control allowed" : "control turned off", status.locked ? "locked" : "unlocked"];
    return { data: { device, ...status }, lines: [`${device}: ${holder}, ${facts.join(", ")}`] };
  });
}

export async function runPhoneStop(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    await callPhone("release", { any: true });
    return { data: { stopped: true }, lines: ["the phone is free"] };
  });
}

/** A lost or reset phone never answers again, so this PC forgets it either way. */
export async function runPhoneForget(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    let note: string | undefined;
    try {
      await callPhone("forget");
    } catch (error) {
      if (!(error instanceof PhoneError)) throw error;
      note = "The phone did not confirm. If the app still names this PC, remove it there.";
    }
    await removePhonePairing(process.env);
    return {
      data: { forgotten: true, ...(note === undefined ? {} : { note }) },
      lines: ["this PC forgot the phone", ...(note === undefined ? [] : [note])],
    };
  });
}

interface PhoneTargetOptions extends BaseCliOptions {
  session?: string;
  serial?: string;
  confirmed?: string;
  asked?: string;
  meanwhile?: PhoneActivity;
}

async function onPhone<T>(opts: PhoneTargetOptions, use: (session: string) => Promise<T>): Promise<T> {
  if (opts.serial !== undefined) throw new Error("Pass either --session or --serial, not both");
  const { id } = await resolveSessionRecord("phone", opts);
  return withPhoneSession(id, process.env, () => use(id));
}

/** `fields` go to the phone and into the report, the rest only to the phone. */
function sendInput(opts: PhoneTargetOptions, op: string, fields: Record<string, unknown>, line: string): Promise<CommandResult> {
  return onPhone(opts, async (session) => {
    await callPhone(op, { session, ...fields, confirmed: opts.confirmed, asked: opts.asked, meanwhile: opts.meanwhile });
    return { data: { sessionId: session, ...fields }, lines: [`${line} on the phone`] };
  });
}

export function phoneTap(opts: PhoneTargetOptions, point: { x: number; y: number }): Promise<CommandResult> {
  return sendInput(opts, "tap", point, `tapped (${point.x}, ${point.y})`);
}

export function phoneSwipe(opts: PhoneTargetOptions, gesture: SwipeGesture): Promise<CommandResult> {
  const { fromX, fromY, toX, toY } = gesture;
  return sendInput(opts, "swipe", { ...gesture }, `swiped (${fromX}, ${fromY}) to (${toX}, ${toY})`);
}

export function phoneBack(opts: PhoneTargetOptions): Promise<CommandResult> {
  return sendInput(opts, "back", {}, "pressed back");
}

export function phoneHome(opts: PhoneTargetOptions): Promise<CommandResult> {
  return sendInput(opts, "home", {}, "pressed home");
}

export function phoneType(opts: PhoneTargetOptions, text: string): Promise<CommandResult> {
  return onPhone(opts, async (session) => {
    await callPhone("type", { session, text });
    return { data: { sessionId: session, length: text.length }, lines: [`typed ${text.length} character(s) on the phone`] };
  });
}

export function phoneLaunch(opts: PhoneTargetOptions, packageName: string, activity: string | undefined): Promise<CommandResult> {
  return onPhone(opts, async (session) => {
    await callPhone("launch", { session, package: packageName, activity, meanwhile: opts.meanwhile });
    return { data: { sessionId: session, packageName }, lines: [`launched ${packageName} on the phone`] };
  });
}

export function phoneScreenshot(opts: PhoneTargetOptions & ScreenshotTargetOptions): Promise<CommandResult> {
  if (opts.out === undefined || opts.run !== undefined) {
    throw new Error("A phone session keeps no run. Pass --out <path> to save the screenshot");
  }
  const outPath = path.resolve(opts.out);
  return onPhone(opts, async (session) => {
    const png = await getPhoneScreenshot(session);
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    await fs.promises.writeFile(outPath, png);
    return { data: { path: outPath, sessionId: session }, lines: [`screenshot saved to ${outPath}`] };
  });
}

export function readPhoneUiTree(
  opts: PhoneTargetOptions,
): Promise<{ target: Record<string, unknown>; xml: string; density: number | null }> {
  return onPhone(opts, async (session) => {
    const tree = await getPhoneUiTree(session, { meanwhile: opts.meanwhile });
    return { target: { sessionId: session, package: tree.package }, xml: tree.xml, density: tree.density };
  });
}
