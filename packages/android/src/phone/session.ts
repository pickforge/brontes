import {
  createSession,
  destroySessionRecord,
  getSession,
  pickforgeHome,
  retainSessionLogs,
  stopSessionAgentInput,
  updateSession,
  withAgentPermit,
  withSessionVncLock,
  type EnvLike,
  type LocalSessionTeardownFinalizer,
  type PhoneLegHandle,
  type PhoneLiveStatus,
  type SessionVncLockOptions,
} from "@pickforge/lab-core";
import { callPhone, dialPhone, getPhoneStatus, lostRequest } from "./client.js";
import { PhoneConnectionLost } from "./connection.js";
import { PhoneError } from "./errors.js";

/** Longer than a request, because the phone may first have to start its accessibility service. */
const TAKE_TIMEOUT_MS = 30_000;
const RELEASE_TIMEOUT_MS = 5_000;
/** Short, so a phone without network does not hold up the status of other sessions. */
const STATUS_TIMEOUT_MS = 2_000;
const UNREACHABLE_MEMORY_MS = 5_000;
const DEFAULT_HOLDER_TITLE = "Brontes";

/** By state directory, because each one has its own phone. */
const unreachableUntil = new Map<string, number>();

export function isPhoneSessionId(id: string | undefined): id is string {
  return id?.startsWith("phone-") === true;
}

export interface CreatePhoneSessionOptions {
  projectDir: string;
  /** Already parsed. The phone shows it as the name of whoever has it. */
  title?: string;
  registryEnv?: EnvLike;
  env?: EnvLike;
  signal?: AbortSignal;
}

/** Takes the paired phone. The record only becomes running, and so usable, once the phone agreed. */
export async function createPhoneSession(opts: CreatePhoneSessionOptions): Promise<PhoneLegHandle> {
  const { registryEnv = process.env, env, signal, title } = opts;
  const { connection, device } = await dialPhone({ env, signal });
  unreachableUntil.delete(pickforgeHome(env));
  try {
    const { id } = await createSession(
      { type: "phone", projectDir: opts.projectDir, phone: { device }, ...(title === undefined ? {} : { title }) },
      registryEnv,
    );
    try {
      await connection.request("take", { session: id, title: title ?? DEFAULT_HOLDER_TITLE }, { signal, timeoutMs: TAKE_TIMEOUT_MS });
      await withSessionVncLock(id, registryEnv, async () => {
        if ((await getSession(id, registryEnv))?.status !== "starting") {
          throw new Error(`Session ${id} was stopped while it was starting`);
        }
        await updateSession(id, { status: "running" }, registryEnv);
      });
      return { id, device };
    } catch (error) {
      // Only a refusal proves that the phone was not taken.
      if (!(error instanceof PhoneError)) await releasePhone(id, env);
      await destroySessionRecord(id, registryEnv, "failed").catch(() => {});
      throw error instanceof PhoneConnectionLost ? lostRequest("take", error.reason) : error;
    }
  } finally {
    connection.close();
  }
}

/** Gives the phone back. Returns a note when the phone could not be told. */
async function releasePhone(id: string, env: EnvLike | undefined, signal?: AbortSignal): Promise<string | undefined> {
  try {
    await callPhone("release", { session: id }, { env, signal, connectTimeoutMs: RELEASE_TIMEOUT_MS, timeoutMs: RELEASE_TIMEOUT_MS });
    return undefined;
  } catch (error) {
    if (error instanceof PhoneError && error.code === "not_taken") return undefined;
    const code = error instanceof PhoneError ? error.code : "error";
    return `Session ${id} was removed, but the phone could not be told (${code}). It ends the session by itself after a few minutes without a command.`;
  }
}

/**
 * Runs one request of a phone session. When the phone says that the session is over, because the
 * person stopped it or it was idle, the record goes too.
 */
export async function withPhoneSession<T>(id: string, env: EnvLike, use: () => Promise<T>): Promise<T> {
  try {
    return await withAgentPermit(id, env, use);
  } catch (error) {
    await dropEndedPhoneSession(id, env, error);
    throw error;
  }
}

/** Removes the record when `error` says that the phone ended the session. */
export async function dropEndedPhoneSession(id: string, env: EnvLike, error: unknown): Promise<void> {
  if (error instanceof PhoneError && error.code === "not_taken") await destroyPhoneSession(id, env, { env }).catch(() => {});
}

export interface PhoneSessionOpOptions {
  env?: EnvLike;
  onNote?: (note: string) => void;
}

/** A phone out of reach never keeps the record: it frees itself when idle. */
export async function teardownPhoneSession(
  id: string,
  registryEnv: EnvLike,
  opts: PhoneSessionOpOptions,
  finalize: LocalSessionTeardownFinalizer,
  options: SessionVncLockOptions = {},
): Promise<void> {
  await withSessionVncLock(id, registryEnv, async () => {
    const record = await getSession(id, registryEnv);
    if (record?.type !== "phone") throw new Error(`Phone session not found: ${id}`);
    await stopSessionAgentInput(id, registryEnv);
    const note = await releasePhone(id, opts.env, options.signal);
    if (note !== undefined) opts.onNote?.(note);
    await retainSessionLogs(record, registryEnv);
    await finalize();
  }, options);
}

export async function destroyPhoneSession(
  id: string,
  registryEnv: EnvLike = process.env,
  opts: PhoneSessionOpOptions = {},
  options: SessionVncLockOptions = {},
): Promise<void> {
  await teardownPhoneSession(id, registryEnv, opts, () => destroySessionRecord(id, registryEnv), options);
}

/** Several old records must not each wait for the same phone, so an unreachable one is remembered briefly. */
export async function getPhoneSessionStatus(id: string, env: EnvLike = process.env): Promise<PhoneLiveStatus> {
  const home = pickforgeHome(env);
  if (Date.now() < (unreachableUntil.get(home) ?? 0)) return { reachable: false, error: "phone_unreachable" };
  try {
    const status = await getPhoneStatus({ env, connectTimeoutMs: STATUS_TIMEOUT_MS, timeoutMs: STATUS_TIMEOUT_MS });
    const taken = status.session === id;
    return { reachable: true, taken, control: taken ? status.control : "none", locked: status.locked };
  } catch (error) {
    const code = error instanceof PhoneError ? error.code : "error";
    if (code === "phone_unreachable") unreachableUntil.set(home, Date.now() + UNREACHABLE_MEMORY_MS);
    return { reachable: false, error: code };
  }
}
