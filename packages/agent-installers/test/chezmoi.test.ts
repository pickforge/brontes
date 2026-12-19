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
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-chezmoi-test-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("chezmoi drift guard (#661)", () => {
  it("detects chezmoi-managed config files and returns a non-mutating snippet", async () => {
    const binDir = path.join(tmpRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const managedTarget = path.join(tmpRoot, "codex-config.toml");
    const unmanagedTarget = path.join(tmpRoot, "cursor-mcp.json");
    fs.writeFileSync(managedTarget, "# original managed\n", "utf8");

    fs.writeFileSync(
      path.join(binDir, "chezmoi"),
      [
        "#!/bin/sh",
        `if [ "$3" = ${JSON.stringify(managedTarget)} ]; then`,
        '  echo "/home/dev/.local/share/chezmoi/dot_codex/config.toml"',
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    const env = { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const managed = await checkChezmoiManaged(managedTarget, env);
    expect(managed).toEqual({
      managed: true,
      sourcePath: "/home/dev/.local/share/chezmoi/dot_codex/config.toml",
    });

    const codexRes = await linkCodex(managedTarget, env);
    expect(codexRes.changed).toBe(false);
    expect(codexRes.instructions).toContain("managed by chezmoi");
    expect(codexRes.instructions).toContain("pickforge-lab");
    expect(fs.readFileSync(managedTarget, "utf8")).toBe("# original managed\n");

    const claudeManaged = await linkClaudeCode(managedTarget, env, { browser: true });
    expect(claudeManaged.changed).toBe(false);
    expect(claudeManaged.instructions).toContain("pickforge-lab-browser");

    const piManaged = await linkPi(managedTarget, env);
    expect(piManaged.changed).toBe(false);
    expect(piManaged.instructions).toContain("managed by chezmoi");

    const cursorRes = await linkCursor(unmanagedTarget, env);
    expect(cursorRes.changed).toBe(true);
    expect(fs.existsSync(unmanagedTarget)).toBe(true);
  });
});
