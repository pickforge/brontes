import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCamoufoxConfigFromIdentity,
  createBrowserIdentity,
  deleteBrowserIdentity,
  getBrowserIdentity,
  listBrowserIdentities,
  validateIdentityName,
} from "../src/identities.js";

describe("browser identities", () => {
  let home: string;
  let env: { PICKFORGE_HOME: string };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-identities-"));
    env = { PICKFORGE_HOME: home };
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("creates, reads, lists, and deletes persistent identities with 0600 permissions", async () => {
    const created = await createBrowserIdentity(
      {
        name: "work-br",
        engine: "camoufox",
        profile: "work-login",
        os: "linux",
        viewport: { width: 1440, height: 900 },
        locale: "pt-BR",
        timezone: "America/Sao_Paulo",
        geolocation: { latitude: -23.55, longitude: -46.63 },
        egress: { mode: "tailscale", exitNode: "br-sp-exit" },
      },
      env,
    );

    expect(created.fingerprintSeed).toMatch(/^[a-f0-9]{32}$/);
    const dirStat = fs.statSync(path.join(home, "identities"));
    const fileStat = fs.statSync(path.join(home, "identities", "work-br.json"));
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const fetched = await getBrowserIdentity("work-br", env);
    expect(fetched).toEqual(created);
    expect((await listBrowserIdentities(env)).map((i) => i.name)).toEqual(["work-br"]);

    await expect(createBrowserIdentity({ name: "work-br" }, env)).rejects.toThrow("already exists");
    expect(await deleteBrowserIdentity("work-br", env)).toBe(true);
    expect(await getBrowserIdentity("work-br", env)).toBeUndefined();
  });

  it("rejects unsafe permissions and symlinked identity files", async () => {
    await createBrowserIdentity({ name: "safe-one" }, env);
    const filePath = path.join(home, "identities", "safe-one.json");
    fs.chmodSync(filePath, 0o644);
    await expect(getBrowserIdentity("safe-one", env)).rejects.toThrow("mode 0600");

    const target = path.join(home, "elsewhere.json");
    fs.writeFileSync(target, "{}");
    fs.symlinkSync(target, path.join(home, "identities", "link-one.json"));
    await expect(getBrowserIdentity("link-one", env)).rejects.toThrow("not a regular file");
  });

  it("validates names, viewports, locales, timezones, OS, and stored JSON schema", async () => {
    expect(() => validateIdentityName("../bad")).toThrow("Invalid identity name");
    await expect(
      createBrowserIdentity({ name: "bad-vp", viewport: { width: 100, height: 100 } }, env),
    ).rejects.toThrow("Invalid identity viewport");
    await expect(
      createBrowserIdentity({ name: "bad-loc", locale: "invalid_locale!" }, env),
    ).rejects.toThrow("Invalid locale");
    await expect(
      createBrowserIdentity({ name: "bad-tz", timezone: "Bad TZ!" }, env),
    ).rejects.toThrow("Invalid timezone");
    await expect(
      createBrowserIdentity({ name: "bad-os", os: "macos" as "linux" }, env),
    ).rejects.toThrow("Unsupported identity OS");

    await createBrowserIdentity({ name: "corrupt-eng" }, env);
    const corruptPath = path.join(home, "identities", "corrupt-eng.json");
    const stored = JSON.parse(fs.readFileSync(corruptPath, "utf8")) as Record<string, unknown>;
    stored.engine = "webkit";
    fs.writeFileSync(corruptPath, JSON.stringify(stored), { mode: 0o600 });
    await expect(getBrowserIdentity("corrupt-eng", env)).rejects.toThrow("Invalid identity engine");
  });

  it("derives coherent Linux Camoufox config and seed-based hardware hints", async () => {
    const id = await createBrowserIdentity(
      {
        name: "camou-sp",
        engine: "camoufox",
        os: "linux",
        viewport: { width: 1366, height: 768 },
        locale: "pt-BR",
        timezone: "America/Sao_Paulo",
        geolocation: { latitude: -23.55, longitude: -46.63 },
      },
      env,
    );
    const cfg = buildCamoufoxConfigFromIdentity(id);
    expect(cfg).toMatchObject({
      "screen.width": 1366,
      "screen.height": 768,
      "screen.availWidth": 1366,
      "screen.availHeight": 736,
      "window.outerWidth": 1366,
      "window.outerHeight": 736,
      timezone: "America/Sao_Paulo",
      "locale:language": "pt",
      "locale:region": "BR",
      "navigator.platform": "Linux x86_64",
      "geolocation:latitude": -23.55,
      "geolocation:longitude": -46.63,
    });
    expect([4, 8, 12]).toContain(cfg["navigator.hardwareConcurrency"]);
    expect([4, 8]).toContain(cfg["navigator.deviceMemory"]);
    expect(buildCamoufoxConfigFromIdentity(id)).toEqual(cfg);
  });
});
