import fs from "node:fs";
import path from "node:path";
import { DirHandle, RunStorageAccessError, withDirHandle } from "./dir-handle.js";
import { isMissing, openRunDirIn, verifyExistingRoot } from "./run-root.js";
import { redactSecrets } from "./redact.js";
import type { RunCatalog, RunCatalogEntry, RunCatalogRoot } from "./run-catalog.js";
import { latestOutcomeStatus } from "./evidence-outcome.js";

const MAX_EVIDENCE_BYTES = 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const INVALID_SCREENSHOT_PATH = "(invalid screenshot path)";

type JsonObject = Record<string, unknown>;
type StateValue = string | number | boolean;
/** Device state and versions recorded with one state of a schema v4 run. */
export interface RustEvidenceCapture {
  phase: "before" | "step" | "after";
  step?: string;
  capturedAt: string;
  appBuild: string;
  emulatorVersion: string;
  systemImage: string;
  requested: Record<string, StateValue>;
  observed: Record<string, StateValue>;
}
/** A UI tree, log or report entry. Its content is never read or rendered here. */
export interface RustEvidenceArtifact {
  phase: "before" | "step" | "after";
  step?: string;
  /** Zero-based slot index in the phase's full `artifacts` array (including screenshots). */
  artifactIndex: number;
  kind: string;
  origin: string;
  label: string;
  capturedAt: string;
  /** "missing" means the document lists a file this run directory does not hold. */
  status: "captured" | "unavailable" | "missing";
  path?: string;
  format?: string;
  bytes?: number;
  reason?: string;
}
export interface RustEvidenceRuleLink {
  phase?: string;
  artifactIndex?: number;
  label: string;
  path?: string;
  status: "captured" | "unavailable" | "missing";
}
export interface RustEvidenceRuleResult {
  id: string;
  title: string;
  source: string;
  version: string;
  method: "tree-check" | "log-search" | "screenshot-review" | "uncheckable";
  status: "passed" | "failed" | "unverified";
  scope: string;
  phase?: string;
  deviceState: string;
  evidence: RustEvidenceRuleLink[];
  summary: string;
  findingNote?: string;
}
export interface RustEvidenceRun {
  source: "rust";
  state: "valid" | "corrupt";
  runId: string;
  projectId: string;
  createdAt: string;
  scenario: string;
  outcome: "passed" | "failed" | "inconclusive" | "corrupt";
  stepCount: number;
  checks: Array<{ name: string; status: string; summary: string }>;
  limitations: string[];
  screenshots: string[];
  /** Listed screenshot paths missing from or confined out of the run directory. */
  missingScreenshots: string[];
  captures: RustEvidenceCapture[];
  artifacts: RustEvidenceArtifact[];
  ruleResults: RustEvidenceRuleResult[];
  dir: string;
  reportPath: string;
}

function object(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject : {};
}
/** Terminal controls in a tampered document must not reach the report. */
function text(value: unknown): string {
  if (typeof value !== "string") return "";
  // Redact before normalizing controls (so an embedded control char cannot split an
  // unquoted secret value), then redact again after stripping non-CR/LF controls before
  // flattening line breaks for single-line report output.
  const withoutControls = redactSecrets(value).replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ");
  return redactSecrets(withoutControls).replace(/[\r\n]/g, " ");
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function safeName(value: string): boolean {
  return SAFE_NAME.test(value) && value !== "." && !value.includes("..");
}

async function readDocument(dir: DirHandle): Promise<unknown> {
  const handle = await dir.openFile("evidence.json",
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) throw new Error("Invalid evidence file");
    // Bound the read itself as well: a concurrent writer cannot grow it past the cap.
    const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_EVIDENCE_BYTES) throw new Error("Oversized evidence file");
    return JSON.parse(buffer.subarray(0, length).toString("utf8"));
  } finally {
    await handle.close();
  }
}

function isSafeArtifactPath(name: string): boolean {
  const parts = name.split("/");
  if (!parts.every(safeName)) return false;
  return parts.length === 1 || (parts.length === 2 && parts[0] === "artifacts");
}

async function artifactExists(dir: DirHandle, name: string): Promise<boolean> {
  if (!isSafeArtifactPath(name)) return false;
  const parts = name.split("/");
  const isFile = async (parent: DirHandle, file: string): Promise<boolean> => {
    const stat = await parent.lstatChild(file);
    return stat !== undefined && stat.isFile() && !stat.isSymbolicLink();
  };
  try {
    if (parts.length === 1) return await isFile(dir, parts[0]!);
    return await withDirHandle(dir.openChild("artifacts"), child => isFile(child, parts[1]!));
  } catch {
    return false;
  }
}

function screenshotPaths(doc: JsonObject): string[] {
  const paths: string[] = [];
  for (const phase of [doc.before, ...array(doc.steps), doc.after]) {
    for (const item of array(object(phase).artifacts)) {
      const artifact = object(item);
      if (artifact.kind === "screenshot" && typeof artifact.path === "string") paths.push(artifact.path);
    }
  }
  return paths;
}

async function readScreenshots(
  dir: DirHandle,
  doc: JsonObject,
): Promise<{ screenshots: string[]; missingScreenshots: string[] }> {
  const seen = new Set<string>();
  const present: string[] = [];
  const missing: string[] = [];
  let hasInvalid = false;
  for (const rawPath of screenshotPaths(doc)) {
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    if (await artifactExists(dir, rawPath)) present.push(text(rawPath));
    else if (isSafeArtifactPath(rawPath)) missing.push(text(rawPath));
    else if (!hasInvalid) {
      hasInvalid = true;
      missing.push(INVALID_SCREENSHOT_PATH);
    }
  }
  return { screenshots: present, missingScreenshots: missing };
}

const INVISIBLE_DISPLAY_SINGLES = new Set([0x00ad, 0x034f, 0x061c, 0x3164, 0xfeff, 0xffa0]);
const INVISIBLE_DISPLAY_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0xfe00, 0xfe0f],
  [0xfff0, 0xfff8],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
];

function isInvisibleDisplayCode(code: number): boolean {
  if (INVISIBLE_DISPLAY_SINGLES.has(code)) return true;
  return INVISIBLE_DISPLAY_RANGES.some(([lo, hi]) => code >= lo && code <= hi);
}

function stripInvisibleDisplayChars(value: string): string {
  let out = "";
  for (const ch of value) {
    if (!isInvisibleDisplayCode(ch.codePointAt(0)!)) out += ch;
  }
  return out;
}

interface PhaseRef { phase: "before" | "step" | "after"; step?: string; value: JsonObject }
function normalizeDisplayKey(value: string): string {
  return stripInvisibleDisplayChars(value).trim().replace(/\s+/g, " ");
}

function disambiguateDisplayStrings(bases: readonly string[]): string[] {
  const keys = bases.map(normalizeDisplayKey);
  const counts = new Map<string, number>();
  for (const key of keys) {
    if (key === "") continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const used = new Set<string>();
  for (const [key, count] of counts) {
    if (count === 1) used.add(key);
  }
  return bases.map((base, index) => {
    if (base === "") return "";
    const key = keys[index]!;
    if (key !== "" && (counts.get(key) ?? 0) === 1) return base;
    const prefix = key === "" ? "(label)" : key;
    let n = index + 1;
    while (used.has(`${prefix} (#${n})`)) n += 1;
    const unique = `${prefix} (#${n})`;
    used.add(unique);
    return unique;
  });
}

function buildUniqueStepLabels(doc: JsonObject): string[] {
  const rawLabels = array(doc.steps).map(item => text(object(item).label));
  return array(doc.ruleResults).length > 0 ? disambiguateDisplayStrings(rawLabels) : rawLabels;
}

function phases(doc: JsonObject, stepLabels: readonly string[]): PhaseRef[] {
  return [
    { phase: "before" as const, value: object(doc.before) },
    ...array(doc.steps).map((item, index) => ({
      phase: "step" as const,
      step: stepLabels[index] ?? text(object(item).label),
      value: object(item),
    })),
    { phase: "after" as const, value: object(doc.after) },
  ];
}
function where(ref: PhaseRef): Pick<RustEvidenceCapture, "phase" | "step"> {
  return ref.step === undefined ? { phase: ref.phase } : { phase: ref.phase, step: ref.step };
}
function stateValues(value: unknown): Record<string, StateValue> {
  const values: Record<string, StateValue> = {};
  for (const [key, item] of Object.entries(object(value))) {
    if (!/^[A-Za-z]{1,32}$/.test(key)) continue;
    if (typeof item === "string") values[key] = text(item);
    else if (typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) values[key] = item;
  }
  return values;
}
/** Schema v1 to v3 documents have no capture records. */
function captures(doc: JsonObject, stepLabels: readonly string[]): RustEvidenceCapture[] {
  return phases(doc, stepLabels).flatMap(ref => {
    if (typeof ref.value.capture !== "object" || ref.value.capture === null) return [];
    const capture = object(ref.value.capture);
    const field = (name: string) => typeof capture[name] === "string" ? text(capture[name]) : "unknown";
    return [{
      ...where(ref), capturedAt: field("capturedAt"), appBuild: field("appBuild"),
      emulatorVersion: field("emulatorVersion"), systemImage: field("systemImage"),
      requested: stateValues(capture.requested), observed: stateValues(capture.observed),
    }];
  });
}
async function textArtifact(
  dir: DirHandle,
  ref: PhaseRef,
  artifactIndex: number,
  artifact: JsonObject,
): Promise<RustEvidenceArtifact> {
  const entry: RustEvidenceArtifact = {
    ...where(ref), artifactIndex, kind: text(artifact.kind), origin: text(artifact.origin), label: text(artifact.label),
    capturedAt: typeof artifact.capturedAt === "string" ? text(artifact.capturedAt) : "unknown",
    status: "missing",
  };
  if (artifact.status === "unavailable") return { ...entry, status: "unavailable", reason: text(artifact.reason) };
  if (typeof artifact.path !== "string") return entry;
  const found = artifact.status === "captured" && await artifactExists(dir, artifact.path);
  return {
    ...entry, status: found ? "captured" : "missing", path: text(artifact.path), format: text(artifact.format),
    ...(typeof artifact.bytes === "number" ? { bytes: artifact.bytes } : {}),
  };
}

async function textArtifacts(
  dir: DirHandle,
  doc: JsonObject,
  stepLabels: readonly string[],
): Promise<RustEvidenceArtifact[]> {
  const artifacts: RustEvidenceArtifact[] = [];
  for (const ref of phases(doc, stepLabels)) {
    const rawList = array(ref.value.artifacts);
    for (let i = 0; i < rawList.length; i += 1) {
      const artifact = object(rawList[i]);
      if (artifact.kind === "screenshot" || typeof artifact.kind !== "string") continue;
      artifacts.push(await textArtifact(dir, ref, i, artifact));
    }
  }
  return artifacts;
}

const RESERVED_RUN_FILES = new Set(["evidence.json", "report.md", "report.html"]);
const VALID_SCREENSHOT_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const VALID_SCREENSHOT_FORMATS = new Set(["png", "jpeg", "jpg", "webp"]);
const METHOD_REQUIRED_KIND: Readonly<Record<string, string>> = {
  "screenshot-review": "screenshot",
  "tree-check": "tree",
  "log-search": "log",
};

type DeclaredArtifactSlot =
  | { status: "captured"; label: string; path: string; kind: string }
  | { status: "unavailable"; label: string };

interface DeclaredRuleArtifacts {
  byPhaseSlots: Map<string, Array<DeclaredArtifactSlot | undefined>>;
  displayPhaseByRaw: Map<string, string>;
}

function isBlankField(value: string): boolean {
  return value.replace(/\u0085/g, "").trim() === "";
}

function isValidScreenshotArtifact(artifact: JsonObject): boolean {
  const okMedia =
    typeof artifact.mediaType === "string" && VALID_SCREENSHOT_MEDIA_TYPES.has(artifact.mediaType);
  const okFormat =
    typeof artifact.format === "string" && VALID_SCREENSHOT_FORMATS.has(artifact.format);
  const okStatus = artifact.status === undefined || artifact.status === "captured";
  return (okMedia || okFormat) && okStatus;
}

function isDeclarableCapturedArtifact(
  artifact: JsonObject,
): { label: string; path: string; kind: string } | undefined {
  if (typeof artifact.label !== "string" || isBlankField(artifact.label)) return undefined;
  if (typeof artifact.path !== "string" || !isSafeArtifactPath(artifact.path)) return undefined;
  if (RESERVED_RUN_FILES.has(artifact.path)) return undefined;
  if (artifact.kind === "screenshot") {
    return isValidScreenshotArtifact(artifact)
      ? { label: artifact.label, path: artifact.path, kind: "screenshot" }
      : undefined;
  }
  if (typeof artifact.kind !== "string" || isBlankField(artifact.kind) || artifact.status !== "captured") {
    return undefined;
  }
  return { label: artifact.label, path: artifact.path, kind: artifact.kind };
}

function isDeclarableUnavailableLabel(artifact: JsonObject): string | undefined {
  if (artifact.status !== "unavailable" || artifact.path !== undefined) return undefined;
  if (typeof artifact.label !== "string" || isBlankField(artifact.label)) return undefined;
  if (typeof artifact.kind !== "string" || isBlankField(artifact.kind)) return undefined;
  return artifact.label;
}

function rawPhaseEntries(
  doc: JsonObject,
  stepLabels: readonly string[],
):
  | {
      entries: Array<{ key: string | undefined; value: JsonObject }>;
      displayPhaseByRaw: Map<string, string>;
    }
  | undefined {
  const entries: Array<{ key: string | undefined; value: JsonObject }> = [
    { key: "before", value: object(doc.before) },
  ];
  const seenRawSteps = new Set<string>();
  const displayPhaseByRaw = new Map<string, string>();
  const rawSteps = array(doc.steps);
  for (let i = 0; i < rawSteps.length; i += 1) {
    const step = object(rawSteps[i]);
    if (typeof step.label === "string" && !isBlankField(step.label)) {
      if (seenRawSteps.has(step.label)) return undefined;
      seenRawSteps.add(step.label);
      const key = `step:${step.label}`;
      entries.push({ key, value: step });
      displayPhaseByRaw.set(key, `step:${stepLabels[i] ?? text(step.label)}`);
    } else {
      entries.push({ key: undefined, value: step });
    }
  }
  entries.push({ key: "after", value: object(doc.after) });
  return { entries, displayPhaseByRaw };
}

function indexDeclaredArtifact(artifact: JsonObject): DeclaredArtifactSlot | undefined {
  const unavailableLabel = isDeclarableUnavailableLabel(artifact);
  if (unavailableLabel !== undefined) {
    return { status: "unavailable", label: unavailableLabel };
  }
  const captured = isDeclarableCapturedArtifact(artifact);
  if (captured === undefined) return undefined;
  return { status: "captured", label: captured.label, path: captured.path, kind: captured.kind };
}

function declaredRuleArtifacts(
  doc: JsonObject,
  stepLabels: readonly string[],
): DeclaredRuleArtifacts | undefined {
  const parsed = rawPhaseEntries(doc, stepLabels);
  if (parsed === undefined) return undefined;
  const byPhaseSlots = new Map<string, Array<DeclaredArtifactSlot | undefined>>();
  for (const entry of parsed.entries) {
    const slots: Array<DeclaredArtifactSlot | undefined> = [];
    if (entry.key !== undefined) {
      byPhaseSlots.set(entry.key, slots);
    }
    for (const item of array(entry.value.artifacts)) {
      slots.push(indexDeclaredArtifact(object(item)));
    }
  }
  return { byPhaseSlots, displayPhaseByRaw: parsed.displayPhaseByRaw };
}

function canonicalRulePhaseKey(rawPhase: string | undefined): string | undefined {
  if (rawPhase === undefined) return "";
  if (rawPhase === "before" || rawPhase === "after") return rawPhase;
  if (rawPhase.startsWith("step:")) {
    return isBlankField(rawPhase.slice(5)) ? undefined : rawPhase;
  }
  return `step:${rawPhase}`;
}

const RULE_METHODS = new Set(["tree-check", "log-search", "screenshot-review", "uncheckable"]);
const RULE_STATUSES = new Set(["passed", "failed", "unverified"]);

function lookupIndexedRuleSlot(
  item: JsonObject,
  declared: DeclaredRuleArtifacts,
  rawRulePhase: string | undefined,
): { slot: DeclaredArtifactSlot; displayPhase: string; artifactIndex: number } | undefined {
  if (typeof item.phase !== "string" || isBlankField(item.phase)) return undefined;
  const idx = item.artifactIndex;
  if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) return undefined;
  const linkPhaseKey = canonicalRulePhaseKey(item.phase);
  if (linkPhaseKey === undefined) return undefined;
  if (rawRulePhase !== undefined && linkPhaseKey !== canonicalRulePhaseKey(rawRulePhase)) {
    return undefined;
  }
  const slot = declared.byPhaseSlots.get(linkPhaseKey)?.[idx];
  const displayPhase = formatDisplayRulePhase(item.phase, declared);
  if (slot === undefined || displayPhase === undefined) return undefined;
  return { slot, displayPhase, artifactIndex: idx };
}

function matchesLegacySlot(item: JsonObject, slot: DeclaredArtifactSlot | undefined): boolean {
  if (slot === undefined) return false;
  if (item.status === "unavailable") {
    return item.path === undefined && slot.status === "unavailable" && slot.label === item.label;
  }
  return (
    item.status === "captured" &&
    slot.status === "captured" &&
    slot.label === item.label &&
    slot.path === item.path
  );
}

function resolveUniqueLegacySlot(
  item: JsonObject,
  declared: DeclaredRuleArtifacts,
  rawRulePhase: string | undefined,
): { slot: DeclaredArtifactSlot; displayPhase: string; artifactIndex: number } | undefined {
  const phaseKeys =
    rawRulePhase !== undefined
      ? [canonicalRulePhaseKey(rawRulePhase)].filter((k): k is string => k !== undefined)
      : [...declared.byPhaseSlots.keys()];
  let found: { slot: DeclaredArtifactSlot; displayPhase: string; artifactIndex: number } | undefined;
  for (const phaseKey of phaseKeys) {
    const slots = declared.byPhaseSlots.get(phaseKey);
    const displayPhase = formatDisplayRulePhase(phaseKey, declared);
    if (slots === undefined || displayPhase === undefined) continue;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (!matchesLegacySlot(item, slot)) continue;
      if (found !== undefined) return undefined;
      found = { slot: slot!, displayPhase, artifactIndex: i };
    }
  }
  return found;
}

async function buildResolvedRuleLink(
  dir: DirHandle,
  item: JsonObject,
  resolved: { slot: DeclaredArtifactSlot; displayPhase: string; artifactIndex: number },
): Promise<{ link: RustEvidenceRuleLink; kinds: Set<string> | undefined } | undefined> {
  const { slot, displayPhase, artifactIndex } = resolved;
  const base = { phase: displayPhase, artifactIndex, label: text(item.label) };
  if (item.status === "unavailable") {
    if (item.path !== undefined || slot.status !== "unavailable" || slot.label !== item.label) {
      return undefined;
    }
    return { link: { ...base, status: "unavailable" }, kinds: undefined };
  }
  if (item.status !== "captured" || slot.status !== "captured") return undefined;
  if (slot.label !== item.label || slot.path !== item.path) return undefined;
  const found = await artifactExists(dir, slot.path);
  return {
    link: { ...base, path: text(slot.path), status: found ? "captured" : "missing" },
    kinds: new Set([slot.kind]),
  };
}

async function parseRuleLink(
  dir: DirHandle,
  raw: unknown,
  declared: DeclaredRuleArtifacts,
  rawRulePhase: string | undefined,
): Promise<{ link: RustEvidenceRuleLink; kinds: Set<string> | undefined } | undefined> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const item = raw as JsonObject;
  if (typeof item.label !== "string" || isBlankField(item.label)) return undefined;
  const hasPhase = item.phase !== undefined;
  const hasIndex = item.artifactIndex !== undefined;
  if (hasPhase !== hasIndex) return undefined;
  const resolved = hasPhase
    ? lookupIndexedRuleSlot(item, declared, rawRulePhase)
    : resolveUniqueLegacySlot(item, declared, rawRulePhase);
  return resolved === undefined ? undefined : buildResolvedRuleLink(dir, item, resolved);
}

function hasValidRuleSemantics(
  item: JsonObject,
  method: string,
  status: string,
  hasMethodArtifact: boolean,
): boolean {
  if (method === "uncheckable" && status !== "unverified") return false;
  if (method === "log-search" && status === "passed") {
    const rawSummary = typeof item.summary === "string" ? item.summary.toLowerCase() : "";
    if (!rawSummary.includes("not found in this run")) {
      return false;
    }
  }
  return status === "unverified" || hasMethodArtifact;
}

function hasRequiredRuleStrings(item: JsonObject): boolean {
  for (const field of ["id", "title", "source", "version", "scope", "summary"]) {
    const val = item[field];
    if (typeof val !== "string" || isBlankField(val)) return false;
  }
  return true;
}

async function parseRuleLinks(
  dir: DirHandle,
  evidence: unknown[],
  declared: DeclaredRuleArtifacts,
  rawRulePhase: string | undefined,
  method: string,
): Promise<{ links: RustEvidenceRuleLink[]; hasMethodArtifact: boolean } | undefined> {
  const requiredKind = METHOD_REQUIRED_KIND[method];
  const links: RustEvidenceRuleLink[] = [];
  let hasMethodArtifact = false;
  for (const ev of evidence) {
    const parsed = await parseRuleLink(dir, ev, declared, rawRulePhase);
    if (parsed === undefined) return undefined;
    if (requiredKind !== undefined && parsed.kinds?.has(requiredKind) === true) {
      hasMethodArtifact = true;
    }
    links.push(parsed.link);
  }
  return { links, hasMethodArtifact };
}

function parseOptionalRuleString(value: unknown): { ok: boolean; raw?: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || isBlankField(value)) return { ok: false };
  return { ok: true, raw: value };
}

function asValidRuleObject(raw: unknown): {
  item: JsonObject;
  method: RustEvidenceRuleResult["method"];
  status: RustEvidenceRuleResult["status"];
  evidence: unknown[];
} | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const item = raw as JsonObject;
  const method = item.method;
  const status = item.status;
  if (typeof method !== "string" || !RULE_METHODS.has(method)) return undefined;
  if (typeof status !== "string" || !RULE_STATUSES.has(status)) return undefined;
  if (!hasRequiredRuleStrings(item) || !Array.isArray(item.evidence)) return undefined;
  return {
    item,
    method: method as RustEvidenceRuleResult["method"],
    status: status as RustEvidenceRuleResult["status"],
    evidence: item.evidence,
  };
}

function formatDisplayRulePhase(
  rawPhase: string | undefined,
  declared: DeclaredRuleArtifacts,
): string | undefined {
  if (rawPhase === undefined) return undefined;
  const canonical = canonicalRulePhaseKey(rawPhase);
  if (canonical !== undefined && declared.displayPhaseByRaw.has(canonical)) {
    return declared.displayPhaseByRaw.get(canonical);
  }
  return text(rawPhase);
}

async function parseOneRuleResult(
  dir: DirHandle,
  raw: unknown,
  declared: DeclaredRuleArtifacts,
): Promise<{ result: RustEvidenceRuleResult; rawIdentity: string; rawPhaseKey: string } | undefined> {
  const valid = asValidRuleObject(raw);
  if (valid === undefined) return undefined;
  const { item, method, status, evidence } = valid;
  const rawPhase = parseOptionalRuleString(item.phase);
  const rawDeviceState = parseOptionalRuleString(item.deviceState);
  const rawFindingNote = parseOptionalRuleString(item.findingNote);
  if (!rawPhase.ok || !rawDeviceState.ok || !rawFindingNote.ok) return undefined;
  const rawPhaseKey = canonicalRulePhaseKey(rawPhase.raw);
  if (rawPhaseKey === undefined || (rawPhase.raw !== undefined && !declared.byPhaseSlots.has(rawPhaseKey))) {
    return undefined;
  }
  const parsedLinks = await parseRuleLinks(dir, evidence, declared, rawPhase.raw, method);
  if (parsedLinks === undefined) return undefined;
  if (!hasValidRuleSemantics(item, method, status, parsedLinks.hasMethodArtifact)) return undefined;
  const displayPhase = formatDisplayRulePhase(rawPhase.raw, declared);
  const result: RustEvidenceRuleResult = {
    id: text(item.id), title: text(item.title), source: text(item.source),
    version: text(item.version), method, status, scope: text(item.scope),
    ...(displayPhase !== undefined ? { phase: displayPhase } : {}),
    deviceState: rawDeviceState.raw !== undefined ? text(rawDeviceState.raw) : "unknown",
    evidence: parsedLinks.links, summary: text(item.summary),
    ...(rawFindingNote.raw !== undefined ? { findingNote: text(rawFindingNote.raw) } : {}),
  };
  return {
    result,
    rawIdentity: `${item.id as string}\0${rawPhaseKey}`,
    rawPhaseKey,
  };
}

function disambiguateRuleIdsByPhase(
  entries: ReadonlyArray<{ result: RustEvidenceRuleResult; rawPhaseKey: string }>,
): RustEvidenceRuleResult[] {
  const indicesByPhase = new Map<string, number[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const key = entries[i]!.rawPhaseKey;
    const list = indicesByPhase.get(key) ?? [];
    list.push(i);
    indicesByPhase.set(key, list);
  }
  const results = entries.map((e) => e.result);
  for (const indices of indicesByPhase.values()) {
    const uniqueIds = disambiguateDisplayStrings(indices.map((i) => results[i]!.id));
    for (let j = 0; j < indices.length; j += 1) {
      const idx = indices[j]!;
      const uniqueId = uniqueIds[j]!;
      if (results[idx]!.id !== uniqueId) {
        results[idx] = { ...results[idx]!, id: uniqueId };
      }
    }
  }
  return results;
}

async function ruleResults(
  dir: DirHandle,
  doc: JsonObject,
  stepLabels: readonly string[],
): Promise<RustEvidenceRuleResult[] | undefined> {
  if (doc.ruleResults === undefined) return [];
  if (!Array.isArray(doc.ruleResults)) return undefined;
  const declared = declaredRuleArtifacts(doc, stepLabels);
  if (declared === undefined) return undefined;
  const parsedEntries: Array<{ result: RustEvidenceRuleResult; rawPhaseKey: string }> = [];
  const seenRaw = new Set<string>();
  for (const raw of doc.ruleResults) {
    const parsed = await parseOneRuleResult(dir, raw, declared);
    if (parsed === undefined) return undefined;
    if (seenRaw.has(parsed.rawIdentity)) return undefined;
    seenRaw.add(parsed.rawIdentity);
    parsedEntries.push({ result: parsed.result, rawPhaseKey: parsed.rawPhaseKey });
  }
  return disambiguateRuleIdsByPhase(parsedEntries);
}

function validIdentity(doc: JsonObject, runId: string): boolean {
  if (typeof doc.schemaVersion !== "number" || ![1, 2, 3, 4].includes(doc.schemaVersion)) return false;
  if (doc.runId !== runId) return false;
  for (const field of ["projectId", "createdAt", "scenario"]) {
    if (typeof doc[field] !== "string") return false;
  }
  if (!Number.isFinite(Date.parse(doc.createdAt as string))) return false;
  return typeof doc.outcome === "string" &&
    ["passed", "failed", "inconclusive"].includes(doc.outcome);
}

/** Read through a pinned directory; malformed or unsafe evidence is a corrupt entry. */
async function readEvidenceIn(dir: DirHandle): Promise<RustEvidenceRun | undefined> {
  if (await dir.lstatChild("manifest.json") !== undefined) return undefined;
  if (await dir.lstatChild("evidence.json") === undefined) return undefined;
  const runId = path.basename(dir.dir);
  const report = await dir.lstatChild("report.md");
  const result: RustEvidenceRun = {
    source: "rust", state: "corrupt", runId: text(runId), projectId: "", createdAt: "",
    scenario: "", outcome: "corrupt", stepCount: 0, checks: [], limitations: [],
    screenshots: [], missingScreenshots: [], captures: [], artifacts: [], ruleResults: [], dir: text(dir.dir),
    reportPath: report?.isFile() === true && !report.isSymbolicLink() ? text(path.join(dir.dir, "report.md")) : "",
  };
  try {
    const doc = object(await readDocument(dir));
    if (!validIdentity(doc, runId)) return result;
    const stepLabels = buildUniqueStepLabels(doc);
    const parsedRules = await ruleResults(dir, doc, stepLabels);
    if (parsedRules === undefined) return result;
    return {
      ...result, state: "valid", projectId: text(doc.projectId), createdAt: text(doc.createdAt),
      scenario: text(doc.scenario), outcome: doc.outcome as RustEvidenceRun["outcome"],
      stepCount: array(doc.steps).length,
      checks: array(doc.checks).map(item => {
        const check = object(item);
        return { name: text(check.name), status: text(check.status), summary: text(check.summary) };
      }),
      limitations: array(doc.limitations).filter(item => typeof item === "string").map(text),
      ...(await readScreenshots(dir, doc)),
      captures: captures(doc, stepLabels),
      artifacts: await textArtifacts(dir, doc, stepLabels),
      ruleResults: parsedRules,
    };
  } catch {
    return result;
  }
}

/** Read a run path or an already confined directory without creating any files. */
export async function readRustEvidenceRun(dir: string | DirHandle): Promise<RustEvidenceRun | undefined> {
  if (typeof dir !== "string") return readEvidenceIn(dir);
  const absolute = path.resolve(dir);
  try {
    return await withDirHandle(DirHandle.open(absolute, { expectedRealDir: absolute }), readEvidenceIn);
  } catch {
    return undefined;
  }
}

/** `labIds` name directories that hold a lab manifest, so they are never opened. */
async function readRoot(root: RunCatalogRoot, labIds: ReadonlySet<string>): Promise<RustEvidenceRun[]> {
  const verified = await verifyExistingRoot(root);
  if (verified === undefined) return [];
  try {
    return await withDirHandle(DirHandle.open(root.dir, {
      expectedRealDir: root.expectedRealDir, expectedIdentity: verified.stat,
    }), async parent => {
      const runs: RustEvidenceRun[] = [];
      for (const name of (await parent.readEntryNames()).sort()) {
        if (!safeName(name) || name.startsWith(".") || labIds.has(name)) continue;
        try {
          const run = await withDirHandle(openRunDirIn(parent, name), readRustEvidenceRun);
          if (run !== undefined) runs.push(run);
        } catch { /* Missing, replaced or linked directories are not runs. */ }
      }
      return runs;
    });
  } catch (error) {
    if (error instanceof RunStorageAccessError || isMissing(error)) return [];
    throw error;
  }
}

/** Pass the catalog's current entries to avoid a second manifest walk. */
export async function listRustEvidenceRuns(catalog: RunCatalog, entries?: RunCatalogEntry[]): Promise<RustEvidenceRun[]> {
  const runs = new Map<string, RustEvidenceRun>();
  const labIds = new Set((entries ?? await catalog.list()).map(entry => entry.manifest.runId));
  for (const root of catalog.roots) {
    for (const run of await readRoot(root, labIds)) {
      if (!runs.has(run.runId)) runs.set(run.runId, run);
    }
  }
  return [...runs.values()].sort(compareRuns);
}

function compareRuns(left: { createdAt: string; runId: string }, right: { createdAt: string; runId: string }): number {
  const timestamp = (value: string): number => Date.parse(value) || 0;
  return timestamp(right.createdAt) - timestamp(left.createdAt) || left.runId.localeCompare(right.runId);
}

export async function listArtifactRuns(catalog: RunCatalog) {
  const entries = await catalog.list();
  // Journals are read one at a time so a listing never buffers more than one run's journal.
  const lab = [];
  for (const entry of entries) {
    lab.push({
      source: "lab" as const, runId: text(entry.manifest.runId), slug: text(entry.manifest.slug),
      createdAt: text(entry.manifest.createdAt), status: text(entry.manifest.status),
      artifacts: entry.manifest.artifacts.length, outcome: await latestOutcomeStatus(catalog, entry),
    });
  }
  const rust = (await listRustEvidenceRuns(catalog, entries)).map(run => ({
    source: run.source, runId: run.runId, slug: run.scenario, createdAt: run.createdAt,
    status: run.outcome, outcome: null,
    artifacts: run.screenshots.length + run.artifacts.filter(item => item.status === "captured").length,
  }));
  return [...lab, ...rust].sort(compareRuns);
}

export function renderRustEvidenceReport(run: RustEvidenceRun): string[] {
  const showSlots = run.ruleResults.length > 0;
  return [
    `# Rust evidence: ${run.runId}`, `Scenario: ${run.scenario}`, `Outcome: ${run.outcome}`,
    `Steps: ${run.stepCount}`, "Checks:",
    ...run.checks.map(check => `- ${check.name}: ${check.status} ${check.summary}`),
    "Limitations:", ...run.limitations.map(item => `- ${item}`),
    ...(run.reportPath === "" ? [] : [`Report: ${run.reportPath}`]),
    "Screenshots:",
    ...run.screenshots.map(name => `- ${name}`),
    ...run.missingScreenshots.map(name => `- missing ${name}`.trimEnd()),
    ...(run.captures.length === 0 ? [] : ["Captures:", ...run.captures.flatMap(captureLines)]),
    ...(run.artifacts.length === 0 ? [] : ["Artifacts:", ...run.artifacts.map(item => artifactLine(item, showSlots))]),
    ...(run.ruleResults.length === 0 ? [] : ["Rules:", ...run.ruleResults.flatMap(ruleLines)]),
  ];
}

function formatRuleEvidenceLink(ev: RustEvidenceRuleLink): string {
  const slot =
    ev.phase !== undefined && ev.artifactIndex !== undefined
      ? `${ev.phase} #${ev.artifactIndex}: `
      : "";
  return ev.status === "captured" && ev.path !== undefined
    ? `${slot}${ev.label} (${ev.path})`
    : `${slot}${ev.label} (${ev.status})`;
}

function ruleLines(rule: RustEvidenceRuleResult): string[] {
  const verdict = rule.method === "log-search" && rule.status === "passed"
    ? `${rule.status} (not found in this run; log search is not proof of absence)`
    : rule.status;
  const phaseNote = rule.phase === undefined ? "" : `; phase: ${rule.phase}`;
  const links = rule.evidence.map(formatRuleEvidenceLink).join(", ");
  return [
    `- ${rule.id}: ${verdict} [${rule.method}${phaseNote}]`,
    `  title: ${rule.title}`,
    `  rule: ${rule.source} v${rule.version}; scope: ${rule.scope}; device state: ${rule.deviceState}`,
    `  evidence: ${links === "" ? "none" : links}`,
    `  summary: ${rule.summary}`,
    ...(rule.findingNote === undefined ? [] : [`  finding: ${rule.findingNote}`]),
  ];
}

function phaseName(item: { phase: string; step?: string }): string {
  return item.step === undefined ? item.phase : `step ${item.step}`;
}
function stateLine(values: Record<string, StateValue>): string {
  const pairs = Object.entries(values).map(([key, value]) => `${key} ${String(value)}`);
  return pairs.length === 0 ? "none" : pairs.join(", ");
}
function captureLines(capture: RustEvidenceCapture): string[] {
  return [
    `- ${phaseName(capture)}: captured at ${capture.capturedAt}; app build ${capture.appBuild}; ` +
      `emulator ${capture.emulatorVersion}; system image ${capture.systemImage}`,
    `  requested: ${stateLine(capture.requested)}`,
    `  observed: ${stateLine(capture.observed)}`,
  ];
}
function artifactLine(artifact: RustEvidenceArtifact, showSlot = false): string {
  const slot = showSlot ? ` #${artifact.artifactIndex}` : "";
  const head = `- ${phaseName(artifact)}${slot}: ${artifact.label} (${artifact.kind} from ${artifact.origin})`;
  if (artifact.status === "unavailable") return `${head}: unavailable at ${artifact.capturedAt}, ${artifact.reason ?? ""}`;
  if (artifact.status === "missing") return `${head}: missing ${artifact.path ?? ""}`.trimEnd();
  const size = artifact.bytes === undefined ? "" : `, ${artifact.bytes} bytes`;
  return `${head}: ${artifact.path}, ${artifact.format}${size}, captured at ${artifact.capturedAt}`;
}
