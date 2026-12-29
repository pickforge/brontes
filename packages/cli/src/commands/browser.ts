import { redactSecrets } from "@pickforge/lab-core";
import { SECRET_KINDS, fillSecret, runProjectDevtoolsMcp } from "@pickforge/lab-browser";
import { resolveProjectDir, runReported } from "./shared.js";

export interface BrowserDevtoolsMcpOptions {
  projectDir?: string;
}

export interface BrowserDevtoolsMcpDependencies {
  runRelay?: typeof runProjectDevtoolsMcp;
  signalCurrentProcess?: (signal: NodeJS.Signals) => void;
  exitProcess?: (code: number) => void;
}

export async function runBrowserDevtoolsMcp(
  opts: BrowserDevtoolsMcpOptions,
  dependencies: BrowserDevtoolsMcpDependencies = {},
): Promise<number> {
  try {
    const exit = await (dependencies.runRelay ?? runProjectDevtoolsMcp)({
      projectDir: resolveProjectDir(opts),
    });
    if (exit.signal === "SIGKILL") {
      (dependencies.exitProcess ??
        ((code) => {
          process.exit(code);
        }))(137);
      return 137;
    }
    if (exit.signal !== null) {
      (dependencies.signalCurrentProcess ??
        ((signal) => {
          process.kill(process.pid, signal);
        }))(exit.signal);
      return 128;
    }
    return exit.code ?? 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${redactSecrets(message)}\n`);
    return 1;
  }
}

export interface BrowserSecretFillOptions {
  session: string;
  origin: string;
  kind: string;
  submit?: boolean;
  json?: boolean;
}

/** One line from another program. A terminal would show what is typed, so it is refused. */
async function readSecret(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("Pass the value on stdin from another program. It is never an argument");
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const part of process.stdin) {
    text += part;
    if (text.length > 4_096) throw new Error("Expected one short line on stdin");
  }
  return text.replace(/\r?\n$/, "");
}

/** Exits with 0 when the value was written, 3 when nothing was, and 1 when that is not known or the call is wrong. */
export async function runBrowserSecretFill(opts: BrowserSecretFillOptions): Promise<number> {
  let refused = false;
  const code = await runReported(opts, async () => {
    const kind = SECRET_KINDS.find((one) => one === opts.kind);
    if (kind === undefined) throw new Error(`Invalid --kind: expected ${SECRET_KINDS.join(", ")}`);
    const answer = await fillSecret({ sessionId: opts.session, origin: opts.origin, kind, submit: opts.submit === true, value: await readSecret() });
    refused = answer !== "filled" && answer !== "sent";
    return { data: { answer }, lines: [answer] };
  });
  return refused ? 3 : code;
}
