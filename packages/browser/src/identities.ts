import { randomBytes } from "node:crypto";
import fs from "node:fs";
import {
  DirHandle,
  pickforgeHome,
  validateEgressConfig,
  type EgressConfig,
  type EnvLike,
} from "@pickforge/lab-core";
import { validateBrowserProfileName } from "./profiles.js";

/**
 * Persistent Browser Identity store (#631).
 *
 * Binds one stable fingerprint seed, engine (`chromium` or `camoufox`), named
 * profile, coherent OS/viewport/locale/timezone settings, and per-session
 * egress policy into one reusable product unit stored under
 * `${PICKFORGE_HOME}/identities/<name>.json` (mode `0700` dir / `0600` file).
 */

export type IdentityEngine = "chromium" | "camoufox";
/** Only Linux is supported until full cross-OS UA/font coherence is implemented. */
export type IdentityOs = "linux";

export interface IdentityViewport {
  width: number;
  height: number;
}

export interface IdentityGeolocation {
  latitude: number;
  longitude: number;
}

export interface BrowserIdentity {
  name: string;
  engine: IdentityEngine;
  profile: string;
  fingerprintSeed: string;
  os: IdentityOs;
  viewport: IdentityViewport;
  locale: string;
  timezone: string;
  geolocation?: IdentityGeolocation;
  egress: EgressConfig;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBrowserIdentityInput {
  name: string;
  engine?: IdentityEngine;
  profile?: string;
  os?: IdentityOs;
  viewport?: IdentityViewport;
  locale?: string;
  timezone?: string;
  geolocation?: IdentityGeolocation;
  egress?: EgressConfig;
}

const IDENTITY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LOCALE_PATTERN = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
const TIMEZONE_PATTERN = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/;
const SEED_PATTERN = /^[a-f0-9]{32}$/;

const DEFAULT_VIEWPORT: IdentityViewport = { width: 1280, height: 800 };

export function validateIdentityName(name: string): void {
  if (!IDENTITY_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid identity name "${name}": expected [a-z0-9][a-z0-9-]{0,31}`);
  }
}

function validateViewport(viewport: IdentityViewport): IdentityViewport {
  const { width, height } = viewport;
  const okW = Number.isInteger(width) && width >= 320 && width <= 4096;
  const okH = Number.isInteger(height) && height >= 240 && height <= 4096;
  if (!okW || !okH) {
    throw new Error(`Invalid identity viewport ${width}x${height}: expected 320..4096 x 240..4096`);
  }
  return { width, height };
}

function validateGeolocation(geo: IdentityGeolocation | undefined): IdentityGeolocation | undefined {
  if (geo === undefined) return undefined;
  const validLat = Number.isFinite(geo.latitude) && geo.latitude >= -90 && geo.latitude <= 90;
  const validLon = Number.isFinite(geo.longitude) && geo.longitude >= -180 && geo.longitude <= 180;
  if (!validLat || !validLon) {
    throw new Error("Invalid identity geolocation coordinates");
  }
  return { latitude: geo.latitude, longitude: geo.longitude };
}

function assertPrivateDir(dir: DirHandle): void {
  const uid = process.getuid?.();
  if ((uid !== undefined && dir.stat.uid !== uid) || (dir.stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing unsafe identities directory ${dir.dir}: must be mode 0700 owned by user`);
  }
}

async function openIdentitiesRoot(env: EnvLike, create: boolean): Promise<DirHandle | undefined> {
  const home = pickforgeHome(env);
  if (create) await fs.promises.mkdir(home, { recursive: true, mode: 0o700 });
  let base: DirHandle;
  try {
    base = await DirHandle.open(home, { followFinal: true });
  } catch {
    if (!create) return undefined;
    throw new Error(`Cannot open Pickforge home: ${home}`);
  }
  try {
    const dir = create
      ? await base.ensureChildDir("identities", 0o700)
      : await base.openChild("identities");
    try {
      assertPrivateDir(dir);
      return dir;
    } catch (error) {
      await dir.close();
      throw error;
    }
  } catch (error) {
    if (!create && (await base.lstatChild("identities")) === undefined) return undefined;
    throw error;
  } finally {
    await base.close();
  }
}

function assertIdentityEngine(engine: unknown): IdentityEngine {
  if (engine !== "chromium" && engine !== "camoufox") {
    throw new Error(`Invalid identity engine "${String(engine)}": expected "chromium" or "camoufox"`);
  }
  return engine;
}

function assertIdentityOs(osName: unknown): IdentityOs {
  if (osName !== "linux") {
    throw new Error(
      `Unsupported identity OS "${String(osName)}": only "linux" is supported until cross-OS UA/font spoofing is coherent`,
    );
  }
  return osName;
}

function assertLocaleAndTimezone(locale: unknown, timezone: unknown): void {
  if (typeof locale !== "string" || !LOCALE_PATTERN.test(locale)) {
    throw new Error(`Invalid locale "${String(locale)}"`);
  }
  if (typeof timezone !== "string" || !TIMEZONE_PATTERN.test(timezone)) {
    throw new Error(`Invalid timezone "${String(timezone)}"`);
  }
}

function parseStoredIdentity(raw: string, expectedName: string): BrowserIdentity {
  const value = JSON.parse(raw) as Partial<BrowserIdentity>;
  if (value === null || typeof value !== "object" || value.name !== expectedName) {
    throw new Error(`Identity file mismatch: expected "${expectedName}"`);
  }
  if (typeof value.fingerprintSeed !== "string" || !SEED_PATTERN.test(value.fingerprintSeed)) {
    throw new Error(`Invalid fingerprintSeed in identity "${expectedName}"`);
  }
  assertIdentityEngine(value.engine);
  assertIdentityOs(value.os);
  if (typeof value.profile !== "string") {
    throw new Error(`Missing profile in identity "${expectedName}"`);
  }
  validateBrowserProfileName(value.profile);
  if (value.viewport === undefined || typeof value.viewport !== "object" || value.viewport === null) {
    throw new Error(`Missing viewport in identity "${expectedName}"`);
  }
  validateViewport(value.viewport);
  assertLocaleAndTimezone(value.locale, value.timezone);
  validateGeolocation(value.geolocation);
  if (value.egress === undefined || typeof value.egress !== "object" || value.egress === null) {
    throw new Error(`Missing egress in identity "${expectedName}"`);
  }
  validateEgressConfig(value.egress);
  return value as BrowserIdentity;
}

async function readIdentityFile(root: DirHandle, name: string): Promise<BrowserIdentity | undefined> {
  const fileName = `${name}.json`;
  const stat = await root.lstatChild(fileName);
  if (stat === undefined) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing unsafe identity entry "${name}": not a regular file`);
  }
  const uid = process.getuid?.();
  if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing unsafe identity "${name}": expected mode 0600 owned by user`);
  }
  const handle = await root.openFile(fileName, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return parseStoredIdentity(await handle.readFile("utf8"), name);
  } finally {
    await handle.close();
  }
}

/** Create and persist a new stable browser identity. Fails if the name already exists. */
export async function createBrowserIdentity(
  input: CreateBrowserIdentityInput,
  env: EnvLike = process.env,
): Promise<BrowserIdentity> {
  validateIdentityName(input.name);
  const engine = assertIdentityEngine(input.engine ?? "chromium");
  const profile = input.profile ?? input.name;
  validateBrowserProfileName(profile);
  const osName = assertIdentityOs(input.os ?? "linux");
  const viewport = validateViewport(input.viewport ?? DEFAULT_VIEWPORT);
  const locale = input.locale ?? "en-US";
  const timezone = input.timezone ?? "UTC";
  assertLocaleAndTimezone(locale, timezone);
  const geolocation = validateGeolocation(input.geolocation);
  const egress: EgressConfig = input.egress ?? { mode: "direct" };
  validateEgressConfig(egress);

  const now = new Date().toISOString();
  const identity: BrowserIdentity = {
    name: input.name,
    engine,
    profile,
    fingerprintSeed: randomBytes(16).toString("hex"),
    os: osName,
    viewport,
    locale,
    timezone,
    ...(geolocation === undefined ? {} : { geolocation }),
    egress,
    createdAt: now,
    updatedAt: now,
  };

  const root = (await openIdentitiesRoot(env, true))!;
  try {
    const file = await root.openFile(`${input.name}.json`, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(identity, null, 2)}\n`);
    } finally {
      await file.close();
    }
    return identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Browser identity "${input.name}" already exists`);
    }
    throw error;
  } finally {
    await root.close();
  }
}

/** Read one stored browser identity by name, or `undefined` when absent. */
export async function getBrowserIdentity(
  name: string,
  env: EnvLike = process.env,
): Promise<BrowserIdentity | undefined> {
  validateIdentityName(name);
  const root = await openIdentitiesRoot(env, false);
  if (root === undefined) return undefined;
  try {
    return await readIdentityFile(root, name);
  } finally {
    await root.close();
  }
}

/** List all stored browser identities sorted by name. */
export async function listBrowserIdentities(
  env: EnvLike = process.env,
): Promise<BrowserIdentity[]> {
  const root = await openIdentitiesRoot(env, false);
  if (root === undefined) return [];
  try {
    const results: BrowserIdentity[] = [];
    for (const entry of (await root.readEntryNames()).sort()) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.slice(0, -".json".length);
      if (!IDENTITY_NAME_PATTERN.test(name)) continue;
      const identity = await readIdentityFile(root, name);
      if (identity !== undefined) results.push(identity);
    }
    return results;
  } finally {
    await root.close();
  }
}

/** Delete a stored browser identity record (does not delete the underlying profile data). */
export async function deleteBrowserIdentity(
  name: string,
  env: EnvLike = process.env,
): Promise<boolean> {
  validateIdentityName(name);
  const root = await openIdentitiesRoot(env, false);
  if (root === undefined) return false;
  try {
    return await root.unlinkChild(`${name}.json`);
  } finally {
    await root.close();
  }
}

const SEED_CORES = [4, 8, 12] as const;
const SEED_MEMORY_GB = [4, 8] as const;

/**
 * Derive a coherent Camoufox `CAMOU_CONFIG_*` JSON object from a persistent
 * identity: keeps screen dimensions aligned with Xvfb, sets Linux platform,
 * locale, timezone, optional geolocation, and derives stable
 * `navigator.hardwareConcurrency` and `navigator.deviceMemory` from
 * `fingerprintSeed`.
 */
export function buildCamoufoxConfigFromIdentity(
  identity: BrowserIdentity,
): Record<string, string | number | boolean> {
  const [language, region] = identity.locale.split("-");
  const taskbarDelta = 32;
  const seedWord = Number.parseInt(identity.fingerprintSeed.slice(0, 8), 16) >>> 0;
  const cores = SEED_CORES[seedWord % SEED_CORES.length]!;
  const memoryGb = SEED_MEMORY_GB[(seedWord >>> 4) % SEED_MEMORY_GB.length]!;
  const config: Record<string, string | number | boolean> = {
    "screen.width": identity.viewport.width,
    "screen.height": identity.viewport.height,
    "screen.availWidth": identity.viewport.width,
    "screen.availHeight": Math.max(200, identity.viewport.height - taskbarDelta),
    "window.outerWidth": identity.viewport.width,
    "window.outerHeight": Math.max(200, identity.viewport.height - taskbarDelta),
    timezone: identity.timezone,
    "locale:language": language ?? "en",
    "navigator.platform": "Linux x86_64",
    "navigator.hardwareConcurrency": cores,
    "navigator.deviceMemory": memoryGb,
  };
  if (region !== undefined && region !== "") {
    config["locale:region"] = region.toUpperCase();
  }
  if (identity.geolocation !== undefined) {
    config["geolocation:latitude"] = identity.geolocation.latitude;
    config["geolocation:longitude"] = identity.geolocation.longitude;
  }
  return config;
}
