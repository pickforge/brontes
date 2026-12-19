import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/program.js";

describe("pickforge", () => {
  it("exposes --browser on agents install and its link alias", () => {
    const program = buildProgram();
    const agents = program.commands.find((command) => command.name() === "agents");
    for (const name of ["install", "link"]) {
      const command = agents?.commands.find((candidate) => candidate.name() === name);
      expect(command?.options.map((option) => option.long)).toContain("--browser");
    }
    const unlink = agents?.commands.find((command) => command.name() === "unlink");
    expect(unlink?.options.map((option) => option.long)).not.toContain("--browser");
  });

  it("exposes only project scope on the static browser relay command", () => {
    const program = buildProgram();
    const browser = program.commands.find((command) => command.name() === "browser");
    const relay = browser?.commands.find(
      (command) => command.name() === "devtools-mcp",
    );
    expect(relay).toBeDefined();
    expect(relay?.options.map((option) => option.long)).toEqual([
      "--project-dir",
    ]);
  });

  it("exposes android pool up, ls, and down subcommands", () => {
    const program = buildProgram();
    const android = program.commands.find((command) => command.name() === "android");
    const pool = android?.commands.find((command) => command.name() === "pool");
    expect(pool?.commands.map((command) => command.name())).toEqual(["up", "ls", "down"]);
  });
});
