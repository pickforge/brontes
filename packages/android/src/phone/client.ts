import { setTimeout as delay } from "node:timers/promises";
import type { EnvLike } from "@pickforge/lab-core";
import { openPhone, PhoneConnectionLost, type PhoneConnection } from "./connection.js";
import { PhoneError, phoneText } from "./errors.js";
import { loadPhonePairing, phoneAddress } from "./store.js";

const CONNECT_TIMEOUT_MS = 10_000;
const MIN_CONNECT_MS = 2_000;
const OP_TIMEOUT_MS = 20_000;
const SCREENSHOT_TIMEOUT_MS = 45_000;
/** The longest `wait` one request may ask for. */
const MAX_WAIT_MS = 25_000;
const WAIT_MARGIN_MS = 10_000;
const RECONNECT_MS = 1_500;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Repeating one of these on a screen that already moved can do harm, so a lost answer is never retried. */
const INPUT_OPS = new Set(["tap", "swipe", "type", "back", "home", "launch"]);
/** Reads, and the release of one named session, are safe to send again. */
const REPEATABLE_OPS = new Set(["status", "tree", "screenshot", "release"]);

/** What an agent may say it does after a command. The phone shows it in the person's language. */
export const PHONE_ACTIVITIES = ["watching", "listening", "reading", "waiting", "your_turn"] as const;
export type PhoneActivity = typeof PHONE_ACTIVITIES[number];

export interface PhoneCallOptions {
  env?: EnvLike;
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  timeoutMs?: number;
}

export interface DialedPhone {
  connection: PhoneConnection;
  device: string;
}

/** What a request without an answer means to the caller. */
export function lostRequest(op: string, reason: PhoneConnectionLost["reason"]): Error {
  if (INPUT_OPS.has(op)) return new PhoneError("outcome_unknown");
  return reason === "aborted" ? new Error("The phone request was cancelled") : new PhoneError("phone_unreachable");
}

/** Connects to the paired phone and signs in. The caller closes the connection. */
export async function dialPhone(opts: PhoneCallOptions = {}): Promise<DialedPhone> {
  const env = opts.env ?? process.env;
  const pairing = await loadPhonePairing(env);
  const deadline = Date.now() + (opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  const wait = () => ({ signal: opts.signal, timeoutMs: Math.max(1, deadline - Date.now()) });
  let connection: PhoneConnection | undefined;
  try {
    connection = await openPhone({ address: phoneAddress(pairing, env), fingerprint: pairing.fingerprint, ...wait() });
    const { device } = await connection.hello({ token: pairing.token }, wait());
    return { connection, device: phoneText(device, 80) || pairing.device };
  } catch (error) {
    connection?.close();
    throw error instanceof PhoneConnectionLost ? lostRequest("connect", error.reason) : error;
  }
}

/**
 * Sends one request on its own connection. An idle connection would die unnoticed when the
 * phone changes network, and an input written to it would have an unknown result.
 */
export async function callPhone(
  op: string,
  fields: Record<string, unknown> = {},
  opts: PhoneCallOptions = {},
): Promise<Record<string, unknown>> {
  // Releasing whoever has the phone could hit a newer session the second time.
  for (let mayRepeat = REPEATABLE_OPS.has(op) && fields.any !== true; ; mayRepeat = false) {
    const { connection } = await dialPhone(opts);
    try {
      return await connection.request(op, fields, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? OP_TIMEOUT_MS });
    } catch (error) {
      if (!(error instanceof PhoneConnectionLost)) throw error;
      if (!mayRepeat || error.reason !== "dropped") throw lostRequest(op, error.reason);
    } finally {
      connection.close();
    }
  }
}

export type PhoneControl = "none" | "agent" | "human";

export interface PhoneStatus {
  allowed: boolean;
  locked: boolean;
  screenOn: boolean;
  carModeUntil: number | null;
  /** The session that has the phone. */
  session: string | null;
  control: PhoneControl;
}

function parseControl(value: unknown): PhoneControl {
  if (value === "none" || value === "agent" || value === "human") return value;
  throw new PhoneError("bad_answer");
}

export async function getPhoneStatus(opts: PhoneCallOptions = {}): Promise<PhoneStatus> {
  const data = await callPhone("status", {}, opts);
  return {
    allowed: data.allowed === true,
    locked: data.locked === true,
    screenOn: data.screenOn === true,
    carModeUntil: typeof data.carModeUntil === "number" ? data.carModeUntil : null,
    session: typeof data.session === "string" ? phoneText(data.session, 80) : null,
    control: parseControl(data.control),
  };
}

/** Who controls the phone, as one session sees it. */
export async function getPhoneTakeover(
  session: string,
  opts: PhoneCallOptions = {},
): Promise<{ active: boolean; control: PhoneControl; locked: boolean }> {
  const status = await getPhoneStatus(opts);
  const control = status.session === session ? status.control : "none";
  return { active: control === "human", control, locked: status.locked };
}

export interface PhoneUiTree {
  xml: string;
  density: number | null;
  package: string;
}

export async function getPhoneUiTree(session: string, opts: PhoneCallOptions & { meanwhile?: PhoneActivity } = {}): Promise<PhoneUiTree> {
  const data = await callPhone("tree", { session, meanwhile: opts.meanwhile }, opts);
  const xml = typeof data.xml === "string" ? data.xml.trim() : "";
  if (!xml.startsWith("<?xml") && !xml.startsWith("<hierarchy")) throw new PhoneError("bad_answer");
  const density = typeof data.density === "number" && data.density > 0 ? data.density : null;
  return { xml, density, package: phoneText(data.package, 200) };
}

export async function getPhoneScreenshot(session: string, opts: PhoneCallOptions = {}): Promise<Buffer> {
  const { png } = await callPhone("screenshot", { session }, { timeoutMs: SCREENSHOT_TIMEOUT_MS, ...opts });
  const data = Buffer.from(typeof png === "string" ? png : "", "base64");
  if (!data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) throw new PhoneError("bad_answer");
  return data;
}

/** One question to the phone, which answers when the person gives it back or after `timeoutMs`. */
async function askForReturn(
  session: string,
  left: () => number,
  opts: { env?: EnvLike; signal?: AbortSignal },
): Promise<PhoneControl> {
  // Even a wait of zero needs time to ask once.
  const connectTimeoutMs = Math.max(MIN_CONNECT_MS, Math.min(CONNECT_TIMEOUT_MS, left()));
  const { connection } = await dialPhone({ ...opts, connectTimeoutMs });
  try {
    const timeoutMs = Math.min(MAX_WAIT_MS, left());
    const { control } = await connection.request("wait", { session, timeoutMs }, { signal: opts.signal, timeoutMs: timeoutMs + WAIT_MARGIN_MS });
    return parseControl(control);
  } catch (error) {
    throw error instanceof PhoneConnectionLost ? lostRequest("wait", error.reason) : error;
  } finally {
    connection.close();
  }
}

/**
 * Waits until the person gives the phone back. False when they still had it after `timeoutMs`.
 * The phone may change network meanwhile, so it only counts as unreachable at the end.
 */
export async function waitForPhoneReturn(
  session: string,
  opts: { env?: EnvLike; signal?: AbortSignal; timeoutMs: number },
): Promise<boolean> {
  const deadline = Date.now() + opts.timeoutMs;
  const left = (): number => Math.max(0, deadline - Date.now());
  for (;;) {
    try {
      const control = await askForReturn(session, left, { env: opts.env, signal: opts.signal });
      // A return after the deadline belongs to the next wait.
      if (control !== "human") return left() > 0 || opts.timeoutMs === 0;
      if (left() === 0) return false;
    } catch (error) {
      if (!(error instanceof PhoneError) || error.code !== "phone_unreachable" || left() === 0) throw error;
      await delay(Math.min(RECONNECT_MS, left()), undefined, { signal: opts.signal });
    }
  }
}
