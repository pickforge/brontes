import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { BOAT, PC, writeFakeTailscale } from "../../core/test/fake-tailnet.js";
import { makeEnv, makeProjectDir, parseJson, runCli } from "./commands-harness.js";

it("sets a machine up, uses it and removes the service", async () => {
  const env = makeEnv({ realPath: true, bins: { systemctl: 'echo "$*" >> "$HOME/systemctl.log"' } });
  env.XDG_CONFIG_HOME = path.join(env.HOME!, ".config");
  const bin = env.PATH!.split(":")[0]!;
  writeFakeTailscale(bin, PC, BOAT);
  const project = makeProjectDir();
  const cli = async (...args: string[]) => parseJson(await runCli(["peer", ...args, "--json"], env, project));

  expect(await cli("send", "boat", "--text", "hi")).toMatchObject({ ok: false, errors: [expect.stringContaining("peer allow boat")] });
  expect(await cli("allow", "boat")).toMatchObject({ ok: true, allowed: "boat" });
  fs.mkdirSync(path.join(env.HOME!, "Projects"));
  expect(await cli("open", path.join(env.HOME!, "Projects"))).toMatchObject({ ok: true });
  expect(await cli("send", "boat", "--text", "hi")).toMatchObject({ ok: true, delivery: "queued" });
  expect(await cli("list")).toMatchObject({ peers: [{ name: "boat", answers: false, waiting: 1 }], notAllowed: ["phone"] });
  expect(await cli("inbox")).toMatchObject({ ok: true, messages: [] });
  expect((await cli("files", "boat")).ok).toBe(false);
  expect((await cli("get", "boat", "Projects/a")).ok).toBe(false);

  const unit = path.join(env.HOME!, ".config/systemd/user/brontes-peer.service");
  expect(await cli("start")).toMatchObject({ ok: true, name: "pc" });
  expect(fs.readFileSync(unit, "utf8")).toMatch(/^ExecStart=".+" ".+pickforge-lab\.js" peer serve$/m);
  expect(await cli("stop")).toMatchObject({ ok: true });
  expect(fs.existsSync(unit)).toBe(false);
  expect(fs.readFileSync(path.join(env.HOME!, "systemctl.log"), "utf8")).toContain("--user disable --now brontes-peer.service");
  expect(await cli("close", "Projects")).toMatchObject({ ok: true });
  expect(await cli("deny", "boat")).toMatchObject({ ok: true, denied: "boat" });
}, 60_000);
