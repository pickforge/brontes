/**
 * Versioned data contract for Brontes Learn by Demonstration (`brontes.learn.v1`).
 * Owned by Brontes, independent of any external UI client or LLM model.
 * External screen cards and skill libraries consume this contract optionally.
 */

export const LEARN_CONTRACT_VERSION = "brontes.learn.v1" as const;

export type LearnSourceKind = "browser-tab" | "desktop-window" | "local-video";

export type LearnSessionStatus =
  | "recording"
  | "paused"
  | "review"
  | "approved"
  | "cancelled"
  | "blocked";

export type LearnMomentKind =
  | "navigate"
  | "click"
  | "fill"
  | "select"
  | "toggle"
  | "submit"
  | "verify"
  | "video-keyframe"
  | "sensitive-blocked"
  | "untrusted-sanitized";

export interface LearnSemanticTarget {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  landmark?: string;
  fieldType?: string;
  semanticSelector?: string;
  options?: string[];
}

export interface LearnMoment {
  id: string;
  index: number;
  timestampMs: number;
  elapsedMs: number;
  sourceKind: LearnSourceKind;
  kind: LearnMomentKind;
  url?: string;
  pageTitle?: string;
  windowTitle?: string;
  target?: LearnSemanticTarget;
  /** Redacted, synthetic-only sample value used to infer variable parameters. */
  valueSample?: string;
  isVariableCandidate?: boolean;
  outcomeHint?: string;
  framePath?: string;
  ocrExcerpt?: string;
  blockedReason?: string;
  securityNotes: string[];
}

export interface RawLearnMomentInput {
  timestampMs?: number;
  elapsedMs?: number;
  sourceKind?: LearnSourceKind;
  kind: LearnMomentKind;
  url?: string;
  pageTitle?: string;
  windowTitle?: string;
  target?: LearnSemanticTarget & { autocomplete?: string };
  valueSample?: string;
  isVariableCandidate?: boolean;
  outcomeHint?: string;
  framePath?: string;
  ocrExcerpt?: string;
  blockedReason?: string;
}

export interface LearnParameter {
  name: string;
  label: string;
  kind: "text" | "choice" | "boolean" | "number" | "date";
  required: boolean;
  example?: string;
  fixedValue?: string;
  allowedValues?: string[];
  sourceStepId: string;
  constant: boolean;
}

export interface LearnStepProvenance {
  momentId: string;
  timestampMs: number;
  elapsedMs: number;
  sourceKind: LearnSourceKind;
  url?: string;
  framePath?: string;
  evidenceExcerpt: string;
}

export type LearnStepAction =
  | "navigate"
  | "fill"
  | "select"
  | "toggle"
  | "click"
  | "verify"
  | "checkpoint";

export interface LearnStep {
  id: string;
  order: number;
  action: LearnStepAction;
  description: string;
  target: LearnSemanticTarget;
  parameterRef?: string;
  fixedValue?: string;
  expectedOutcome?: string;
  requiresConfirmation: boolean;
  sensitive: boolean;
  provenance: LearnStepProvenance;
}

export interface LearnExceptionRule {
  id: string;
  condition: string;
  action: "refuse" | "ask-owner";
  reason: string;
}

export interface LearnDoubt {
  id: string;
  stepId?: string;
  question: string;
  suggestedDefault?: string;
  blocking: boolean;
  resolved: boolean;
  resolution?: string;
}

export interface LearnSecurityAuditIssue {
  code: string;
  severity: "error" | "warning";
  message: string;
}

export interface LearnSecurityAudit {
  ok: boolean;
  checkedAt: string;
  issues: LearnSecurityAuditIssue[];
}

export interface LearnDraftVersion {
  version: number;
  createdAt: string;
  summary: string;
  author: "extractor" | "owner-edit" | "redemo" | "undo";
  title: string;
  skillName: string;
  intent: string;
  trigger: string;
  dependencies: string[];
  steps: LearnStep[];
  parameters: LearnParameter[];
  successCriteria: string[];
  exceptions: LearnExceptionRule[];
  doubts: LearnDoubt[];
  securityAudit: LearnSecurityAudit;
}

export interface LearnApprovalRecord {
  approvedAt: string;
  approvedVersion: number;
  draftHash: string;
  ownerNote?: string;
}

export interface LearnSelectedTarget {
  kind: LearnSourceKind;
  targetId?: string;
  title?: string;
  url?: string;
  windowId?: string;
  videoPath?: string;
}

export interface LearnPrivacyInvariants {
  passiveMonitoring: false;
  rawKeystrokes: false;
  clipboard: false;
  microphone: false;
  loginAndSecretsBlocked: true;
  videoTransmitted: false;
}

export interface LearnIndicatorState {
  active: boolean;
  paused: boolean;
  label: string;
}

export interface LearnSessionRecord {
  schemaVersion: typeof LEARN_CONTRACT_VERSION;
  id: string;
  createdAt: string;
  updatedAt: string;
  status: LearnSessionStatus;
  sourceKind: LearnSourceKind;
  sourceSessionId?: string;
  projectDir?: string;
  goalHint?: string;
  selectedTarget: LearnSelectedTarget;
  privacy: LearnPrivacyInvariants;
  indicator: LearnIndicatorState;
  startedAt: string;
  pausedAt?: string;
  finishedAt?: string;
  moments: LearnMoment[];
  currentVersion: number;
  versions: LearnDraftVersion[];
  approval?: LearnApprovalRecord;
  consumerContract: {
    screenCard: "brontes.learn.v1/screen-card";
    skillLibrary: "brontes.learn.v1/skill-library";
    standalone: true;
  };
}

export interface LearnEditPatch {
  title?: string;
  skillName?: string;
  intent?: string;
  trigger?: string;
  stepUpdates?: Array<{
    id: string;
    description?: string;
    expectedOutcome?: string;
    requiresConfirmation?: boolean;
  }>;
  removeStepIds?: string[];
  reorderStepIds?: string[];
  parameterUpdates?: Array<{
    name: string;
    constant?: boolean;
    required?: boolean;
    label?: string;
    example?: string;
    fixedValue?: string;
  }>;
  doubtResolutions?: Array<{
    id: string;
    resolution: string;
  }>;
  successCriteria?: string[];
  addSuccessCriteria?: string[];
  addExceptions?: Array<{
    condition: string;
    action: "refuse" | "ask-owner";
    reason: string;
  }>;
  summary?: string;
}

export interface LearnContractSnapshot {
  schemaVersion: typeof LEARN_CONTRACT_VERSION;
  standalone: true;
  consumerSurfaces: ["screen-card", "skill-library"];
  demoId: string;
  status: LearnSessionStatus;
  sourceKind: LearnSourceKind;
  sourceSessionId?: string;
  projectDir?: string;
  selectedTarget: LearnSelectedTarget;
  indicator: LearnIndicatorState;
  privacy: LearnPrivacyInvariants;
  momentCount: number;
  currentVersion: number;
  versionCount: number;
  draftHash?: string;
  approved: boolean;
  approval?: LearnApprovalRecord;
  draft?: LearnDraftVersion;
  previewHtmlPath?: string;
  draftSkillPath?: string;
}

export const DEFAULT_PRIVACY_INVARIANTS: LearnPrivacyInvariants = {
  passiveMonitoring: false,
  rawKeystrokes: false,
  clipboard: false,
  microphone: false,
  loginAndSecretsBlocked: true,
  videoTransmitted: false,
};
