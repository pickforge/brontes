const REPLACEMENT = "[REDACTED]";

// `otp` (plus totp/hotp) must stand alone between non-letters so ordinary
// words like "screenshotPath" (…hotP…) never trip the secret-key patterns.
const OTP_KEYWORD = "(?<![a-z])[th]?otp(?![a-z])";

const KEY_PATTERN = new RegExp(
  `(secret|password|passwd|api[_-]?key|authorization|bearer|credential|cookie|csrf|xsrf|${OTP_KEYWORD})`,
  "i",
);

// After `token`, only a separator, a capital, a digit or the end may follow,
// so `tokenizer`, `max_tokens` and "Token count" stay readable. The Rust
// `secret_key` uses the same rule (#389). No `i` flag: `[A-Z]` must stay
// case-sensitive.
const TOKEN_KEY_RE = /[Tt][Oo][Kk][Ee][Nn](?:[-_.0-9A-Z]|$)/;
// Qualified plurals such as `api_tokens` are secret, unlike `prompt_tokens`.
const PLURAL_TOKEN_KEY_RE = /(?:api|access|auth|refresh|bearer|session)[-_.]?tokens/i;

// Bare `session`/`sessionId`-style keys are credentials, but session-adjacent
// metadata (`sessionCount`, `sessionStatus`, `SESSION_MANAGER`) is not: the
// key must end right after `session`, or continue only into an `id` suffix
// (`sessionId`, `session_id`, `jsessionid`, `PHPSESSID`).
const SESSION_KEYWORD = "sess(?:ion)?[-_]?id(?![a-z0-9])|session(?![a-z0-9_-])";
const SESSION_KEY_RE = new RegExp(SESSION_KEYWORD, "i");

// JSON_FIELD_RE and ASSIGNMENT_RE match any key that contains `token`; this
// check drops the ones that only contain it as part of a longer word.
function isSecretName(name: string): boolean {
  return isSecretKey(name) || SESSION_KEY_RE.test(name);
}

const JSON_FIELD_RE = new RegExp(
  `("[^"\\r\\n]*(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential|cookie|csrf|xsrf|${OTP_KEYWORD}|${SESSION_KEYWORD})[^"\\r\\n]*"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);

// `(?<![?&\w.-])` keeps this rule off URL query parameters (QUERY_VALUE_RE
// owns those and preserves the following `&param=` pairs) while still
// anchoring key starts like the old `\b` did. Semicolon path parameters
// (`;jsessionid=...`) start after `;`, which the lookbehind permits, so
// session/token matrix params in free text are redacted here. Unquoted
// values stop at `;` so subsequent cookie pairs / matrix params survive.
const ASSIGNMENT_RE = new RegExp(
  `(?<![?&\\w.-])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential|csrf|xsrf|${OTP_KEYWORD}|${SESSION_KEYWORD})[A-Za-z0-9_.-]*\\s*[=:]\\s*)("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|(?:Bearer\\s+)?(?:<[^<>\\r\\n]*>|[^\\s\\r\\n"'<>;]+(?:<[^<>\\r\\n]*>[^\\s\\r\\n"'<>;]*)*))`,
  "gi",
);

// Only an all-lowercase `bearer` may be prose; any other casing is always
// followed by a credential. After a lowercase `bearer`, the value must have a digit, a `=`, or a symbol before
// a word character, or be 20 characters or longer, so "the bearer of this
// card" keeps its words. The Rust redactor uses the same rule (#389).
const BEARER_VALUE_RE = /(\bBearer\s+)(<[^<>\r\n]*>|[A-Za-z0-9._~+/-]+=*)/gi;

function isBearerCredential(prefix: string, value: string): boolean {
  return (
    !prefix.startsWith("bearer") ||
    value.startsWith("<") ||
    value.length >= 20 ||
    /[0-9=]|[-._~+/][A-Za-z0-9]/.test(value)
  );
}

// `Cookie:` lines lose their whole value, up to a quote or angle bracket that
// ends an embedding JSON string or XML attribute. A quote right after `=`
// opens a quoted pair value, also JSON-escaped, but not after base64 `==`
// padding, and an unterminated one runs
// to the end of the line. An apostrophe before a letter or digit (o'brien) is
// part of the value. Same rule as Rust (#389).
const COOKIE_RE =
  /(\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)(\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:(?<!=)="[^"\r\n]*"?|(?<!=)='[^'\r\n]*'?|(?<!=)=\\"(?:[^"\\\r\n]|\\[^"])*(?:\\")?|'[A-Za-z0-9]|[^\r\n"'<>\\])+)/gi;

// A Set-Cookie value keeps its cookie name and known attributes. Any other
// shape, or a folded value with `, name=` after the first pair, loses the
// whole value.
const SET_COOKIE_RE =
  /^([^=;\s]+=)[^;]*((?:;[ \t]*(?:path|domain|expires|max-age|samesite|httponly|secure|partitioned|priority)(?:=[^;]*)?)*)[ \t]*$/i;

// A flat object or array under a secret JSON key loses every string value.
// A key there that looks like a credential (16 or more token characters with
// a digit) is redacted too: it can be the credential itself. Same as Rust.
const OPAQUE_KEY_RE = /^(?=[^"]*[0-9])[A-Za-z0-9._~+/=-]{16,}$/;
const JSON_CONTAINER_FIELD_RE = new RegExp(
  `("[^"\\r\\n]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)[^"\\r\\n]*"\\s*:\\s*)([{\\[][^{}\\[\\]"]*(?:"(?:[^"\\\\]|\\\\.)*"[^{}\\[\\]"]*)*[}\\]])`,
  "gi",
);

// `Authorization:` header lines redact the full remainder so every scheme
// (Bearer, Basic, Digest, ...) fails closed. Balanced quoted parameters
// (Digest `username="alice", ...`) are part of the credential and are
// consumed, but only when the closing quote sits at a plausible parameter
// boundary — so a surrounding XML/JSON closing quote stays intact.
const AUTH_QUOTED = `"[^"\\r\\n]*"(?=[ \\t,;"'\\r\\n]|$)|'[^'\\r\\n]*'(?=[ \\t,;"'\\r\\n]|$)`;
const AUTH_UNIT = `(?:${AUTH_QUOTED}|[^\\s"',;])+`;
const AUTHORIZATION_HEADER_RE = new RegExp(
  `(\\bauthorization[ \\t]*:[ \\t]*)(${AUTH_UNIT}(?:[ \\t,;]+${AUTH_UNIT})*)`,
  "gi",
);

// Bare JWTs: header and payload are base64url-encoded JSON, so both segments
// start with `eyJ`; the signature may be empty for unsigned tokens.
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

// Credential-bearing URL query values: parameter names that contain an
// auth-like word, or exactly match short credential names (auth, code, sid,
// key). Substring matching stays narrow ("sess", not "auth") so names like
// "author" survive.
const QUERY_VALUE_RE = new RegExp(
  `([?&](?:[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|bearer|credential|sess|csrf|xsrf|${OTP_KEYWORD}|jwt)[A-Za-z0-9_.-]*|auth|oauth|authorization|code|sid|key)=)[^&#\\s"'\\r\\n]*`,
  "gi",
);

// Chrome DevTools websocket capability URLs and GUID paths. Keeping the
// origin/path prefix preserves diagnostics; the GUID is the capability.
const CDP_WEBSOCKET_RE =
  /((?:\bwss?:\/\/[^\s"'<>]*)?\/devtools\/(?:browser|page)\/)[A-Za-z0-9-]+/gi;

// Same list as the Rust redactor (#389). GitHub tokens match even when glued
// to earlier text, as a cut UI label can be.
const LITERAL_RE =
  /gh[pousr]_[A-Za-z0-9]{8,}|\b(?:sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,})\b/g;

function redactCookieHeaders(text: string): string {
  // A value that starts with a quote is a whole quoted value: keep its quotes.
  return text.replace(COOKIE_RE, (_match, prefix: string, value: string) => {
    const pair = /^set-cookie/i.test(prefix) ? SET_COOKIE_RE.exec(value) : null;
    if (pair !== null && !/,[ \t]*[^\s=;,]+=/.test(pair[2]!)) return `${prefix}${pair[1]}${REPLACEMENT}${pair[2]}`;
    const quote = value.startsWith('\\"') ? '\\"' : /^["']/.test(value) ? value[0]! : "";
    return `${prefix}${quote}${REPLACEMENT}${quote}`;
  });
}

export interface RedactSecretsOptions {
  /**
   * Preserve top-level Android uiautomator `<node ... password="true"|"false">`
   * flags while still redacting non-boolean values and embedded credentials (#385).
   * Off by default so generic XML, comments, and CDATA keep redacting `password="false"`.
   */
  preserveXmlPasswordFlags?: boolean;
}

function isBooleanFlag(value: string): boolean {
  const lower = value.toLowerCase();
  return lower === "true" || lower === "false";
}

function skipSpaces(source: string, from: number): number {
  let i = from;
  while (i < source.length && /\s/.test(source[i]!)) i++;
  return i;
}

function readAttrNameEnd(source: string, from: number): number {
  let i = from;
  while (i < source.length && /[A-Za-z0-9_.:-]/.test(source[i]!)) i++;
  return i;
}

function scanOneNodeAttr(
  source: string,
  nameStart: number,
  offsets: Set<number>,
): number {
  const nameEnd = readAttrNameEnd(source, nameStart);
  if (nameEnd === nameStart || source[nameEnd] !== "=") {
    return Math.max(nameEnd, nameStart + 1);
  }
  const quote = source[nameEnd + 1];
  if (quote !== '"' && quote !== "'") return nameEnd + 1;
  const valEnd = source.indexOf(quote, nameEnd + 2);
  if (valEnd < 0) return source.length;
  if (
    source.slice(nameStart, nameEnd).toLowerCase() === "password" &&
    isBooleanFlag(source.slice(nameEnd + 2, valEnd))
  ) {
    offsets.add(nameStart);
  }
  return valEnd + 1;
}

function scanNodeAttributes(
  source: string,
  from: number,
  offsets: Set<number>,
): number {
  let i = from;
  while (i < source.length) {
    i = skipSpaces(source, i);
    if (i >= source.length) return i;
    if (source[i] === ">") return i + 1;
    if (source[i] === "/" && source[i + 1] === ">") return i + 2;
    i = scanOneNodeAttr(source, i, offsets);
  }
  return i;
}

/**
 * Single O(N) forward pass that collects the start offsets of top-level
 * `password="true"|"false"` attributes inside `<node ...>` elements while
 * skipping XML comments and CDATA sections.
 */
function collectXmlNodePasswordFlagOffsets(source: string): Set<number> {
  const offsets = new Set<number>();
  let i = 0;
  while (i < source.length) {
    const next = source.indexOf("<", i);
    if (next < 0) break;
    if (source.startsWith("<!--", next)) {
      const end = source.indexOf("-->", next + 4);
      i = end < 0 ? source.length : end + 3;
    } else if (source.startsWith("<![CDATA[", next)) {
      const end = source.indexOf("]]>", next + 9);
      i = end < 0 ? source.length : end + 3;
    } else if (
      source.slice(next, next + 5).toLowerCase() === "<node" &&
      next + 5 < source.length &&
      /\s/.test(source[next + 5]!)
    ) {
      i = scanNodeAttributes(source, next + 6, offsets);
    } else {
      i = next + 1;
    }
  }
  return offsets;
}

export function redactSecrets(
  text: string,
  options: RedactSecretsOptions = {},
): string {
  let result = redactCookieHeaders(text);
  // JSON fields first so `"authorization": "..."` keeps its quoting; the
  // header rule then only sees unquoted `Authorization:` lines.
  result = result.replace(JSON_FIELD_RE, (match, prefix: string) =>
    isSecretName(prefix.slice(1, prefix.lastIndexOf('"')))
      ? `${prefix}"${REPLACEMENT}"`
      : match,
  );
  result = result.replace(JSON_CONTAINER_FIELD_RE, (match, prefix: string, value: string) =>
    isSecretName(prefix.slice(1, prefix.lastIndexOf('"')))
      ? prefix +
        value.replace(/"((?:[^"\\]|\\.)*)"(\s*:)?/g, (str, body: string, colon?: string) =>
          colon !== undefined && !OPAQUE_KEY_RE.test(body) ? str : `"${REPLACEMENT}"${colon ?? ""}`,
        )
      : match,
  );
  result = result.replace(AUTHORIZATION_HEADER_RE, `$1${REPLACEMENT}`);
  const preservedOffsets =
    options.preserveXmlPasswordFlags === true
      ? collectXmlNodePasswordFlagOffsets(result)
      : undefined;
  result = result.replace(
    ASSIGNMENT_RE,
    (match, prefix: string, value: string, offset: number) => {
      if (!isSecretName(prefix.replace(/\s*[=:]\s*$/, ""))) return match;
      const quote = value[0];
      if (quote === '"' || quote === "'") {
        if (preservedOffsets?.has(offset) === true) {
          return match;
        }
        return `${prefix}${quote}${REPLACEMENT}${quote}`;
      }
      return `${prefix}${REPLACEMENT}`;
    },
  );
  result = result.replace(BEARER_VALUE_RE, (match, prefix: string, value: string) =>
    isBearerCredential(prefix, value) ? `${prefix}${REPLACEMENT}` : match,
  );
  result = result.replace(JWT_RE, REPLACEMENT);
  result = result.replace(QUERY_VALUE_RE, `$1${REPLACEMENT}`);
  result = result.replace(CDP_WEBSOCKET_RE, `$1${REPLACEMENT}`);
  return result.replace(LITERAL_RE, REPLACEMENT);
}

export function isSecretKey(key: string): boolean {
  return (
    KEY_PATTERN.test(key) || TOKEN_KEY_RE.test(key) || PLURAL_TOKEN_KEY_RE.test(key)
  );
}

export function redactEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    result[key] =
      value !== undefined && isSecretKey(key) ? REPLACEMENT : value;
  }
  return result;
}
