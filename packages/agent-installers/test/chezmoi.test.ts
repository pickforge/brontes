import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkChezmoiManaged,
  linkClaudeCode,
  linkCodex,
  linkCursor,
  linkPi,
  unlinkCodex,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-chezmoi-test-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("chezmoi drift guard (#661)", () => {
  it("guards managed link/unlink targets, fails safe on probe errors, and allows confirmed unmanaged files", async () => {
    const binDir = path.join(tmpRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const managedTarget = path.join(tmpRoot, "codex-config.toml");
    const unmanagedTarget = path.join(tmpRoot, "cursor-mcp.json");
    const outsideHomeTarget = path.join(tmpRoot, "outside-home.toml");
    const errorTarget = path.join(tmpRoot, "broken-probe.toml");
    fs.writeFileSync(managedTarget, "# original managed\n", "utf8");
    fs.writeFileSync(errorTarget, "# original error\n", "utf8");

    fs.writeFileSync(
      path.join(binDir, "chezmoi"),
      [
        "#!/bin/sh",
        `if [ "$3" = ${JSON.stringify(managedTarget)} ]; then`,
        '  echo "/home/dev/.local/share/chezmoi/dot_codex/config.toml"',
        "  exit 0",
        "fi",
        `if [ "$3" = ${JSON.stringify(unmanagedTarget)} ]; then`,
        '  echo "chezmoi: not in source state" >&2',
        "  exit 1",
        "fi",
        `if [ "$3" = ${JSON.stringify(outsideHomeTarget)} ]; then`,
        `  echo "chezmoi: ${outsideHomeTarget}: not in destination directory (/home/dev)" >&2`,
        "  exit 1",
        "fi",
        'echo "chezmoi: config broken" >&2',
        "exit 2",
      ].join("\n"),
      { mode: 0o755 },
    );

    const env = { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const managed = await checkChezmoiManaged(managedTarget, env);
    expect(managed).toEqual({
      managed: true,
      status: "managed",
      sourcePath: "/home/dev/.local/share/chezmoi/dot_codex/config.toml",
    });

    const codexRes = await linkCodex(managedTarget, env);
    expect(codexRes.changed).toBe(false);
    expect(codexRes.instructions).toContain("managed by chezmoi");
    expect(codexRes.instructions).toContain("pickforge-lab");
    expect(fs.readFileSync(managedTarget, "utf8")).toBe("# original managed\n");

    const codexUnlink = await unlinkCodex(managedTarget, env);
    expect(codexUnlink.changed).toBe(false);
    expect(codexUnlink.instructions).toContain("chezmoi apply");
    expect(fs.readFileSync(managedTarget, "utf8")).toBe("# original managed\n");

    const claudeManaged = await linkClaudeCode(managedTarget, env, { browser: true });
    expect(claudeManaged.changed).toBe(false);
    expect(claudeManaged.instructions).toContain("pickforge-lab-browser");

    const piManaged = await linkPi(managedTarget, env);
    expect(piManaged.changed).toBe(false);
    expect(piManaged.instructions).toContain("managed by chezmoi");

    // Indeterminate probe failure must fail safe and refuse to mutate the target file.
    const probeErr = await checkChezmoiManaged(errorTarget, env);
    expect(probeErr.managed).toBe(true);
    expect(probeErr.status).toBe("indeterminate");
    const errRes = await linkCodex(errorTarget, env);
    expect(errRes.changed).toBe(false);
    expect(errRes.instructions).toContain("refusing to overwrite");
    expect(fs.readFileSync(errorTarget, "utf8")).toBe("# original error\n");

    // Confirmed unmanaged target and outside-destination-directory target proceed normally.
    const cursorRes = await linkCursor(unmanagedTarget, env);
    expect(cursorRes.changed).toBe(true);
    expect(fs.existsSync(unmanagedTarget)).toBe(true);
    expect((await checkChezmoiManaged(outsideHomeTarget, env)).status).toBe("unmanaged");
    const outsideRes = await linkCodex(outsideHomeTarget, env);
    expect(outsideRes.changed).toBe(true);
  });
});
