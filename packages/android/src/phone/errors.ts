import { HIDDEN_CHARACTERS, redactSecrets } from "@pickforge/lab-core";

/** One sentence for each code, saying what the agent should do. The codes are listed in docs/phone-control.md. */
const MESSAGES: Record<string, string> = {
  phone_unreachable: "The phone does not answer: no network, turned off, or not unlocked since it restarted. Tell the person and offer another place.",
  phone_not_allowed: "The person turned control off on the phone. Ask them before trying again.",
  phone_locked: "The phone is locked. Ask the person to unlock it.",
  phone_busy: "Another session is using the phone. Wait or ask the person.",
  phone_not_ready: "Android did not start the phone app's accessibility service. The phone must be paired again by cable.",
  not_taken: "This session no longer has the phone. Do not take it again unless the person asks.",
  human_control_active: "The person is using the phone. Wait with takeover_wait (brontes-lab takeover wait) until they give it back.",
  capsule_moved: "The person was moving the Brontes capsule. Read the screen and go on.",
  blocked_app: "Banks, wallets, passwords and authenticators are off limits, and the session has ended. Stop here.",
  protected_window: "This app hides its screen. Stop and let the person do this part.",
  no_text_field: "No text field has the focus. Tap the field first.",
  app_not_found: "The phone has no such app, or it has no screen to open. Check the package name.",
  app_not_open: "The app did not come to the front. Read the screen to see what is there.",
  app_not_responding: "The app on the phone does not answer. Wait a moment and read the screen again.",
  sensitive_field: "This is a password, code or card field. Stop and let the person fill it in.",
  payment_refused: "Brontes never pays, buys or subscribes on the phone, even with a yes. Stop here.",
  unsupported_on_phone: "This tool does not work on a phone session. Use the UI tree, screenshot and input tools instead.",
  pairing_refused: "The person did not allow this PC on the phone.",
  no_private_network: "The phone has no private network address. Turn Tailscale on in the phone and pair it again.",
  bad_request: "The phone could not do this. Read the screen before trying another way.",
  not_paired: "No phone is paired with this PC. Pair one by cable with: brontes-lab phone pair --serial <serial>",
  certificate_changed: "The phone's certificate is not the one that was paired, so nothing was sent. Pair the phone again by cable if it was reset.",
  outcome_unknown: "The connection was lost before the phone answered, so the result is unknown. Read the screen before repeating it.",
  bad_answer: "The phone app sent an answer this version does not understand. Update Brontes and the phone app.",
};

export interface PhoneErrorDetails {
  label?: string;
  app?: string;
  confirmId?: string;
}

/** A refusal or failure with a code the agent can act on. */
export class PhoneError extends Error {
  override readonly name = "PhoneError";

  constructor(
    readonly code: string,
    message: string = MESSAGES[code] ?? `The phone refused: ${code}.`,
    readonly details: PhoneErrorDetails = {},
  ) {
    super(message);
  }

  /** What a tool or command reports beside the message. */
  get data(): Record<string, unknown> {
    return { code: this.code, ...this.details };
  }
}

/** Text that comes from the phone, safe for a report: no secrets or hidden characters, and bounded. */
export function phoneText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return [...redactSecrets(value.replace(HIDDEN_CHARACTERS, " ")).trim()].slice(0, maxLength).join("");
}

/** The error object of an `ok: false` answer. */
export function phoneRefusal(raw: unknown): PhoneError {
  const error = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const { code } = error;
  if (typeof code !== "string" || !/^[a-z_]{1,40}$/.test(code)) return new PhoneError("bad_answer");
  if (code === "needs_confirmation") return confirmationNeeded(error);
  if (code in MESSAGES) return new PhoneError(code);
  const detail = phoneText(error.message, 200);
  return new PhoneError(code, detail === "" ? undefined : `The phone refused: ${detail}`);
}

function confirmationNeeded(error: Record<string, unknown>): PhoneError {
  const { confirmId } = error;
  if (typeof confirmId !== "string" || !/^[\w-]{1,128}$/.test(confirmId)) return new PhoneError("bad_answer");
  const label = phoneText(error.label, 80);
  const app = phoneText(error.app, 80);
  const control = label === "" ? "a control without a readable name" : `"${label}"`;
  return new PhoneError(
    "needs_confirmation",
    `Ask the person before using ${control} in ${app || "this app"}. After a yes to exactly that, repeat with confirmed "${confirmId}".` +
      (label === "" ? "" : " For a tap only: if their own request already named exactly this and you did not pass asked, repeat it with asked set to this label instead."),
    { label, app, confirmId },
  );
}
