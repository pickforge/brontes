import fs from "node:fs";
import { isIPv4 } from "node:net";
import path from "node:path";
import { pickforgeHome, readPickforgeEnv, type EnvLike } from "@pickforge/lab-core";
import { PHONE_PORT, type PhoneAddress } from "./connection.js";
import { PhoneError } from "./errors.js";

const STORE_NAME = "phone.json";
const MAX_STORE_BYTES = 16 * 1024;

export interface PhonePairing {
  device: string;
  /** Host, or host:port. */
  address: string;
  /** SHA-256 of the phone's certificate (DER), in hex. */
  fingerprint: string;
  token: string;
}

function storePath(env: EnvLike): string {
  return path.join(pickforgeHome(env), STORE_NAME);
}

export function parsePhoneAddress(raw: string): PhoneAddress {
  const match = /^([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(raw);
  const port = match?.[2] === undefined ? PHONE_PORT : Number(match[2]);
  if (match === null || port < 1 || port > 65_535) throw new Error("Invalid phone address: expected a host or host:port");
  return { host: match[1]!, port };
}

/** For emulator tests, which have no private network address. */
export function phoneAddressOverride(env: EnvLike): string | undefined {
  return readPickforgeEnv(env, "PHONE_ADDRESS") || undefined;
}

export function phoneAddress(pairing: PhonePairing, env: EnvLike): PhoneAddress {
  return parsePhoneAddress(phoneAddressOverride(env) ?? pairing.address);
}

/** Whether the address is in 100.64.0.0/10, the range a private network such as Tailscale uses. */
export function isPrivateNetworkAddress(address: unknown): address is string {
  if (typeof address !== "string" || !isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 100 && second! >= 64 && second! <= 127;
}

function parsePairing(raw: string): PhonePairing | undefined {
  try {
    const { device, address, fingerprint, token } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof device !== "string" || typeof address !== "string") return undefined;
    if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return undefined;
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return undefined;
    parsePhoneAddress(address);
    return { device, address, fingerprint, token };
  } catch {
    // The parser quotes its input, which holds the token.
    return undefined;
  }
}

async function readStore(file: string): Promise<string> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    return stat.isFile() && stat.size <= MAX_STORE_BYTES ? await handle.readFile("utf8") : "";
  } finally {
    await handle.close();
  }
}

export async function loadPhonePairing(env: EnvLike = process.env): Promise<PhonePairing> {
  const file = storePath(env);
  let raw: string;
  try {
    raw = await readStore(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PhoneError("not_paired");
    throw error;
  }
  const pairing = parsePairing(raw);
  if (pairing === undefined) throw new PhoneError("not_paired", `${file} is not valid. Pair the phone again by cable.`);
  return pairing;
}

/** Replaces the pairing in one step, so a failure keeps the old one. */
export async function savePhonePairing(pairing: PhonePairing, env: EnvLike): Promise<void> {
  const home = pickforgeHome(env);
  await fs.promises.mkdir(home, { recursive: true, mode: 0o700 });
  const dir = await fs.promises.mkdtemp(path.join(home, ".phone-"));
  try {
    const staged = path.join(dir, "pairing");
    await fs.promises.writeFile(staged, `${JSON.stringify(pairing)}\n`, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(staged, storePath(env));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export async function removePhonePairing(env: EnvLike): Promise<void> {
  await fs.promises.rm(storePath(env), { force: true });
}
