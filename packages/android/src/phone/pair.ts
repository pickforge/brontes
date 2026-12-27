import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { EnvLike } from "@pickforge/lab-core";
import { installApk, launchApp, runAdb } from "../adb.js";
import { openPhone, PHONE_PORT, PhoneConnectionLost, type PhoneConnection } from "./connection.js";
import { PhoneError, phoneText } from "./errors.js";
import { isPrivateNetworkAddress, parsePhoneAddress, phoneAddressOverride, savePhonePairing } from "./store.js";

export const PHONE_PACKAGE = "dev.pickforge.brontes.phone";
/** How long the app may take to open its pairing port. */
const LISTENER_TIMEOUT_MS = 10_000;
const LISTENER_RETRY_MS = 300;
const ALLOW_TIMEOUT_MS = 120_000;

export interface PairPhoneOptions {
  serial: string;
  /** Installs this APK first. */
  apkPath?: string;
  env?: EnvLike;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface PairedPhone {
  device: string;
  address: string;
  app: string;
}

async function adb(opts: PairPhoneOptions, args: string[], what: string): Promise<string> {
  const result = await runAdb({ serial: opts.serial, args, env: opts.env, signal: opts.signal });
  if (!result.ok || /\b(?:Security|IllegalArgument)Exception\b|^Error/m.test(result.stdout + result.stderr)) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").find((line) => line.trim() !== "");
    throw new Error(`Could not ${what}: ${detail ?? "adb failed"}`);
  }
  return result.stdout;
}

async function prepareApp(opts: PairPhoneOptions): Promise<void> {
  if (opts.apkPath !== undefined) {
    opts.onProgress?.("Installing the phone app");
    await installApk({ serial: opts.serial, apkPath: opts.apkPath, env: opts.env, signal: opts.signal });
  }
  const grant = (permission: string) =>
    adb(opts, ["shell", "pm", "grant", PHONE_PACKAGE, `android.permission.${permission}`], `grant ${permission}`);
  await grant("WRITE_SECURE_SETTINGS");
  await grant("POST_NOTIFICATIONS");
  // Android 17 added this permission. Earlier versions reject the name.
  await grant("ACCESS_LOCAL_NETWORK").catch(() => opts.signal?.throwIfAborted());
  await adb(opts, ["shell", "dumpsys", "deviceidle", "whitelist", `+${PHONE_PACKAGE}`], "exempt the app from battery optimisation");
  await launchApp({ serial: opts.serial, packageName: PHONE_PACKAGE, activity: ".PairActivity", env: opts.env, signal: opts.signal });
}

/** Runs `use` with a loopback port that reaches the app over the cable, and always closes it again. */
async function withForward<T>(opts: PairPhoneOptions, use: (port: number) => Promise<T>): Promise<T> {
  // Without the signal, so a cancelled call still learns which port to remove.
  const uncancelled = { ...opts, signal: undefined };
  const port = Number((await adb(uncancelled, ["forward", "tcp:0", `tcp:${PHONE_PORT}`], "reach the phone over the cable")).trim());
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("adb did not report the forwarded port");
  try {
    opts.signal?.throwIfAborted();
    return await use(port);
  } finally {
    await adb(uncancelled, ["forward", "--remove", `tcp:${port}`], "close the cable connection").catch((error: Error) => {
      opts.onProgress?.(`${error.message}. Remove it with: adb forward --remove tcp:${port}`);
    });
  }
}

async function openPairingPort(port: number, signal: AbortSignal | undefined): Promise<PhoneConnection> {
  const deadline = Date.now() + LISTENER_TIMEOUT_MS;
  for (;;) {
    try {
      return await openPhone({ address: { host: "127.0.0.1", port }, timeoutMs: Math.max(1, deadline - Date.now()), signal });
    } catch (error) {
      if (!(error instanceof PhoneError)) throw error;
      if (Date.now() + LISTENER_RETRY_MS >= deadline) {
        throw new PhoneError("phone_unreachable", "The phone app did not open its pairing screen. Unlock the phone and pair it again.");
      }
      await delay(LISTENER_RETRY_MS, undefined, { signal });
    }
  }
}

/** Both sides derive it from the token, so the person can see that the phone talks to this PC. */
function pairingCode(token: string): string {
  const digest = createHash("sha256").update(token, "ascii").digest();
  return String(digest.readUInt32BE(0) % 10_000).padStart(4, "0");
}

async function askPhone(connection: PhoneConnection, token: string, opts: PairPhoneOptions): Promise<Record<string, unknown>> {
  opts.onProgress?.(`Check that the phone shows the code ${pairingCode(token)}, then tap Allow on it`);
  const name = phoneText(os.hostname(), 60) || "PC";
  return connection.hello({ pair: { name, token } }, { timeoutMs: ALLOW_TIMEOUT_MS, signal: opts.signal });
}

function unansweredPairing(error: unknown): unknown {
  if (!(error instanceof PhoneConnectionLost)) return error;
  if (error.reason === "aborted") return new Error("Pairing was cancelled");
  return new PhoneError("pairing_refused", error.reason === "timeout"
    ? "Nobody tapped Allow on the phone in time. Pair it again."
    : "The phone closed the pairing screen. Pair it again.");
}

/**
 * Pairs the phone behind an adb serial. The certificate seen over the cable is the one every later
 * connection must show. The stored pairing changes only after everything worked.
 */
export async function pairPhone(opts: PairPhoneOptions): Promise<PairedPhone> {
  const env = opts.env ?? process.env;
  const override = phoneAddressOverride(env);
  if (override !== undefined) parsePhoneAddress(override);
  await prepareApp(opts);
  return withForward(opts, async (port) => {
    const connection = await openPairingPort(port, opts.signal);
    try {
      const token = randomBytes(32).toString("hex");
      const answer = await askPhone(connection, token, opts);
      const addresses: unknown[] = Array.isArray(answer.addresses) ? answer.addresses : [];
      const address = override ?? addresses.find(isPrivateNetworkAddress);
      if (address === undefined) throw new PhoneError("no_private_network");
      const device = phoneText(answer.device, 80) || "Android phone";
      await savePhonePairing({ device, address, fingerprint: connection.fingerprint, token }, env);
      return { device, address, app: phoneText(answer.app, 40) };
    } catch (error) {
      throw unansweredPairing(error);
    } finally {
      connection.close();
    }
  });
}
