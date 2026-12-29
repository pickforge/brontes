import { HumanControlActiveError, SecretShownError, getSession, withCapturePermit, withSecretFill, type EnvLike } from "@pickforge/lab-core";
import { setTimeout as delay } from "node:timers/promises";
import { extensionRequest } from "./extension-client.js";
import { assertSecretOrigin } from "./secret-fill.js";

/** One field of a form. `type` is the word of HTML, or `hidden` for one that the page keeps out of sight. */
export interface FormField {
  id: string; name: string; label: string; type: string; autocomplete: string; value: string;
  choices?: { value: string; label: string }[]; must: boolean; fixed: boolean; most?: number;
}
export interface FormButton { id: string; name: string; value: string; label: string; to?: string; method?: string; encoding?: string }
/** `id` is a seal of all of it, of the document and of who the page says is signed in. With `refused` it is never sent. */
export interface PageForm {
  id: string; to?: string; method: string; encoding: string; fields: FormField[]; buttons: FormButton[]; refused?: string;
}
export type FormLook = { answer: "seen"; account?: string; forms: PageForm[] } | { answer: "wrong_site" | "busy" };

/** With the ids of the look. A field that is not here is not sent, also a hidden one. */
export interface FormValues { button?: string; values: { field: string; value: string }[] }
/**
 * `sent`: the site answered with this status. With `stopped`, it wanted to go on to another site, and the browser did not.
 * `unknown`: it may have left. With `why`, it left, and the site asked for the same post again (307 or 308). That is stopped,
 * but one more may leave when the site asks at once for the very same address.
 * The others sent nothing.
 */
export type FormSend =
  | { answer: "sent"; status: number; stopped?: "other_site" }
  | { answer: "unknown"; why?: "asked_again" }
  | { answer: "changed" | "wrong_site" | "busy" }
  | { answer: "refused"; why: string };

export interface LookAtFormsOptions {
  sessionId: string;
  /** Exactly as a browser writes it: `https://` with the host, and the port when it is not 443. */
  origin: string;
  env?: EnvLike;
}
export interface SendFormOptions extends LookAtFormsOptions {
  /** The seal, from a look. */
  form: string;
  given: FormValues;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** These keys, and only text in them. */
const isText = (one: unknown, keys: string[]) => isObject(one)
  && Object.entries(one).every(([key, value]) => keys.includes(key) && typeof value === "string");
const isValue = (one: unknown) => isText(one, ["field", "value"]) && Object.keys(one as object).length === 2;

/** Says nothing of what was in it, because an error is shown and written down. */
export function parseFormValues(text: string): FormValues {
  let given: unknown;
  try { given = JSON.parse(text); } catch { /* refused below */ }
  const { values, ...more } = isObject(given) ? given : {};
  if (!Array.isArray(values) || !values.every(isValue) || !isText(more, ["button"])) {
    throw new Error('Expected {"button": id, "values": [{"field": id, "value": text}]} as JSON on stdin');
  }
  return given as unknown as FormValues;
}

async function assertPage(sessionId: string, origin: string, env: EnvLike): Promise<void> {
  assertSecretOrigin(origin);
  const record = await getSession(sessionId, env);
  if (record?.status !== "running" || record.browser?.transport !== "extension") {
    throw new Error("Expected a running Chromium session with the Brontes extension");
  }
}

/** How long a page may take to be read. A dialog of its own holds it until somebody closes it. */
const LONGEST_READ = 5_000;
/** A little more than the browser takes to give up. */
const LONGEST_SEND = 21_000;
/** The broker says these before the browser hears anything. */
const NOTHING_ASKED = ["Human control is active", "Extension unavailable", "Extension busy"];
const nothingAsked = (error: unknown) => error instanceof HumanControlActiveError || error instanceof SecretShownError
  || (error instanceof Error && NOTHING_ASKED.includes(error.message));

type Ask = (method: string, params?: Record<string, unknown>) => Promise<any>;
/**
 * Comes back for the result of something that began in the browser, or for nothing when it takes too long.
 * Each question is short, so a person who wants control gets it between two of them, whatever the page does.
 */
async function follow(ask: Ask, longest: number, { job }: { job: string }): Promise<any> {
  for (const deadline = Date.now() + longest; Date.now() < deadline; await delay(50)) {
    const said = await ask("form.result", { job });
    if (said?.waiting !== true) return said;
  }
  return undefined;
}

/** The forms of the page that is there. It changes nothing, and the page does not hear of it. */
export async function lookAtForms({ sessionId, origin, env = process.env }: LookAtFormsOptions): Promise<FormLook> {
  await assertPage(sessionId, origin, env);
  // What is in a field may be a secret that was filled in, also while the page was held.
  const ask: Ask = (method, params) => withCapturePermit(sessionId, env, () => extensionRequest(sessionId, env, method, params));
  let seen;
  try {
    seen = await follow(ask, LONGEST_READ, await ask("form.look", { origin })) ?? { answer: "busy" };
  } catch (error) {
    if (nothingAsked(error)) return { answer: "busy" };
    throw error;
  }
  if (seen.answer === "failed") throw new Error("Brontes could not read the page");
  return seen;
}

/** Sends the very form of that seal once, or does nothing. Never call it again after `unknown`. */
export async function sendForm({ sessionId, origin, form, given, env = process.env }: SendFormOptions): Promise<FormSend> {
  await assertPage(sessionId, origin, env);
  const ask: Ask = (method, params) => extensionRequest(sessionId, env, method, params);
  let going = false;
  async function planAndGo(): Promise<FormSend> {
    const plan = await follow(ask, LONGEST_READ, await ask("form.plan", { origin, form, given })) ?? { answer: "busy" };
    if (plan.answer === "failed") return { answer: "changed" };
    if (plan.answer !== "ready") return plan;
    const job = await ask("form.go", { ticket: plan.ticket });
    going = true;
    const said = await follow(ask, LONGEST_SEND, job);
    return said && said.answer !== "failed" ? said : { answer: "unknown" };
  }
  try {
    // No capture and no other sending at the same time.
    return await withSecretFill(sessionId, env, false, planAndGo) ?? { answer: "busy" };
  } catch (error) {
    return { answer: !going && nothingAsked(error) ? "busy" : "unknown" };
  }
}
