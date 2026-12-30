import { setTimeout as delay } from "node:timers/promises";
import { HumanControlActiveError, getSession, withSecretFill, type EnvLike } from "@pickforge/lab-core";
import { extensionRequest } from "./extension-client.js";

export const SECRET_KINDS = ["user", "password", "code"] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];
/**
 * `sent`: filled, and its form was sent. `filled`: only filled. The others wrote nothing.
 * An error is none of these: the value may have been written, or not.
 */
const ANSWERS = ["filled", "sent", "wrong_site", "no_field", "busy"] as const;
export type SecretAnswer = (typeof ANSWERS)[number];
const LONGEST = 1_024;

export interface FillSecretOptions {
  sessionId: string;
  /** Exactly as a browser writes it: `https://` with the host, and the port when it is not 443. */
  origin: string;
  kind: SecretKind;
  value: string;
  submit?: boolean;
  env?: EnvLike;
}

export function assertSecretOrigin(origin: string): void {
  let url: URL | undefined;
  try { url = new URL(origin); } catch { /* refused below */ }
  // A name with other letters, such as a Cyrillic "a", has another form in a browser and is refused here.
  if (url?.protocol !== "https:" || url.origin !== origin) {
    throw new Error("Expected the exact https origin, such as https://conta.example.com, with no path and with the host in its ASCII form");
  }
}

function assertSecretValue(value: string): void {
  if (value === "" || value.length > LONGEST || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Expected one line of 1 to ${LONGEST} characters on stdin`);
  }
}

const isHuman = (error: unknown) => error instanceof HumanControlActiveError || (error instanceof Error && error.message === "Human control is active");

/**
 * Many pages wake or draw their button only after they heard the field, so it is asked for a second.
 * The page itself never waits: when this process ends, or a person takes the control, nothing is sent any more.
 */
async function sendFilled(ask: (last: boolean) => Promise<any>): Promise<unknown> {
  try {
    for (let left = 10; ; left--) {
      const reply = await ask(left === 0);
      if (reply?.answer !== "later") return reply;
      await delay(100);
    }
  } catch (error) {
    if (isHuman(error)) return { answer: "filled" };
    throw error;
  }
}

/** Writes one secret in the one field that fits, in the document of that very origin. The value is in no message, log or record. */
export async function fillSecret({ sessionId, origin, kind, value, submit = false, env = process.env }: FillSecretOptions): Promise<SecretAnswer> {
  assertSecretOrigin(origin);
  assertSecretValue(value);
  const record = await getSession(sessionId, env);
  if (record?.status !== "running" || record.browser?.transport !== "extension") {
    throw new Error("Expected a running Chromium session with the Brontes extension");
  }
  try {
    const reply = await withSecretFill(sessionId, env, kind !== "user", async () => {
      const filled = await extensionRequest(sessionId, env, "secret.fill", { origin, kind, value });
      if (!submit || filled?.answer !== "filled") return filled;
      return sendFilled((last) => extensionRequest(sessionId, env, "secret.send", { origin, at: filled.at, last }));
    });
    if (reply === undefined) return "busy";
    const answer = ANSWERS.find((one) => one === reply?.answer);
    if (!answer) throw new Error("no answer");
    return answer;
  } catch (error) {
    if (isHuman(error)) return "busy";
    throw new Error("Brontes lost the answer of the page. The value may have been written. Look at the page before you try again.");
  }
}
