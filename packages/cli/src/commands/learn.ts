import fs from "node:fs";
import path from "node:path";
import {
  approveLearnDraft,
  cancelLearnSession,
  createLearnSession,
  editLearnDraft,
  exportLearnSkill,
  finishLearnSession,
  getActiveDraft,
  importLocalVideoForLearn,
  listLearnSessions,
  pauseLearnSession,
  renderPortableSkillMarkdown,
  requireLearnSession,
  resumeLearnSession,
  startRedemonstration,
  toLearnContractSnapshot,
  undoLearnDraft,
  type LearnEditPatch,
  type LearnSourceKind,
} from "@pickforge/lab-core";
import {
  applyPortableSkillInBrowser,
  listLearnBrowserTabs,
} from "@pickforge/lab-browser";
import {
  captureDesktopLearnMoment,
  listLearnDesktopWindows,
} from "@pickforge/lab-desktop-linux";
import { runReported, type BaseCliOptions } from "./shared.js";

function parseKeyValuePairs(entries: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of entries ?? []) {
    const idx = raw.indexOf("=");
    if (idx <= 0) throw new Error(`Expected key=value pair, got "${raw}"`);
    out[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
  return out;
}

export async function runLearnTabs(opts: BaseCliOptions & { session: string }): Promise<number> {
  return runReported(opts, async () => {
    const tabs = await listLearnBrowserTabs(opts.session);
    return {
      data: { sessionId: opts.session, tabs },
      lines:
        tabs.length === 0
          ? ["Nenhuma aba aberta na sessão."]
          : tabs.map((t) => `${t.targetId}  ${t.title || "(sem título)"}  ${t.url}`),
    };
  });
}

export async function runLearnWindows(opts: BaseCliOptions & { session: string }): Promise<number> {
  return runReported(opts, async () => {
    const windows = await listLearnDesktopWindows(opts.session);
    return {
      data: { sessionId: opts.session, windows },
      lines:
        windows.length === 0
          ? ["Nenhuma janela encontrada na sessão desktop."]
          : windows.map((w) => `${w.id}  ${w.title || "(sem título)"}  ${w.width}x${w.height}`),
    };
  });
}

export async function runLearnCaptureWindow(
  demoId: string,
  opts: BaseCliOptions & { session: string; window?: string },
): Promise<number> {
  return runReported(opts, async () => {
    const captured = await captureDesktopLearnMoment({
      demoId,
      sessionId: opts.session,
      windowId: opts.window,
    });
    const snap = toLearnContractSnapshot(captured.session);
    return {
      data: {
        ...snap,
        windowTitle: captured.windowTitle,
        ocrAvailable: captured.ocrAvailable,
        sensitiveBlocked: captured.sensitiveBlocked,
      },
      lines: [
        `Momento capturado (${captured.windowTitle}): momentos=${snap.momentCount}, bloqueado=${captured.sensitiveBlocked}`,
      ],
    };
  });
}

export async function runLearnStart(
  opts: BaseCliOptions & {
    source?: LearnSourceKind;
    session?: string;
    target?: string;
    title?: string;
    url?: string;
    goal?: string;
    redemo?: string;
  },
): Promise<number> {
  return runReported(opts, async () => {
    const sourceKind: LearnSourceKind = opts.source ?? "desktop-window";
    if (sourceKind === "local-video") {
      throw new Error("Use `learn import-video <arquivo>` para vídeo local.");
    }
    if (sourceKind === "browser-tab") {
      throw new Error(
        "Demonstração ao vivo de aba do navegador exige observador ativo no Brontes Viewer: execute `brontes-lab watch --session <id> --web` e clique em Aprender.",
      );
    }
    if (!opts.session || !opts.target) {
      throw new Error("Informe --session <id> e --target <windowId> para iniciar demonstração de janela desktop.");
    }
    const selectedTarget = {
      kind: sourceKind,
      targetId: opts.target,
      ...(opts.title ? { title: opts.title } : {}),
    };
    const record = opts.redemo
      ? await startRedemonstration(opts.redemo, { selectedTarget, goalHint: opts.goal })
      : await createLearnSession({
          sourceKind,
          sourceSessionId: opts.session,
          selectedTarget,
          goalHint: opts.goal,
        });
    const snap = toLearnContractSnapshot(record);
    return {
      data: snap as unknown as Record<string, unknown>,
      lines: [
        `Demonstração iniciada: ${snap.demoId}`,
        `Indicador: ${snap.indicator.label}`,
        `Privacidade: sem monitoramento passivo, sem teclas brutas, sem clipboard, sem microfone`,
      ],
    };
  });
}

export async function runLearnControl(
  demoId: string,
  action: "pause" | "resume" | "finish" | "cancel",
  opts: BaseCliOptions & { title?: string; goal?: string },
): Promise<number> {
  return runReported(opts, async () => {
    const record =
      action === "pause"
        ? await pauseLearnSession(demoId)
        : action === "resume"
          ? await resumeLearnSession(demoId)
          : action === "finish"
            ? await finishLearnSession(demoId, { title: opts.title, goalHint: opts.goal })
            : await cancelLearnSession(demoId);
    const snap = toLearnContractSnapshot(record);
    return {
      data: snap as unknown as Record<string, unknown>,
      lines: [
        `Demo ${snap.demoId}: ${snap.status} (v${snap.currentVersion})`,
        ...(snap.previewHtmlPath ? [`Prévia HTML: ${snap.previewHtmlPath}`] : []),
      ],
    };
  });
}

export async function runLearnImportVideo(
  videoPath: string,
  opts: BaseCliOptions & { title?: string; goal?: string; maxFrames?: string },
): Promise<number> {
  return runReported(opts, async () => {
    const maxFrames = opts.maxFrames === undefined ? undefined : Number(opts.maxFrames);
    const result = await importLocalVideoForLearn({
      videoPath,
      title: opts.title,
      goalHint: opts.goal,
      maxFrames,
    });
    const snap = toLearnContractSnapshot(result.session);
    return {
      data: {
        ...snap,
        probe: result.probe,
        extractedFrames: result.extractedFrames,
        blockedFrames: result.blockedFrames,
        ocrAvailable: result.ocrAvailable,
      },
      lines: [
        `Vídeo importado localmente: ${snap.demoId} (${result.extractedFrames} quadros, ${result.blockedFrames} bloqueados)`,
        `OCR local: ${result.ocrAvailable ? "disponível" : "indisponível"}`,
        `Prévia HTML: ${snap.previewHtmlPath ?? "n/d"}`,
      ],
    };
  });
}

export async function runLearnStatus(demoId: string | undefined, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    if (demoId !== undefined) {
      const record = await requireLearnSession(demoId);
      const snap = toLearnContractSnapshot(record);
      return {
        data: snap as unknown as Record<string, unknown>,
        lines: [
          `${snap.demoId}  ${snap.status}  ${snap.sourceKind}  v${snap.currentVersion}  approved=${snap.approved}`,
        ],
      };
    }
    const sessions = await listLearnSessions();
    const snaps = sessions.map((s) => toLearnContractSnapshot(s));
    return {
      data: { sessions: snaps },
      lines:
        snaps.length === 0
          ? ["Nenhuma demonstração registrada."]
          : snaps.map((s) => `${s.demoId}  ${s.status}  ${s.sourceKind}  v${s.currentVersion}  approved=${s.approved}`),
    };
  });
}

export async function runLearnPreview(demoId: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const record = await requireLearnSession(demoId);
    const draft = getActiveDraft(record);
    if (draft === undefined) {
      throw new Error(`Demonstração ${demoId} ainda não possui rascunho; encerre a gravação primeiro.`);
    }
    const skillMarkdown = renderPortableSkillMarkdown(record, draft);
    const snap = toLearnContractSnapshot(record);
    return {
      data: { ...snap, skillMarkdown },
      lines: [
        `Versão: ${snap.currentVersion}  Hash: ${snap.draftHash ?? "n/d"}`,
        `Prévia HTML: ${snap.previewHtmlPath ?? "n/d"}`,
        `Rascunho SKILL.md: ${snap.draftSkillPath ?? "n/d"}`,
        "",
        skillMarkdown,
      ],
    };
  });
}

export async function runLearnEdit(
  demoId: string,
  opts: BaseCliOptions & {
    title?: string;
    intent?: string;
    trigger?: string;
    stepDesc?: string[];
    stepRemove?: string[];
    paramConstant?: string[];
    paramFixed?: string[];
    resolveDoubt?: string[];
    addSuccess?: string[];
    summary?: string;
  },
): Promise<number> {
  return runReported(opts, async () => {
    const stepMap = parseKeyValuePairs(opts.stepDesc);
    const paramMap = parseKeyValuePairs(opts.paramConstant);
    const fixedMap = parseKeyValuePairs(opts.paramFixed);
    const doubtMap = parseKeyValuePairs(opts.resolveDoubt);
    const paramNames = new Set([...Object.keys(paramMap), ...Object.keys(fixedMap)]);
    const parameterUpdates = [...paramNames].map((name) => ({
      name,
      ...(name in paramMap ? { constant: paramMap[name]!.toLowerCase() === "true" } : {}),
      ...(name in fixedMap ? { fixedValue: fixedMap[name]! } : {}),
    }));
    const patch: LearnEditPatch = {
      title: opts.title,
      intent: opts.intent,
      trigger: opts.trigger,
      summary: opts.summary,
      removeStepIds: opts.stepRemove,
      addSuccessCriteria: opts.addSuccess,
      stepUpdates: Object.entries(stepMap).map(([id, description]) => ({ id, description })),
      parameterUpdates,
      doubtResolutions: Object.entries(doubtMap).map(([id, resolution]) => ({ id, resolution })),
    };
    const record = await editLearnDraft(demoId, patch);
    const snap = toLearnContractSnapshot(record);
    return {
      data: snap as unknown as Record<string, unknown>,
      lines: [`Rascunho ${snap.demoId} atualizado para v${snap.currentVersion} (aguardando aprovação do dono).`],
    };
  });
}

export async function runLearnUndo(demoId: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const record = await undoLearnDraft(demoId);
    const snap = toLearnContractSnapshot(record);
    return {
      data: snap as unknown as Record<string, unknown>,
      lines: [`Desfeito: ${snap.demoId} voltou para v${snap.currentVersion}.`],
    };
  });
}

export async function runLearnApprove(
  demoId: string,
  opts: BaseCliOptions & { note?: string; expectedVersion?: string; expectedHash?: string },
): Promise<number> {
  return runReported(opts, async () => {
    if (!opts.expectedVersion || !opts.expectedHash) {
      throw new Error(
        "Aprovação via CLI exige --expected-version <n> e --expected-hash <sha256> obtidos em `brontes-lab learn preview <demoId>`.",
      );
    }
    const expectedVersion = Number(opts.expectedVersion);
    const record = await approveLearnDraft(demoId, {
      ownerNote: opts.note,
      expectedVersion,
      expectedDraftHash: opts.expectedHash,
    });
    const snap = toLearnContractSnapshot(record);
    return {
      data: snap as unknown as Record<string, unknown>,
      lines: [`Aprovado pelo dono: ${snap.demoId} v${snap.currentVersion} (${snap.approval?.draftHash.slice(0, 12)})`],
    };
  });
}

export async function runLearnExport(
  demoId: string,
  opts: BaseCliOptions & { out: string },
): Promise<number> {
  return runReported(opts, async () => {
    const exported = await exportLearnSkill(demoId, opts.out);
    return {
      data: { ...exported },
      lines: [
        `Skill portátil exportada: ${exported.skillMdPath}`,
        `Proveniência mínima: ${exported.provenancePath}`,
      ],
    };
  });
}

export async function runLearnApply(
  skillPath: string,
  opts: BaseCliOptions & { session: string; target?: string; url?: string; input?: string[] },
): Promise<number> {
  return runReported(opts, async () => {
    const resolved = path.resolve(skillPath);
    const file = (await fs.promises.stat(resolved)).isDirectory()
      ? path.join(resolved, "SKILL.md")
      : resolved;
    const skillMarkdown = await fs.promises.readFile(file, "utf8");
    const inputs = parseKeyValuePairs(opts.input);
    const result = await applyPortableSkillInBrowser({
      sessionId: opts.session,
      targetId: opts.target,
      url: opts.url,
      skillMarkdown,
      inputs,
    });
    return {
      data: { ...result },
      lines: result.ok
        ? [`Skill "${result.skillName}" aplicada e validada.`, `Resultado: ${result.observedOutcome}`]
        : [`Recusado (${result.errorCode}): ${result.error}`],
      errors: result.ok ? [] : [`${result.errorCode}: ${result.error}`],
    };
  });
}
