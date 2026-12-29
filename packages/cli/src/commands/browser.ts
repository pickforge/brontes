import { redactSecrets } from "@pickforge/lab-core";
import { SECRET_KINDS, fillSecret, lookAtForms, parseFormValues, runProjectDevtoolsMcp, sendForm } from "@pickforge/lab-browser";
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

/** From another program. A terminal would show what is typed, so it is refused. */
async function readStdin(most: number, tooLong: string): Promise<string> {
  if (process.stdin.isTTY) throw new Error("Pass the value on stdin from another program. It is never an argument");
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const part of process.stdin) {
    text += part;
    if (text.length > most) throw new Error(tooLong);
  }
  return text;
}
const readSecret = async () => (await readStdin(4_096, "Expected one short line on stdin")).replace(/\r?\n$/, "");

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

export interface BrowserFormOptions {
  session: string;
  origin: string;
  json?: boolean;
}

/** Exits with 0 when it saw the page, 3 when it did not look, and 1 when the call failed. */
export async function runBrowserFormLook(opts: BrowserFormOptions): Promise<number> {
  let refused = false;
  const code = await runReported(opts, async () => {
    const seen = await lookAtForms({ sessionId: opts.session, origin: opts.origin });
    refused = seen.answer !== "seen";
    return { data: { ...seen }, lines: seen.answer === "seen" ? [JSON.stringify(seen, null, 2)] : [seen.answer] };
  });
  return refused ? 3 : code;
}

/** Exits with 0 when it was sent, 3 when nothing left, and 1 when that is not known or the call is wrong. */
export async function runBrowserFormSend(opts: BrowserFormOptions & { form: string }): Promise<number> {
  let refused = false;
  const code = await runReported(opts, async () => {
    const given = parseFormValues(await readStdin(400_000, "Expected less text on stdin"));
    const went = await sendForm({ sessionId: opts.session, origin: opts.origin, form: opts.form, given });
    refused = !["sent", "unknown"].includes(went.answer);
    return {
      data: { ...went }, lines: [Object.values(went).join(" ")],
      errors: went.answer !== "unknown" ? [] : [went.why
        ? "The form left, and the site asked for it once more. Look at the page, and never send it again by yourself."
        : "The form may have left. Look at the page, and never send it again by yourself."],
    };
  });
  return refused ? 3 : code;
}
