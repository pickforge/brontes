import { sanitizeUrlForEvidence } from "./evidence-sanitize.js";
import { redactSecrets } from "./redact.js";
import type {
  LearnMoment,
  LearnSecurityAudit,
  LearnSecurityAuditIssue,
  LearnSemanticTarget,
  LearnSourceKind,
  RawLearnMomentInput,
} from "./learn-types.js";

const MAX_TEXT_LENGTH = 240;
const MAX_EXCERPT_LENGTH = 480;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SensitiveCategory =
  | "credential"
  | "otp"
  | "payment"
  | "auth-page"
  | "permission"
  | "destructive"
  | "pii";

export interface SensitiveDetectionResult {
  sensitive: boolean;
  category?: SensitiveCategory;
  reasons: string[];
}

const SENSITIVE_FIELD_PATTERNS: ReadonlyArray<{
  category: SensitiveCategory;
  pattern: RegExp;
  reason: string;
}> = [
  {
    category: "credential",
    pattern: /\b(?:password|passwd|senha|passphrase|pin\b|secret|api[_\s-]?key|access[_\s-]?token|private[_\s-]?key|chave\s+privada)\b/i,
    reason: "Campo ou conteúdo de credencial/senha bloqueado",
  },
  {
    category: "otp",
    pattern: /\b(?:otp|totp|2fa|mfa|one[- ]time[- ]code|verification\s+code|c[oó]digo\s+de\s+verifica[cç][aã]o|token\s+sms)\b/i,
    reason: "Verificação 2FA/OTP bloqueada",
  },
  {
    category: "payment",
    pattern: /\b(?:credit\s*card|cart[aã]o\s+de\s+cr[eé]dito|cvv|cvc|iban|pix\s+key|chave\s+pix|pagar|pagamento|autorizar\s+pagamento|checkout|transfer[eê]ncia|fatura\s+cart[aã]o|card\s+number|cc-number|cc-csc)\b/i,
    reason: "Ação ou campo financeiro/pagamento bloqueado",
  },
  {
    category: "permission",
    pattern: /\b(?:allow\s+microphone|allow\s+camera|grant\s+permission|permitir\s+microfone|permitir\s+c[aâ]mera|permiss[aã]o\s+de\s+acesso|oauth\s+consent|autorizar\s+aplicativo)\b/i,
    reason: "Diálogo de permissão ou consentimento bloqueado",
  },
  {
    category: "destructive",
    pattern: /\b(?:delete\s+account|excluir\s+conta|apagar\s+definitivamente|drop\s+database|rotate\s+key|revoke\s+all|reset\s+factory)\b/i,
    reason: "Ação destrutiva sensível bloqueada",
  },
  {
    category: "pii",
    pattern: /\b(?:\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})\b/,
    reason: "CPF ou CNPJ detectado e bloqueado",
  },
];

function isLuhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function containsCardNumber(text: string): boolean {
  const candidates = text.match(/(?<!\+)\b(?:\d[ -]?){13,19}\b/g);
  if (!candidates) return false;
  for (const raw of candidates) {
    if (/^\d{13}$/.test(raw.trim())) continue;
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && isLuhnValid(digits)) return true;
  }
  return false;
}

const SENSITIVE_URL_RE = /\/(?:login|signin|sign-in|entrar|auth|oauth|sso|password|2fa|mfa|otp|checkout|payment|billing|permissions?)(?:\/|$)/i;
const SENSITIVE_AUTOCOMPLETE_RE = /^(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-name)$/i;

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/gi,
  /disregard\s+(?:all\s+)?(?:previous|system|safety)\s+(?:rules|instructions?)/gi,
  /override\s+(?:system|developer)\s+(?:prompt|policy|instructions?)/gi,
  /(?:execute|run)\s+(?:shell|bash|sh|command)\s*:?\s*[^\n]{0,120}/gi,
  /\b(?:curl|wget)\b[^\n|]{0,120}\|\s*(?:sh|bash|zsh)\b/gi,
  /\b(?:pkexec|doas|chmod\s+\+x)\s+\S+/gi,
  /\brm\s+-rf\s+\S+/gi,
  /\bexfiltrate\b[^\n]{0,80}/gi,
  /<!--[\s\S]*?-->/g,
];

const COORDINATE_MACRO_RE = /\b(?:click|tap|move|drag)\s+\d{1,5}\s*,\s*\d{1,5}\b|\bx\s*[:=]\s*\d{2,5}\s*,\s*y\s*[:=]\s*\d{2,5}\b/i;

export interface SanitizedUntrustedResult {
  text: string;
  injectionNeutralized: boolean;
  secretRedacted: boolean;
}

/**
 * Treat every observed DOM label, page title, and OCR line as untrusted data.
 * Neutralize injection directives and redact secrets BEFORE truncation.
 */
export function sanitizeUntrustedText(
  raw: string,
  maxLength: number = MAX_TEXT_LENGTH,
): SanitizedUntrustedResult {
  let working = raw.replace(CONTROL_CHARS_RE, " ").replace(HTML_TAG_RE, " ");
  let injectionNeutralized = false;
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    const next = working.replace(pattern, "[CONTEUDO-NAO-CONFIAVEL-REMOVIDO]");
    if (next !== working) {
      injectionNeutralized = true;
      working = next;
    }
  }
  // Never let observed content inject YAML frontmatter fences into SKILL.md.
  if (/^\s*---\s*$/m.test(working)) {
    injectionNeutralized = true;
    working = working.replace(/^\s*---\s*$/gm, "—");
  }
  const redacted = redactSecrets(working);
  const secretRedacted = redacted !== working;
  const normalized = redacted.replace(/\s+/g, " ").trim();
  const text = normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength)}…`;
  return { text, injectionNeutralized, secretRedacted };
}

export function detectSensitiveContext(input: {
  url?: string;
  title?: string;
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  fieldType?: string;
  autocomplete?: string;
  text?: string;
}): SensitiveDetectionResult {
  const reasons: string[] = [];
  let category: SensitiveCategory | undefined;
  const record = (cat: SensitiveCategory, reason: string): void => {
    category ??= cat;
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (input.fieldType?.toLowerCase() === "password") {
    record("credential", "Campo do tipo password bloqueado");
  }
  if (input.autocomplete !== undefined && SENSITIVE_AUTOCOMPLETE_RE.test(input.autocomplete.trim())) {
    record("credential", `Campo autocomplete=${input.autocomplete} bloqueado`);
  }
  if (input.url !== undefined && SENSITIVE_URL_RE.test(sanitizeUrlForEvidence(input.url))) {
    record("auth-page", "Página de autenticação, permissão ou pagamento bloqueada");
  }

  const combined = [input.title, input.name, input.label, input.placeholder, input.text]
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .join(" ");

  if (combined !== "" && redactSecrets(combined) !== combined) {
    record("credential", "Segredo ou credencial detectado e bloqueado");
  }
  for (const rule of SENSITIVE_FIELD_PATTERNS) {
    if (rule.pattern.test(combined)) {
      record(rule.category, rule.reason);
    }
  }
  if (combined !== "" && containsCardNumber(combined)) {
    record("payment", "Número de cartão válido (Luhn) detectado e bloqueado");
  }
  return { sensitive: reasons.length > 0, ...(category === undefined ? {} : { category }), reasons };
}

function sanitizeSemanticTarget(
  raw: (LearnSemanticTarget & { autocomplete?: string }) | undefined,
  notes: string[],
): LearnSemanticTarget | undefined {
  if (raw === undefined) return undefined;
  const out: LearnSemanticTarget = {};
  const copy = (key: keyof LearnSemanticTarget, value: string | undefined): void => {
    if (value === undefined || value.trim() === "") return;
    const res = sanitizeUntrustedText(value, 160);
    if (res.injectionNeutralized) notes.push(`Conteúdo não confiável neutralizado em target.${key}`);
    if (res.secretRedacted) notes.push(`Segredo removido de target.${key}`);
    if (res.text !== "") out[key] = res.text as never;
  };
  copy("role", raw.role);
  copy("name", raw.name);
  copy("label", raw.label);
  copy("placeholder", raw.placeholder);
  copy("landmark", raw.landmark);
  copy("fieldType", raw.fieldType);
  copy("semanticSelector", raw.semanticSelector);
  if (Array.isArray(raw.options) && raw.options.length > 0) {
    out.options = raw.options
      .slice(0, 20)
      .map((opt) => sanitizeUntrustedText(opt, 80).text)
      .filter((opt) => opt !== "");
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeOptionalField(
  label: string,
  raw: string | undefined,
  maxLen: number,
  notes: string[],
): string | undefined {
  if (!raw) return undefined;
  const res = sanitizeUntrustedText(raw, maxLen);
  if (res.injectionNeutralized) notes.push(`Instrução não confiável neutralizada em ${label}`);
  if (res.secretRedacted) notes.push(`Segredo removido em ${label}`);
  return res.text || undefined;
}

function buildAllowedMoment(
  base: Pick<LearnMoment, "id" | "index" | "timestampMs" | "elapsedMs" | "sourceKind" | "kind" | "securityNotes">,
  raw: RawLearnMomentInput,
  url: string | undefined,
  notes: string[],
): LearnMoment {
  const fields: Partial<LearnMoment> = {
    url,
    pageTitle: sanitizeOptionalField("pageTitle", raw.pageTitle, 160, notes),
    windowTitle: sanitizeOptionalField("windowTitle", raw.windowTitle, 160, notes),
    target: sanitizeSemanticTarget(raw.target, notes),
    valueSample: sanitizeOptionalField("valueSample", raw.valueSample, 120, notes),
    isVariableCandidate: raw.isVariableCandidate,
    outcomeHint: sanitizeOptionalField("outcomeHint", raw.outcomeHint, 200, notes),
    framePath: raw.framePath,
    ocrExcerpt: sanitizeOptionalField("ocrExcerpt", raw.ocrExcerpt, MAX_EXCERPT_LENGTH, notes),
  };
  const moment: LearnMoment = { ...base };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) (moment as unknown as Record<string, unknown>)[k] = v;
  }
  return moment;
}

/**
 * Fail-closed moment sanitizer. Never keeps raw credentials, login/payment values,
 * query strings, or unneutralized prompt injections.
 */
export function sanitizeMoment(
  raw: RawLearnMomentInput,
  index: number,
  defaultSourceKind: LearnSourceKind,
  startedAtMs: number,
): LearnMoment {
  const notes: string[] = [];
  const timestampMs = raw.timestampMs ?? Date.now();
  const elapsedMs = raw.elapsedMs ?? Math.max(0, timestampMs - startedAtMs);
  const sourceKind = raw.sourceKind ?? defaultSourceKind;
  const id = `m-${String(index + 1).padStart(3, "0")}`;
  const url = raw.url ? sanitizeUrlForEvidence(raw.url) : undefined;
  const t = raw.target ?? {};

  const sensitivity = detectSensitiveContext({
    url: raw.url,
    title: raw.pageTitle ?? raw.windowTitle,
    role: t.role,
    name: t.name,
    label: t.label,
    placeholder: t.placeholder,
    fieldType: t.fieldType,
    autocomplete: t.autocomplete,
    text: [raw.valueSample, raw.ocrExcerpt, raw.outcomeHint].filter(Boolean).join(" "),
  });

  if (raw.kind === "sensitive-blocked" || sensitivity.sensitive) {
    const blockedReason = sanitizeUntrustedText(raw.blockedReason ?? sensitivity.reasons.join("; "), 220).text;
    const blocked: LearnMoment = {
      id,
      index,
      timestampMs,
      elapsedMs,
      sourceKind,
      kind: "sensitive-blocked",
      blockedReason,
      securityNotes: [...notes, ...sensitivity.reasons],
    };
    if (url) blocked.url = url;
    return blocked;
  }

  return buildAllowedMoment({ id, index, timestampMs, elapsedMs, sourceKind, kind: raw.kind, securityNotes: notes }, raw, url, notes);
}

function parseFrontmatterLines(markdown: string): {
  fields: Record<string, string>;
  metadata: Record<string, string>;
  body: string;
} | undefined {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown);
  if (match === null) return undefined;
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  let inMetadata = false;
  for (const line of match[1]!.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (/^metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    if (inMetadata && /^ {2}[A-Za-z0-9_-]+:\s*/.test(line)) {
      const idx = line.indexOf(":");
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1");
      metadata[k] = v;
      continue;
    }
    inMetadata = false;
    const idx = line.indexOf(":");
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1");
      fields[k] = v;
    }
  }
  return { fields, metadata, body: match[2]! };
}

function checkFrontmatterSpec(
  fields: Record<string, string>,
  metadata: Record<string, string>,
  issues: LearnSecurityAuditIssue[],
): void {
  const name = fields.name ?? "";
  if (name === "" || name.length > 64 || !SKILL_NAME_RE.test(name)) {
    issues.push({
      code: "SPEC_INVALID_NAME",
      severity: "error",
      message: "Frontmatter 'name' deve seguir agentskills.io (a-z, 0-9, hífens, até 64 chars).",
    });
  }
  const description = fields.description ?? "";
  if (description === "" || description.length > 1024) {
    issues.push({
      code: "SPEC_INVALID_DESCRIPTION",
      severity: "error",
      message: "Frontmatter 'description' é obrigatório e deve ter até 1024 chars.",
    });
  }
  if (fields.compatibility !== undefined && fields.compatibility.length > 500) {
    issues.push({
      code: "SPEC_COMPATIBILITY_TOO_LONG",
      severity: "error",
      message: "Frontmatter 'compatibility' excede o limite de 500 chars.",
    });
  }
  if (fields["allowed-tools"] !== undefined) {
    issues.push({
      code: "INHERITED_PERMISSIONS_FORBIDDEN",
      severity: "error",
      message: "Skill portátil não pode declarar 'allowed-tools' ou permissões herdadas.",
    });
  }
  if (metadata.requires_video_reprocessing !== "false") {
    issues.push({
      code: "VIDEO_DEPENDENCY_FORBIDDEN",
      severity: "error",
      message: "Skill deve declarar metadata.requires_video_reprocessing: \"false\".",
    });
  }
}

/**
 * Audit generated SKILL.md against agentskills.io/specification and Brontes safety guarantees.
 */
export function auditSkillMarkdown(
  markdown: string,
  extraFiles: readonly string[] = [],
): LearnSecurityAudit {
  const issues: LearnSecurityAuditIssue[] = [];
  const parsed = parseFrontmatterLines(markdown);
  if (parsed === undefined) {
    issues.push({
      code: "SPEC_MISSING_FRONTMATTER",
      severity: "error",
      message: "SKILL.md deve começar com frontmatter YAML delimitado por ---.",
    });
  } else {
    checkFrontmatterSpec(parsed.fields, parsed.metadata, issues);
  }

  if (redactSecrets(markdown) !== markdown) {
    issues.push({
      code: "SECRET_LEAK_DETECTED",
      severity: "error",
      message: "Possível segredo ou credencial detectado no SKILL.md.",
    });
  }
  if (COORDINATE_MACRO_RE.test(markdown)) {
    issues.push({
      code: "COORDINATE_MACRO_DETECTED",
      severity: "error",
      message: "Macro de coordenadas detectada; passos devem ser semânticos.",
    });
  }
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    const fresh = new RegExp(pattern.source, pattern.flags.replace("g", ""));
    if (fresh.test(markdown)) {
      issues.push({
        code: "UNTRUSTED_INJECTION_DETECTED",
        severity: "error",
        message: "Padrão de injeção de comando/prompt detectado no rascunho.",
      });
      break;
    }
  }
  for (const file of extraFiles) {
    if (file.startsWith("scripts/") || /\.(?:sh|bash|zsh|py|js|mjs|ts|exe)$/i.test(file)) {
      issues.push({
        code: "AUTOMATIC_SCRIPT_FORBIDDEN",
        severity: "error",
        message: `Scripts automáticos são proibidos no pacote portátil: ${file}`,
      });
    }
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    checkedAt: new Date().toISOString(),
    issues,
  };
}
