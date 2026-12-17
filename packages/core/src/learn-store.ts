import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sanitizeUrlForEvidence } from "./evidence-sanitize.js";
import { identityIsAlive, readProcessStartTicks } from "./proc.js";
import {
  isPathConfined,
  listDirSafe,
  pickforgeHome,
  writeFileAtomic,
  type EnvLike,
} from "./paths.js";
import { canonicalProjectPath } from "./storage.js";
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
const LOCK_FILE = ".learn.lock";
const LOCK_DEADLINE_MS = 5_000;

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

export function computeLearnDraftHash(
  session: Pick<LearnSessionRecord, "id" | "sourceKind">,
  draft: LearnDraftVersion,
): string {
  const md = renderPortableSkillMarkdown(
    { id: session.id, sourceKind: session.sourceKind, approval: undefined },
    draft,
  );
  return crypto.createHash("sha256").update(md, "utf8").digest("hex");
}

function sanitizeSelectedTarget(raw: LearnSelectedTarget): LearnSelectedTarget {
  const out: LearnSelectedTarget = { kind: raw.kind };
  if (raw.targetId) out.targetId = sanitizeUntrustedText(raw.targetId, 128).text;
  if (raw.windowId) out.windowId = sanitizeUntrustedText(raw.windowId, 128).text;
  if (raw.title) out.title = sanitizeUntrustedText(raw.title, 120).text;
  if (raw.url) out.url = sanitizeUrlForEvidence(raw.url);
  if (raw.videoPath) out.videoPath = sanitizeUntrustedText(path.basename(raw.videoPath), 120).text;
  return out;
}

/** Remove a regular file or directory strictly inside `root` without following symlinks (A14). */
async function removeConfinedEntry(root: string, target: string): Promise<void> {
  const parent = path.dirname(target);
  if (!(await isPathConfined(root, parent))) return;
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (!(await isPathConfined(root, target))) return;
    await fs.promises.rm(target, { recursive: true, force: true });
    return;
  }
  await fs.promises.unlink(target);
}

async function isClaimFileStale(filePath: string): Promise<boolean> {
  const existing = await fs.promises.readFile(filePath, "utf8").catch(() => undefined);
  if (existing === undefined) return false;
  try {
    const parsed = JSON.parse(existing) as { pid?: number; startTicks?: number };
    return parsed.pid !== undefined && !identityIsAlive(parsed.pid, parsed.startTicks);
  } catch {
    return false;
  }
}

async function tryRemoveStaleLock(dir: string, lockPath: string): Promise<boolean> {
  if (!(await isClaimFileStale(lockPath))) return false;
  // Serialize stale-lock reaping with a dedicated wx guard so two contenders can never unlink a fresh live lock (A15).
  const reapPath = path.join(dir, `${LOCK_FILE}.reap`);
  const reapClaim = JSON.stringify({ pid: process.pid, startTicks: readProcessStartTicks(process.pid) });
  try {
    await fs.promises.writeFile(reapPath, reapClaim, { flag: "wx", encoding: "utf8", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && (await isClaimFileStale(reapPath))) {
      await fs.promises.rm(reapPath, { force: true });
    }
    return false;
  }
  try {
    if (!(await isClaimFileStale(lockPath))) return false;
    await fs.promises.unlink(lockPath).catch(() => {});
    return true;
  } finally {
    await fs.promises.rm(reapPath, { force: true });
  }
}

async function acquireDemoLock(dir: string): Promise<string> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, LOCK_FILE);
  const nonce = crypto.randomBytes(6).toString("hex");
  const claim = JSON.stringify({
    pid: process.pid,
    startTicks: readProcessStartTicks(process.pid),
    nonce,
  });
  const tmpPath = path.join(dir, `${LOCK_FILE}.tmp-${process.pid}-${nonce}`);
  await fs.promises.writeFile(tmpPath, claim, { encoding: "utf8", mode: 0o600 });
  const deadline = Date.now() + LOCK_DEADLINE_MS;
  try {
    while (Date.now() < deadline) {
      try {
        // Atomic link publishes the complete claim with zero empty-file race window (A15).
        await fs.promises.link(tmpPath, lockPath);
        return claim;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await tryRemoveStaleLock(dir, lockPath)) continue;
        await delay(15);
      }
    }
    throw new Error(`Timed out acquiring learn lock in ${dir}`);
  } finally {
    await fs.promises.rm(tmpPath, { force: true });
  }
}

/** Serialize read-modify-write mutations per demonstration across processes (A15/O20). */
async function withLearnDemoLock<T>(
  demoId: string,
  env: EnvLike,
  fn: () => Promise<T>,
): Promise<T> {
  const dir = learnDemoDir(demoId, env);
  const claim = await acquireDemoLock(dir);
  const lockPath = path.join(dir, LOCK_FILE);
  try {
    return await fn();
  } finally {
    const current = await fs.promises.readFile(lockPath, "utf8").catch(() => undefined);
    if (current === claim) await fs.promises.rm(lockPath, { force: true });
  }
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
  projectDir?: string;
  selectedTarget: LearnSelectedTarget;
  goalHint?: string;
}

export async function createLearnSession(
  input: CreateLearnSessionInput,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  const id = input.id ?? generateDemoId();
  assertValidLearnDemoId(id);
  const sanitizedTarget = sanitizeSelectedTarget(input.selectedTarget);
  const canonicalProject = input.projectDir ? await canonicalProjectPath(input.projectDir) : undefined;
  return withLearnDemoLock(id, env, async () => {
    const now = new Date().toISOString();
    const labelTarget = sanitizedTarget.title ?? sanitizedTarget.url ?? input.sourceKind;
    const session: LearnSessionRecord = {
      schemaVersion: LEARN_CONTRACT_VERSION,
      id,
      createdAt: now,
      updatedAt: now,
      status: "recording",
      sourceKind: input.sourceKind,
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      ...(canonicalProject === undefined ? {} : { projectDir: canonicalProject }),
      ...(input.goalHint ? { goalHint: sanitizeUntrustedText(input.goalHint, 240).text } : {}),
      selectedTarget: sanitizedTarget,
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
      consumerContract: {
        screenCard: "brontes.learn.v1/screen-card",
        skillLibrary: "brontes.learn.v1/skill-library",
        standalone: true,
      },
    };
    await saveSession(session, env);
    return session;
  });
}

export async function pauseLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    if (session.status !== "recording") {
      throw new Error(`Cannot pause demonstration ${demoId} in state "${session.status}"`);
    }
    session.status = "paused";
    session.pausedAt = new Date().toISOString();
    session.indicator = { ...session.indicator, active: true, paused: true, label: "Aprender pausado" };
    await saveSession(session, env);
    return session;
  });
}

export async function resumeLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    if (session.status !== "paused") {
      throw new Error(`Cannot resume demonstration ${demoId} in state "${session.status}"`);
    }
    session.status = "recording";
    delete session.pausedAt;
    session.indicator = { ...session.indicator, active: true, paused: false, label: "Aprendendo (ativo)" };
    await saveSession(session, env);
    return session;
  });
}

export async function appendLearnMoment(
  demoId: string,
  raw: RawLearnMomentInput,
  env: EnvLike = process.env,
): Promise<{ accepted: boolean; session: LearnSessionRecord }> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    if (session.status !== "recording") {
      return { accepted: false, session };
    }
    const startedMs = Date.parse(session.startedAt) || Date.now();
    const moment = sanitizeMoment(raw, session.moments.length, session.sourceKind, startedMs);
    session.moments.push(moment);
    await saveSession(session, env);
    return { accepted: true, session };
  });
}

export async function finishLearnSession(
  demoId: string,
  opts: { title?: string; goalHint?: string; author?: LearnDraftVersion["author"]; summary?: string } = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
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
  });
}

export async function cancelLearnSession(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    const root = learnRootDir(env);
    const dir = learnDemoDir(demoId, env);
    await removeConfinedEntry(root, path.join(dir, "frames"));
    session.moments = [];

    // Preserve prior reviewed versions if cancelling an in-progress re-demo (O11/N4).
    if (session.versions.length > 0) {
      session.status = "review";
      delete session.approval;
      session.indicator = { active: false, paused: false, label: "Re-demonstração cancelada (versão anterior mantida)" };
      await saveSession(session, env);
      return session;
    }

    await removeConfinedEntry(root, path.join(dir, DRAFT_SKILL_FILE));
    await removeConfinedEntry(root, path.join(dir, PREVIEW_HTML_FILE));
    session.status = "cancelled";
    delete session.approval;
    session.indicator = { active: false, paused: false, label: "Demonstração cancelada" };
    await saveSession(session, env);
    return session;
  });
}

export async function startRedemonstration(
  demoId: string,
  opts: { selectedTarget?: LearnSelectedTarget; goalHint?: string } = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    if (opts.selectedTarget !== undefined) session.selectedTarget = sanitizeSelectedTarget(opts.selectedTarget);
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
  });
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
    draft.parameters = draft.parameters.filter((p) => !removeSet.has(p.sourceStepId));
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
    if (upd.example !== undefined) param.example = sanitizeUntrustedText(upd.example, 80).text;
    if (upd.fixedValue !== undefined) param.fixedValue = sanitizeUntrustedText(upd.fixedValue, 120).text;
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
  if (patch.successCriteria !== undefined) {
    draft.successCriteria = patch.successCriteria
      .map((item) => sanitizeUntrustedText(item, 240).text)
      .filter(Boolean);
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
  return withLearnDemoLock(demoId, env, async () => {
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
  });
}

export async function undoLearnDraft(
  demoId: string,
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    if (session.versions.length < 2) {
      throw new Error(`Demonstration ${demoId} has no earlier version to undo`);
    }
    const currentIdx = session.versions.findIndex((v) => v.version === session.currentVersion);
    if (currentIdx <= 0) {
      throw new Error(`Demonstration ${demoId} is already at the first version`);
    }
    session.currentVersion = session.versions[currentIdx - 1]!.version;
    session.status = "review";
    delete session.approval;
    await saveSession(session, env);
    return session;
  });
}

export interface ApproveLearnDraftOptions {
  ownerNote?: string;
  expectedVersion?: number;
  expectedDraftHash?: string;
}

export async function approveLearnDraft(
  demoId: string,
  opts: ApproveLearnDraftOptions = {},
  env: EnvLike = process.env,
): Promise<LearnSessionRecord> {
  return withLearnDemoLock(demoId, env, async () => {
    const session = await requireLearnSession(demoId, env);
    const draft = getActiveDraft(session);
    if (draft === undefined) {
      throw new Error(`Demonstration ${demoId} has no draft version to approve`);
    }
    const currentHash = computeLearnDraftHash(session, draft);
    if (opts.expectedVersion !== undefined && draft.version !== opts.expectedVersion) {
      throw new Error(`Stale draft version: expected v${opts.expectedVersion}, current is v${draft.version}`);
    }
    if (opts.expectedDraftHash !== undefined && currentHash !== opts.expectedDraftHash) {
      throw new Error("Stale draft hash: preview changed before approval; re-review first");
    }
    const missingFixed = draft.parameters.find((p) => p.constant && !p.fixedValue?.trim());
    if (missingFixed !== undefined) {
      throw new Error(`Constant parameter "${missingFixed.name}" requires an explicit reviewed fixedValue before approval`);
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
      draftHash: currentHash,
      ...(opts.ownerNote ? { ownerNote: sanitizeUntrustedText(opts.ownerNote, 200).text } : {}),
    };
    session.status = "approved";
    session.indicator = { active: false, paused: false, label: "Aprovado pelo dono" };
    await saveSession(session, env);
    return session;
  });
}

async function resolveRealTargetPath(targetDir: string): Promise<string> {
  let current = path.resolve(targetDir);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await fs.promises.realpath(current);
      return path.join(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetDir);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function isProtectedGlobalProfileDir(targetDir: string, env: EnvLike): Promise<boolean> {
  const home = env.HOME && env.HOME !== "" ? env.HOME : os.homedir();
  const realHome = await fs.promises.realpath(home).catch(() => path.resolve(home));
  const resolved = await resolveRealTargetPath(targetDir);
  const protectedNames = [
    ".agents", ".claude", ".codex", ".hermes", ".gemini", ".cursor",
    ".opencode", ".copilot", ".config", ".local", ".ssh", ".gnupg",
  ];
  return protectedNames.some((dirName) => {
    const root = path.join(realHome, dirName);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`);
  });
}

async function assertReplaceableSkillDir(skillDir: string, expectedDemoId: string): Promise<boolean> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(skillDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to overwrite non-skill target "${skillDir}"`);
  }
  const refsDir = path.join(skillDir, "references");
  const provPath = path.join(refsDir, "provenance.json");
  try {
    // Reject symlinked references/ directory before inspecting provenance.json (A13).
    const refsStat = await fs.promises.lstat(refsDir);
    if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) {
      throw new Error(`Refusing to overwrite directory "${skillDir}": references is not a real directory`);
    }
    const provStat = await fs.promises.lstat(provPath);
    if (provStat.isSymbolicLink() || !provStat.isFile()) {
      throw new Error(`Refusing to overwrite directory "${skillDir}": provenance.json is not a regular file`);
    }
    const parsed = JSON.parse(await fs.promises.readFile(provPath, "utf8")) as {
      schemaVersion?: unknown;
      demoId?: unknown;
    };
    if (parsed.schemaVersion !== LEARN_CONTRACT_VERSION || parsed.demoId !== expectedDemoId) {
      throw new Error(`Refusing to overwrite existing directory "${skillDir}" not owned by demonstration ${expectedDemoId}`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Refusing to overwrite unrelated existing directory "${skillDir}"`);
    }
    throw error;
  }
}

async function swapStagedSkillDir(
  outRoot: string,
  skillDir: string,
  stagingDir: string,
  existingOwned: boolean,
): Promise<void> {
  if (!existingOwned) {
    await fs.promises.rename(stagingDir, skillDir);
    return;
  }
  const backupDir = path.join(outRoot, `.${path.basename(skillDir)}.prev-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  await fs.promises.rename(skillDir, backupDir);
  try {
    await fs.promises.rename(stagingDir, skillDir);
  } catch (error) {
    await fs.promises.rename(backupDir, skillDir).catch(() => {});
    throw error;
  }
  await fs.promises.rm(backupDir, { recursive: true, force: true });
}

async function collectRelativeFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in portable skill package: ${rel}`);
    if (entry.isDirectory()) files.push(...(await collectRelativeFiles(full, rel)));
    else files.push(rel);
  }
  return files;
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
 * `references/provenance.json`) via fresh staging dir + full content audit (A13/O17).
 */
export async function exportLearnSkill(
  demoId: string,
  outDir: string,
  env: EnvLike = process.env,
): Promise<ExportLearnSkillResult> {
  const session = await requireLearnSession(demoId, env);
  const draft = getActiveDraft(session);
  if (draft === undefined) throw new Error(`Demonstration ${demoId} has no draft version to export`);
  if (session.status !== "approved" || session.approval === undefined) {
    throw new Error(`Owner approval is required before exporting or activating skill "${draft.skillName}"`);
  }
  const currentHash = computeLearnDraftHash(session, draft);
  if (session.approval.approvedVersion !== draft.version || session.approval.draftHash !== currentHash) {
    throw new Error("Draft changed after approval; review and approve again before export");
  }
  if (await isProtectedGlobalProfileDir(outDir, env)) {
    throw new Error(
      `Refusing to export into global user profile directory "${outDir}"; export to a workspace or disposable directory instead`,
    );
  }

  const outRoot = await resolveRealTargetPath(outDir);
  await fs.promises.mkdir(outRoot, { recursive: true, mode: 0o755 });
  const skillDir = path.resolve(outRoot, draft.skillName);
  if (!(await isPathConfined(outRoot, skillDir))) {
    throw new Error(`Refusing unsafe export destination "${skillDir}" outside "${outRoot}"`);
  }

  const skillMd = renderPortableSkillMarkdown(session, draft);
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

  const existingOwned = await assertReplaceableSkillDir(skillDir, session.id);

  // Stage in a fresh confined sibling directory, audit every file, then swap cleanly without data loss (A13/N1).
  const stagingDir = path.join(outRoot, `.${draft.skillName}.stage-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    await fs.promises.mkdir(path.join(stagingDir, "references"), { recursive: true, mode: 0o755 });
    await writeFileAtomic(path.join(stagingDir, "SKILL.md"), skillMd);
    await writeFileAtomic(path.join(stagingDir, "references", "provenance.json"), `${JSON.stringify(minimalProvenance, null, 2)}\n`);
    const actualFiles = await collectRelativeFiles(stagingDir);
    const audit = auditSkillMarkdown(skillMd, actualFiles);
    if (!audit.ok) {
      throw new Error(`Portable skill audit failed: ${audit.issues.map((i) => i.code).join(", ")}`);
    }
    await swapStagedSkillDir(outRoot, skillDir, stagingDir, existingOwned);
  } catch (error) {
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
    throw error;
  }

  return {
    skillDir,
    skillMdPath: path.join(skillDir, "SKILL.md"),
    provenancePath: path.join(skillDir, "references", "provenance.json"),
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
  const draftHash = draft === undefined ? undefined : computeLearnDraftHash(session, draft);
  return {
    schemaVersion: LEARN_CONTRACT_VERSION,
    standalone: true,
    consumerSurfaces: ["screen-card", "skill-library"],
    demoId: session.id,
    status: session.status,
    sourceKind: session.sourceKind,
    ...(session.sourceSessionId === undefined ? {} : { sourceSessionId: session.sourceSessionId }),
    ...(session.projectDir === undefined ? {} : { projectDir: session.projectDir }),
    selectedTarget: session.selectedTarget,
    indicator: session.indicator,
    privacy: session.privacy,
    momentCount: session.moments.length,
    currentVersion: session.currentVersion,
    versionCount: session.versions.length,
    ...(draftHash === undefined ? {} : { draftHash }),
    approved: session.status === "approved" && session.approval !== undefined,
    ...(session.approval === undefined ? {} : { approval: session.approval }),
    ...(draft === undefined ? {} : { draft }),
    ...(draft === undefined ? {} : { previewHtmlPath: path.join(dir, PREVIEW_HTML_FILE) }),
    ...(draft === undefined ? {} : { draftSkillPath: path.join(dir, DRAFT_SKILL_FILE) }),
  };
}
