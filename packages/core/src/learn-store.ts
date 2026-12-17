import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isPathConfined,
  listDirSafe,
  pickforgeHome,
  writeFileAtomic,
  type EnvLike,
} from "./paths.js";
import { synthesizeDraftFromMoments, slugifySkillName } from "./learn-extract.js";
import { auditSkillMarkdown, sanitizeMoment, sanitizeUntrustedText } from "./learn-security.js";
import { renderLearnPreviewHtml, renderPortableSkillMarkdown } from "./learn-skill.js";
import {
  DEFAULT_PRIVACY_INVARIANTS,
  LEARN_CONTRACT_VERSION,
  type LearnContractSnapshot,
  type LearnDraftVersion,
  type LearnEditPatch,
  type LearnSelectedTarget,
  type LearnSessionRecord,
  type LearnSourceKind,
  type RawLearnMomentInput,
} from "./learn-types.js";

const DEMO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_FILE = "session.json";
const DRAFT_SKILL_FILE = "draft-SKILL.md";
const PREVIEW_HTML_FILE = "preview.html";

export function assertValidLearnDemoId(demoId: string): void {
  if (!DEMO_ID_RE.test(demoId)) {
    throw new Error(`Invalid learn demonstration id "${demoId}"`);
  }
}

export function learnRootDir(env: EnvLike = process.env): string {
  return path.join(pickforgeHome(env), "learn");
}

export function learnDemoDir(demoId: string, env: EnvLike = process.env): string {
  assertValidLearnDemoId(demoId);
  return path.join(learnRootDir(env), demoId);
}

function generateDemoId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `demo-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

export function getActiveDraft(session: LearnSessionRecord): LearnDraftVersion | undefined {
  return session.versions.find((v) => v.version === session.currentVersion);
}

function draftContentHash(session: LearnSessionRecord, draft: LearnDraftVersion): string {
  const md = renderPortableSkillMarkdown(
    { id: session.id, sourceKind: session.sourceKind, approval: undefined },
    draft,
  );
  return crypto.createHash("sha256").update(md, "utf8").digest("hex");
}

async function saveSession(session: LearnSessionRecord, env: EnvLike): Promise<void> {
  const dir = learnDemoDir(session.id, env);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  session.updatedAt = new Date().toISOString();
  await writeFileAtomic(path.join(dir, SESSION_FILE), `${JSON.stringify(session, null, 2)}\n`);
  const draft = getActiveDraft(session);
  if (draft !== undefined) {
    const md = renderPortableSkillMarkdown(session, draft);
    const html = renderLearnPreviewHtml(session, draft, md);
    await writeFileAtomic(path.join(dir, DRAFT_SKILL_FILE), md);
    await writeFileAtomic(path.join(dir, PREVIEW_HTML_FILE), html);
  }
}

export async function readLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord | undefined> {
  assertValidLearnDemoId(demoId);
  const file = path.join(learnDemoDir(demoId, env), SESSION_FILE);
  try {
    const raw = await fs.promises.readFile(file, "utf8");
    return JSON.parse(raw) as LearnSessionRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function requireLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await readLearnSession(demoId, env);
  if (session === undefined) {
    throw new Error(`Learn demonstration not found: ${demoId}`);
  }
  return session;
}

export async function listLearnSessions(
  env: EnvLike = process.env,
): Promise<LearnSessionRecord[]> {
  const root = learnRootDir(env);
  const entries = await listDirSafe(root);
  const sessions: LearnSessionRecord[] = [];
  for (const name of entries) {
    if (!DEMO_ID_RE.test(name)) continue;
    const record = await readLearnSession(name, env).catch(() => undefined);
    if (record !== undefined) sessions.push(record);
  }
  return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export interface CreateLearnSessionInput {
  id?: string;
  sourceKind: LearnSourceKind;
  sourceSessionId?: string;
  selectedTarget: LearnSelectedTarget;
  goalHint?: string;
}

export async function createLearnSession(
  input: CreateLearnSessionInput,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const id = input.id ?? generateDemoId();
  assertValidLearnDemoId(id);
  const now = new Date().toISOString();
  const labelTarget = input.selectedTarget.title ?? input.selectedTarget.url ?? input.sourceKind;
  const session: LearnSessionRecord = {
    schemaVersion: LEARN_CONTRACT_VERSION,
    id,
    createdAt: now,
    updatedAt: now,
    status: "recording",
    sourceKind: input.sourceKind,
    ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
    ...(input.goalHint ? { goalHint: sanitizeUntrustedText(input.goalHint, 240).text } : {}),
    selectedTarget: input.selectedTarget,
    privacy: { ...DEFAULT_PRIVACY_INVARIANTS },
    indicator: {
      active: true,
      paused: false,
      label: `Aprendendo: ${sanitizeUntrustedText(labelTarget, 80).text}`,
    },
    startedAt: now,
    moments: [],
    currentVersion: 0,
    versions: [],
    panteaoContract: {
      screenCardRef: "#139",
      skillLibraryRef: "#190",
      standalone: true,
    },
  };
  await saveSession(session, env);
  return session;
}

export async function pauseLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  if (session.status !== "recording") {
    throw new Error(`Cannot pause demonstration ${demoId} in state "${session.status}"`);
  }
  session.status = "paused";
  session.pausedAt = new Date().toISOString();
  session.indicator = { ...session.indicator, active: true, paused: true, label: "Aprender pausado" };
  await saveSession(session, env);
  return session;
}

export async function resumeLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  if (session.status !== "paused") {
    throw new Error(`Cannot resume demonstration ${demoId} in state "${session.status}"`);
  }
  session.status = "recording";
  delete session.pausedAt;
  session.indicator = { ...session.indicator, active: true, paused: false, label: "Aprendendo (ativo)" };
  await saveSession(session, env);
  return session;
}

export async function appendLearnMoment(
  demoId: string,
  raw: RawLearnMomentInput,
  env: EnvLike = process.env,
): Promise<{ accepted: boolean; session: LearnSessionRecord }> {
  const session = await requireLearnSession(demoId, env);
  if (session.status !== "recording") {
    // Strictly ignore moments while paused, finished, or cancelled.
    return { accepted: false, session };
  }
  const startedMs = Date.parse(session.startedAt) || Date.now();
  const moment = sanitizeMoment(raw, session.moments.length, session.sourceKind, startedMs);
  session.moments.push(moment);
  await saveSession(session, env);
  return { accepted: true, session };
}

export async function finishLearnSession(
  demoId: string,
  opts: { title?: string; goalHint?: string; author?: LearnDraftVersion["author"]; summary?: string } = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  if (session.status !== "recording" && session.status !== "paused") {
    throw new Error(`Cannot finish demonstration ${demoId} in state "${session.status}"`);
  }
  const nextVersion = session.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
  const draft = synthesizeDraftFromMoments({
    title: opts.title ?? session.selectedTarget.title,
    goalHint: opts.goalHint ?? session.goalHint,
    sourceKind: session.sourceKind,
    moments: session.moments,
    version: nextVersion,
    author: opts.author ?? (nextVersion > 1 ? "redemo" : "extractor"),
    summary: opts.summary ?? (nextVersion > 1 ? "Nova demonstração concluída" : "Rascunho inicial extraído"),
    renderSkillForAudit: (candidate) => renderPortableSkillMarkdown(session, candidate),
  });
  session.versions.push(draft);
  session.currentVersion = draft.version;
  session.status = "review";
  session.finishedAt = new Date().toISOString();
  delete session.approval;
  session.indicator = { active: false, paused: false, label: "Pronto para revisão" };
  await saveSession(session, env);
  return session;
}

export async function cancelLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  const root = learnRootDir(env);
  const dir = learnDemoDir(demoId, env);
  for (const rel of ["frames", DRAFT_SKILL_FILE, PREVIEW_HTML_FILE]) {
    const candidate = path.join(dir, rel);
    if (await isPathConfined(root, candidate)) {
      await fs.promises.rm(candidate, { recursive: true, force: true });
    }
  }
  session.moments = [];
  session.versions = [];
  session.currentVersion = 0;
  session.status = "cancelled";
  delete session.approval;
  session.indicator = { active: false, paused: false, label: "Demonstração cancelada" };
  await saveSession(session, env);
  return session;
}

export async function startRedemonstration(
  demoId: string,
  opts: { selectedTarget?: LearnSelectedTarget; goalHint?: string } = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  if (opts.selectedTarget !== undefined) session.selectedTarget = opts.selectedTarget;
  if (opts.goalHint !== undefined) session.goalHint = sanitizeUntrustedText(opts.goalHint, 240).text;
  session.moments = [];
  session.startedAt = new Date().toISOString();
  delete session.pausedAt;
  delete session.finishedAt;
  delete session.approval;
  session.status = "recording";
  session.indicator = { active: true, paused: false, label: "Re-demonstrando (ativo)" };
  await saveSession(session, env);
  return session;
}

function reorderDraftSteps(draft: LearnDraftVersion, orderIds: readonly string[]): void {
  const byId = new Map(draft.steps.map((s) => [s.id, s]));
  const reordered = orderIds.map((id) => byId.get(id)).filter((s): s is NonNullable<typeof s> => s !== undefined);
  const seen = new Set(reordered.map((s) => s.id));
  for (const s of draft.steps) {
    if (!seen.has(s.id)) reordered.push(s);
  }
  draft.steps = reordered;
}

function applyStepEdits(draft: LearnDraftVersion, patch: LearnEditPatch): void {
  if (patch.removeStepIds && patch.removeStepIds.length > 0) {
    const removeSet = new Set(patch.removeStepIds);
    draft.steps = draft.steps.filter((s) => !removeSet.has(s.id));
  }
  for (const upd of patch.stepUpdates ?? []) {
    const step = draft.steps.find((s) => s.id === upd.id);
    if (!step) continue;
    if (upd.description !== undefined) step.description = sanitizeUntrustedText(upd.description, 300).text;
    if (upd.expectedOutcome !== undefined) step.expectedOutcome = sanitizeUntrustedText(upd.expectedOutcome, 200).text;
    if (upd.requiresConfirmation !== undefined) step.requiresConfirmation = upd.requiresConfirmation;
  }
  if (patch.reorderStepIds && patch.reorderStepIds.length > 0) {
    reorderDraftSteps(draft, patch.reorderStepIds);
  }
  draft.steps.forEach((step, idx) => {
    step.order = idx + 1;
  });
}

function applyParamEdits(draft: LearnDraftVersion, patch: LearnEditPatch): void {
  for (const upd of patch.parameterUpdates ?? []) {
    const param = draft.parameters.find((p) => p.name === upd.name);
    if (!param) continue;
    if (upd.constant !== undefined) param.constant = upd.constant;
    if (upd.required !== undefined) param.required = upd.required;
    if (upd.label !== undefined) param.label = sanitizeUntrustedText(upd.label, 80).text;
  }
}

function applyParamAndDoubtEdits(draft: LearnDraftVersion, patch: LearnEditPatch): void {
  applyParamEdits(draft, patch);
  for (const res of patch.doubtResolutions ?? []) {
    const doubt = draft.doubts.find((d) => d.id === res.id);
    if (!doubt) continue;
    doubt.resolved = true;
    doubt.resolution = sanitizeUntrustedText(res.resolution, 240).text;
  }
  for (const item of patch.addSuccessCriteria ?? []) {
    const clean = sanitizeUntrustedText(item, 240).text;
    if (clean && !draft.successCriteria.includes(clean)) draft.successCriteria.push(clean);
  }
  for (const exc of patch.addExceptions ?? []) {
    draft.exceptions.push({
      id: `exc-custom-${draft.exceptions.length + 1}`,
      condition: sanitizeUntrustedText(exc.condition, 200).text,
      action: exc.action,
      reason: sanitizeUntrustedText(exc.reason, 220).text,
    });
  }
}

export async function editLearnDraft(
  demoId: string,
  patch: LearnEditPatch,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  const current = getActiveDraft(session);
  if (current === undefined) {
    throw new Error(`Demonstration ${demoId} has no draft version to edit`);
  }
  const nextVersion = session.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
  const clone: LearnDraftVersion = structuredClone(current);
  clone.version = nextVersion;
  clone.createdAt = new Date().toISOString();
  clone.author = "owner-edit";
  clone.summary = patch.summary ? sanitizeUntrustedText(patch.summary, 160).text : "Edição do dono na prévia";

  if (patch.title !== undefined) {
    clone.title = sanitizeUntrustedText(patch.title, 90).text;
    clone.skillName = slugifySkillName(patch.skillName ?? clone.title);
  } else if (patch.skillName !== undefined) {
    clone.skillName = slugifySkillName(patch.skillName);
  }
  if (patch.intent !== undefined) clone.intent = sanitizeUntrustedText(patch.intent, 300).text;
  if (patch.trigger !== undefined) clone.trigger = sanitizeUntrustedText(patch.trigger, 300).text;

  applyStepEdits(clone, patch);
  applyParamAndDoubtEdits(clone, patch);
  clone.securityAudit = auditSkillMarkdown(renderPortableSkillMarkdown(session, clone));

  session.versions.push(clone);
  session.currentVersion = clone.version;
  session.status = "review";
  delete session.approval;
  await saveSession(session, env);
  return session;
}

export async function undoLearnDraft(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  if (session.versions.length < 2) {
    throw new Error(`Demonstration ${demoId} has no earlier version to undo`);
  }
  const currentIdx = session.versions.findIndex((v) => v.version === session.currentVersion);
  if (currentIdx <= 0) {
    throw new Error(`Demonstration ${demoId} is already at the first version`);
  }
  const previous = session.versions[currentIdx - 1]!;
  session.currentVersion = previous.version;
  session.status = "review";
  delete session.approval;
  await saveSession(session, env);
  return session;
}

export async function approveLearnDraft(
  demoId: string,
  opts: { ownerNote?: string } = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const session = await requireLearnSession(demoId, env);
  const draft = getActiveDraft(session);
  if (draft === undefined) {
    throw new Error(`Demonstration ${demoId} has no draft version to approve`);
  }
  const md = renderPortableSkillMarkdown(session, draft);
  const audit = auditSkillMarkdown(md);
  draft.securityAudit = audit;
  if (!audit.ok) {
    const details = audit.issues.map((i) => `${i.code}: ${i.message}`).join("; ");
    throw new Error(`Draft failed security/spec audit before approval: ${details}`);
  }
  const blockingDoubt = draft.doubts.find((d) => d.blocking && !d.resolved);
  if (blockingDoubt !== undefined) {
    throw new Error(`Resolve blocking doubt "${blockingDoubt.id}" before approval`);
  }
  session.approval = {
    approvedAt: new Date().toISOString(),
    approvedVersion: draft.version,
    draftHash: draftContentHash(session, draft),
    ...(opts.ownerNote ? { ownerNote: sanitizeUntrustedText(opts.ownerNote, 200).text } : {}),
  };
  session.status = "approved";
  session.indicator = { active: false, paused: false, label: "Aprovado pelo dono" };
  await saveSession(session, env);
  return session;
}

function isProtectedGlobalProfileDir(targetDir: string, env: EnvLike): boolean {
  const home = env.HOME && env.HOME !== "" ? env.HOME : os.homedir();
  const resolved = path.resolve(targetDir);
  const protectedRoots = [
    path.join(home, ".agents"),
    path.join(home, ".claude"),
    path.join(home, ".codex"),
    path.join(home, ".hermes"),
    path.join(home, ".config"),
    path.join(home, ".local"),
  ];
  return protectedRoots.some(
    (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`),
  );
}

export interface ExportLearnSkillResult {
  skillDir: string;
  skillMdPath: string;
  provenancePath: string;
  skillName: string;
  draftVersion: number;
  draftHash: string;
  auditOk: boolean;
}

/**
 * Export an owner-approved portable Agent Skills directory (`SKILL.md` + minimal
 * `references/provenance.json`). Refuses unapproved drafts and refuses writing
 * into the user's global profile directories.
 */
export async function exportLearnSkill(
  demoId: string,
  outDir: string,
  env: EnvLike = process.env,
): Promise<ExportLearnSkillResult> {
  const session = await requireLearnSession(demoId, env);
  const draft = getActiveDraft(session);
  if (draft === undefined) {
    throw new Error(`Demonstration ${demoId} has no draft version to export`);
  }
  if (session.status !== "approved" || session.approval === undefined) {
    throw new Error(`Owner approval is required before exporting or activating skill "${draft.skillName}"`);
  }
  const currentHash = draftContentHash(session, draft);
  if (session.approval.approvedVersion !== draft.version || session.approval.draftHash !== currentHash) {
    throw new Error("Draft changed after approval; review and approve again before export");
  }
  if (isProtectedGlobalProfileDir(outDir, env)) {
    throw new Error(
      `Refusing to export into global user profile directory "${outDir}"; export to a workspace or disposable directory instead`,
    );
  }

  const skillMd = renderPortableSkillMarkdown(session, draft);
  const provenanceRel = "references/provenance.json";
  const audit = auditSkillMarkdown(skillMd, [provenanceRel]);
  if (!audit.ok) {
    throw new Error(`Portable skill audit failed: ${audit.issues.map((i) => i.code).join(", ")}`);
  }

  const outRoot = path.resolve(outDir);
  const skillDir = path.resolve(outRoot, draft.skillName);
  if (!(await isPathConfined(outRoot, skillDir))) {
    throw new Error(`Refusing unsafe export destination "${skillDir}" outside "${outRoot}"`);
  }
  const skillMdPath = path.join(skillDir, "SKILL.md");
  const provenancePath = path.join(skillDir, provenanceRel);
  const minimalProvenance = {
    schemaVersion: LEARN_CONTRACT_VERSION,
    demoId: session.id,
    draftVersion: draft.version,
    sourceKind: session.sourceKind,
    approvedAt: session.approval.approvedAt,
    requiresVideoReprocessing: false,
    steps: draft.steps.map((s) => ({
      stepId: s.id,
      order: s.order,
      action: s.action,
      momentId: s.provenance.momentId,
      elapsedMs: s.provenance.elapsedMs,
      sourceKind: s.provenance.sourceKind,
    })),
  };

  await fs.promises.mkdir(path.dirname(provenancePath), { recursive: true, mode: 0o755 });
  await writeFileAtomic(skillMdPath, skillMd);
  await writeFileAtomic(provenancePath, `${JSON.stringify(minimalProvenance, null, 2)}\n`);

  return {
    skillDir,
    skillMdPath,
    provenancePath,
    skillName: draft.skillName,
    draftVersion: draft.version,
    draftHash: currentHash,
    auditOk: true,
  };
}

export function toLearnContractSnapshot(
  session: LearnSessionRecord,
  env: EnvLike = process.env,
): LearnContractSnapshot {
  const dir = learnDemoDir(session.id, env);
  const draft = getActiveDraft(session);
  return {
    schemaVersion: LEARN_CONTRACT_VERSION,
    standalone: true,
    consumerRefs: ["#139", "#190"],
    demoId: session.id,
    status: session.status,
    sourceKind: session.sourceKind,
    ...(session.sourceSessionId === undefined ? {} : { sourceSessionId: session.sourceSessionId }),
    selectedTarget: session.selectedTarget,
    indicator: session.indicator,
    privacy: session.privacy,
    momentCount: session.moments.length,
    currentVersion: session.currentVersion,
    versionCount: session.versions.length,
    approved: session.status === "approved" && session.approval !== undefined,
    ...(session.approval === undefined ? {} : { approval: session.approval }),
    ...(draft === undefined ? {} : { draft }),
    ...(draft === undefined ? {} : { previewHtmlPath: path.join(dir, PREVIEW_HTML_FILE) }),
    ...(draft === undefined ? {} : { draftSkillPath: path.join(dir, DRAFT_SKILL_FILE) }),
  };
}
