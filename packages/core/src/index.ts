export {
  contrastRatio,
  DEFAULT_UNSLOP_MATRIX,
  detectDeadControl,
  evaluateUnslopSnapshot,
  measureContrastFromRgba,
  relativeLuminance,
  type DesignTokenPalette,
  type LosslessRgbaFrame,
  type UnslopBounds,
  type UnslopCheckStatus,
  type UnslopCheckSummary,
  type UnslopEvaluationInput,
  type UnslopFinding,
  type UnslopFindingKind,
  type UnslopFramework,
  type UnslopMatrixCell,
  type UnslopNode,
  type UnslopNodeTokens,
  type UnslopReport,
  type UnslopSourceLocation,
} from "./unslop.js";

export {
  parseFlutterRuntimeError,
  parseFlutterSummaryTree,
  type FlutterInspectorNode,
} from "./flutter-vm.js";

export {
  DEFAULT_EXPORT_FRAME_MS,
  exportEvidenceRun,
  exportFrameMilliseconds,
  type EvidenceExportOptions,
  type EvidenceExportResult,
  type EvidenceExportManifest,
  type ExportFrame,
  type ExportVideo,
  type GlyphSource,
} from "./evidence-export.js";

export { readPickforgeEnv, type EnvLike } from "./env-compat.js";
export { runtimeExecArgs } from "./runtime-args.js";
export { decodePng, encodePng, unfilterPngRow, type PngRaster } from "./png-raster.js";
export {
  choosePlace,
  PLACE_TASKS,
  PLACES,
  usePc,
  type ChosenPlace,
  type PcPlace,
  type Place,
  type PlaceTask,
} from "./place.js";
export {
  clearPathLookupCache,
  findOnPath,
  isExecutableFile,
  PATH_CACHE_REVALIDATE_MS,
} from "./path-lookup.js";

export {
  buildSandboxCommand,
  detectSandboxBinaries,
  prepareSandboxResolvConf,
  requireSandboxBinaries,
  resolveSandboxResolvConfTarget,
  SANDBOX_DISPLAY,
  SANDBOX_DNS_FORWARD_ADDR,
  SANDBOX_HOME_DIR,
  SANDBOX_PROXY_PORT,
  SANDBOX_RUNTIME_DIR,
  SANDBOX_WAYLAND_UNAVAILABLE,
  sandboxCwdBind,
  sandboxExecutableBinds,
  sandboxXDisplaySocket,
  type BuildSandboxCommandOptions,
  type SandboxBinaries,
  type SandboxBind,
  type SandboxCommand,
  type SandboxNetworkMode,
  type SandboxResolvConf,
} from "./sandbox.js";

export {
  buildTailscaleUpArgs,
  buildUserspaceTailscaledArgs,
  egressSandboxNetwork,
  formatProxyEgressSpec,
  listTailscaleExitNodes,
  parseEgressCliSpec,
  parseWireGuardConfigSummary,
  readVerifiedPrivateFile,
  readVerifiedWireGuardConfigSummary,
  validateEgressConfig,
  verifyProxyAuthFile,
  type EgressConfig,
  type ParseEgressCliOptions,
  type ProxyEgressConfig,
  type ProxyScheme,
  type TailscaleExitNodeInfo,
  type TailscaleUpOptions,
  type UserspaceTailscaledOptions,
  type WireGuardConfigSummary,
} from "./egress.js";

export {
  buildContainedCommand,
  CONTAINMENT_TOKEN_ENV,
  containmentEnv,
  containmentScopeProblem,
  createContainmentScope,
  destroyContainmentScope,
  ensureContainmentScope,
  listContainedProcesses,
  processCarriesToken,
  readOwnCgroupPath,
  scopeCgroupProblem,
  type ContainedCommand,
  type ContainmentCleanupResult,
  type ContainmentMechanism,
  type ContainmentScope,
  type CreateContainmentScopeOptions,
  type DestroyContainmentOptions,
} from "./containment.js";

export {
  agentsDir,
  ensureDir,
  globalConfigPath,
  isPathConfined,
  isProfileConfined,
  legacyAgentsDirs,
  legacyGlobalConfigPaths,
  legacyPickforgeHomes,
  legacySessionsDirs,
  listDirSafe,
  pickforgeHome,
  projectConfigPath,
  resolveReadablePath,
  runsDir,
  sessionsDir,
  writeFileAtomic,
} from "./paths.js";

export {
  deepMerge,
  isAndroidTapCapturesEnabled,
  isEvidenceEnabled,
  loadConfig,
  loadGlobalConfig,
  readConfigFile,
  resolvedDefaults,
  saveGlobalConfig,
  saveProjectConfig,
  type PickforgeConfig,
  type PickforgeProfile,
  type StorageConfig,
  type StorageMode,
  type ViewerMode,
} from "./config.js";

export {
  canonicalProjectPath,
  deriveProjectId,
  projectId,
  resolveRunStorage,
  StorageConfigError,
  type ResolvedRunStorage,
} from "./storage.js";

export {
  createRun,
  EVIDENCE_ACTION_LOG,
  EVIDENCE_VERSION,
  readOwnedRunFile,
  RunHandle,
  type ArtifactType,
  type CreateRunOptions,
  type RunArtifact,
  type RunManifest,
  type RunStatus,
} from "./run.js";

export {
  ensureVerifiedRunsRoot,
  RunStorageAccessError,
  type RunDirBinding,
  type RunStorageRoot,
  type VerifiedRunRoot,
} from "./run-root.js";

export {
  claimProjectStateLayout,
  classifyEntry,
  layoutMarkerContent,
  LAYOUT_KIND,
  LAYOUT_MARKER,
  LAYOUT_VERSION,
  manualAction,
  readProjectStateLayout,
  StateLayoutError,
  type StateEntryOwner,
} from "./state-layout.js";

export {
  listRuns,
  openRunCatalog,
  RunCatalog,
  type RunCatalogEntry,
  type RunCatalogRoot,
} from "./run-catalog.js";

export {
  CLI_RUN_IDLE_TTL_MS,
  beginCliRun,
  finalizeCliRunsForSession,
  resolveCliRunOwner,
  type BeginCliRunOptions,
  type BeginCliRunResult,
  type CliRunOwner,
  type CliRunTarget,
} from "./cli-run.js";

export {
  activePointerPath,
  appendAction,
  beginCliEvidenceRun,
  beginEvidenceRun,
  clearActivePointer,
  EVIDENCE_MAX_BYTES,
  EVIDENCE_MAX_LINE_BYTES,
  EVIDENCE_RETENTION_KEEP,
  finalizeActiveEvidenceRun,
  isEvidenceRun,
  isEvidenceTruncated,
  measureRunEvidenceUsage,
  isTruncationRecord,
  parseActionsJournal,
  pruneFinalizedEvidenceRuns,
  readActions,
  resolveActivePointer,
  setRunDevice,
  setRunCaptureGeometry,
  type ActiveEvidenceClaim,
  type ActiveEvidencePointer,
  type AppendActionOptions,
  type AppendOutcome,
  type AppendResult,
  type BeginEvidenceRunOptions,
  type BeginEvidenceRunResult,
  type EvidenceAction,
  type EvidenceActionStatus,
  type EvidenceCaptureLink,
  type EvidenceVideoEnd,
  type EvidenceVideoLink,
  type EvidenceInputState,
  type EvidenceRecord,
  type EvidenceTruncationRecord,
  type PointerResolution,
  type PruneEvidenceOptions,
} from "./evidence.js";

export {
  detectTextArtifactFormat,
  MAX_TEXT_EVIDENCE_BYTES,
  saveTextEvidenceArtifact,
  TEXT_ARTIFACT_MEDIA_TYPE,
  textArtifactKindForOrigin,
  unavailableTextArtifact,
  validTextArtifactList,
  validTextArtifactRecord,
  type EvidenceTextArtifactFormat,
  type EvidenceTextArtifactKind,
  type EvidenceTextArtifactOrigin,
  type EvidenceTextArtifactRecord,
  type SavedTextEvidenceArtifact,
  type SaveTextEvidenceArtifactOptions,
} from "./evidence-text.js";

export {
  EVIDENCE_REPORT,
  EVIDENCE_SHARE_REPORT,
  MAX_SHARE_IMAGE_BYTES,
  MAX_SHARE_TOTAL_BYTES,
  evidenceShareReportInfo,
  renderEvidenceHtml,
  renderRunReport,
  sortEvidenceRecords,
  reportContentSecurityPolicy,
  writeEvidenceReport,
} from "./evidence-render.js";

export {
  GLYPH_COLOR,
  GLYPH_DASH,
  GLYPH_HALO_COLOR,
  GLYPH_HALO_WIDTH,
  GLYPH_STROKE_WIDTH,
  POINTER_GLYPH_VERSION,
  pointerGlyph,
  runPointerGlyphs,
  type GlyphPart,
  type GlyphPoint,
  type PointerGlyph,
  type PointerGlyphKind,
} from "./evidence-glyphs.js";

export {
  finalizeOrphanedEvidenceRuns,
  type EvidenceRecoveryResult,
  type RecoveredEvidenceRun,
  type SkippedEvidenceRun,
} from "./evidence-recovery.js";

export {
  isSecretKey,
  redactEnv,
  redactSecrets,
  type RedactSecretsOptions,
} from "./redact.js";

export {
  completePngSize,
  type PngSize,
} from "./evidence-png.js";

export {
  MAX_ERROR_TEXT_LENGTH,
  sanitizeActionTarget,
  sanitizeCaptureLinks,
  sanitizeDisplayMapping,
  sanitizeErrorText,
  sanitizeNetworkFailure,
  sanitizeTypedValue,
  sanitizeUrlForEvidence,
  type ActionCoordinateSpace,
  type DisplayRotationDegrees,
  type SanitizedActionTarget,
  type SanitizedDisplayMapping,
  type SanitizedHttpMethod,
  type SanitizedNetworkFailure,
  type SanitizedResourceType,
  type SanitizedTypedValue,
  type TypedInputType,
} from "./evidence-sanitize.js";

export {
  CommandError,
  identityIsAlive,
  isPidAlive,
  isProcessGroupAlive,
  listChildProcesses,
  listProcessGroupMembers,
  parseProcStat,
  presentProcessIdentityMatches,
  processIdentityMatches,
  readProcessGroupLeaderIdentity,
  readProcessGroupPresence,
  readPresentProcessIdentity,
  readProcessIdentity,
  readProcessStartTicks,
  runCommand,
  startDaemon,
  stopOwnedDaemonGroup,
  stopPid,
  stopProcessGroupVerified,
  type DaemonHandle,
  type OwnedDaemonHandle,
  type ProcessGroupPresence,
  type ProcessIdentity,
  type RunCommandOptions,
  type RunCommandResult,
  type StartDaemonOptions,
  type StopProcessGroupOutcome,
  type StopProcessGroupResult,
} from "./proc.js";

export {
  captureRunArtifact,
  captureToTarget,
  requireDisplay,
  resolveConfinedPath,
  resolveDesktopCapableSession,
  findRunnableSession,
  resolveRunnableSession,
  resolveScreenshotTarget,
  sessionHasCapability,
  type ResolveConfinedPathOptions,
  type ResolveDesktopCapableSessionOptions,
  type ResolveRunnableSessionOptions,
  type ResolveScreenshotTargetOptions,
  type RunnableSessionType,
  type ScreenshotTarget,
  type SessionCapability,
} from "./target.js";

export {
  createLocalSessions,
  destroyLocalSession,
  destroyLocalSessions,
  localSessionStatusEntry,
  reapDeadRunningSessions,
  teardownLocalSession,
  type AndroidLegHandle,
  type AndroidLiveStatus,
  type BrowserLegHandle,
  type BrowserLiveStatus,
  type PhoneLegHandle,
  type PhoneLiveStatus,
  type DesktopLegHandle,
  type DesktopLiveStatus,
  type DestroyLocalSessionsOptions,
  type DestroyLocalSessionsResult,
  type LocalSessionCreateRuntime,
  type LocalSessionDestroyRuntime,
  type LocalSessionDestroyOptions,
  type LocalSessionLifecycle,
  type LocalSessionRecipe,
  type LocalSessionStatusEntry,
  type LocalSessionStatusRuntime,
  type LocalSessionSummary,
  type LocalSessionTeardownFinalizer,
  type LocalSessionTeardownOptions,
  type LocalSessionTeardownRuntime,
} from "./session-lifecycle.js";

export {
  AGENT_PERMITS_DIR,
  HUMAN_LEASE_DRAIN_TIMEOUT_MS,
  HUMAN_LEASE_FILE,
  HUMAN_LEASE_HEARTBEAT_MS,
  HUMAN_LEASE_TTL_MS,
  AgentPermitUnavailableError,
  HumanControlActiveError,
  HumanLeaseContentionError,
  HumanLeaseDrainTimeoutError,
  HumanLeaseHeldError,
  StaleHumanLeaseError,
  acquireAgentPermit,
  acquireOwnedAgentPermit,
  acquireHumanLease,
  chromeTmpAlias,
  checkHumanLeaseBusy,
  clearStaleHumanLease,
  getTakeoverStatus,
  hasLiveAgentPermit,
  holdSessionUse,
  isHumanLeaseStale,
  readHumanLease,
  readHumanLeaseRaw,
  recordHumanLeaseVnc,
  recordTakeoverEvidence,
  releaseAgentPermit,
  releaseHumanLease,
  renewHumanLease,
  setHumanLeaseVncPending,
  withAgentPermit,
  withHumanLeaseCoordLock,
  withSessionStartupPermit,
  stopSessionAgentInput,
  markSessionCleanupPendingIfInputClosed,
  isSessionInputClosed,
  SESSION_DESTROY_DRAIN_TIMEOUT_MS,
  SessionInputDrainTimeoutError,
  type AcquireHumanLeaseOptions,
  type AgentPermit,
  type HumanLease,
  type HumanLeaseSnapshot,
  type RecordTakeoverEvidenceOptions,
  type TakeoverStatusResult,
} from "./takeover.js";

export {
  AUTO_CLOSE_LOG,
  autoCloseStatus,
  autoCloseWatcherAlive,
  loadAutoClosePolicy,
  recordAutoCloseWatcher,
  noteSessionUse,
  readAutoCloseState,
  setAutoCloseMode,
  touchSessionUse,
  type AutoCloseMode,
  type AutoCloseState,
} from "./session-auto-close.js";
export { detectSessionOwners, sessionOwnerEnded, type SessionOwner } from "./session-owner.js";
export { watchSession, type SessionWatchOutcome, type SessionWatchRuntime } from "./session-watch.js";

export { DirHandle } from "./dir-handle.js";
export { MAX_BASELINE_BYTES, ObservationTimeoutError, observationBudget, readBaselineFile, readBoundedFileIn, readProjectFileBounded } from "./bounded-read.js";

export {
  REAPER_CLEANUP_PENDING_META_KEY,
  createSession,
  destroySessionRecord,
  desktopHomePolicy,
  type DesktopHomePolicy,
  getSession,
  isDisplaySocketAlive,
  isSessionProcessAlive,
  listSessions,
  sessionDataDir,
  assertValidSessionId,
  sessionInputClosedName,
  updateSession,
  type AndroidSessionInfo,
  type BrowserSessionInfo,
  type PhoneSessionInfo,
  type CreateSessionInput,
  type DesktopSessionInfo,
  type SessionLivenessCheck,
  type SessionRecord,
  type SessionStatus,
  type SessionType,
} from "./session.js";

export {
  parseSessionRetentionDuration,
  pruneSessionLogs,
  retainSessionLogs,
} from "./session-retention.js";

export {
  HIDDEN_CHARACTERS,
  parseSessionTitle,
  sanitizeSessionTitle,
  SESSION_TITLE_MAX_CHARS,
  setSessionTitle,
} from "./session-title.js";

export {
  SESSION_VNC_LOCK_TIMEOUT_MS,
  withSessionVncLock,
  type SessionVncLockOptions,
} from "./session-lock.js";

export { latestOutcome, latestOutcomeStatus, recordEvidenceOutcome, isOutcomeRecord, EvidenceOutcomeError, type EvidenceOutcomeInput, type EvidenceOutcomeRecord } from "./evidence-outcome.js";
export type { EvidenceDevice } from "./run.js";

export { CAPTCHA_GUIDELINE, DEVICE_PASS_SUMMARY, DEVICE_PASS_WORKFLOW } from "./acceptance-workflow.js";
export {
  readRustEvidenceRun,
  listRustEvidenceRuns,
  listArtifactRuns,
  renderRustEvidenceReport,
  type RustEvidenceRuleLink,
  type RustEvidenceRuleResult,
  type RustEvidenceRun,
} from "./rust-evidence.js";

export {
  DEFAULT_PRIVACY_INVARIANTS,
  LEARN_CONTRACT_VERSION,
  type LearnApprovalRecord,
  type LearnContractSnapshot,
  type LearnDoubt,
  type LearnDraftVersion,
  type LearnEditPatch,
  type LearnExceptionRule,
  type LearnIndicatorState,
  type LearnMoment,
  type LearnMomentKind,
  type LearnParameter,
  type LearnPrivacyInvariants,
  type LearnSecurityAudit,
  type LearnSecurityAuditIssue,
  type LearnSelectedTarget,
  type LearnSemanticTarget,
  type LearnSessionRecord,
  type LearnSessionStatus,
  type LearnSourceKind,
  type LearnStep,
  type LearnStepAction,
  type LearnStepProvenance,
  type RawLearnMomentInput,
} from "./learn-types.js";
export {
  auditSkillMarkdown,
  detectSensitiveContext,
  sanitizeMoment,
  sanitizeUntrustedText,
  type SanitizedUntrustedResult,
  type SensitiveCategory,
  type SensitiveDetectionResult,
} from "./learn-security.js";
export {
  formatElapsedTimestamp,
  slugifyParamName,
  slugifySkillName,
  synthesizeDraftFromMoments,
  type SynthesizeDraftInput,
} from "./learn-extract.js";
export {
  parsePortableSkillMarkdown,
  renderLearnPreviewHtml,
  renderPortableSkillMarkdown,
  type ParsedPortableSkill,
  type ParsedPortableStep,
} from "./learn-skill.js";
export {
  appendLearnMoment,
  approveLearnDraft,
  assertValidLearnDemoId,
  cancelLearnSession,
  computeLearnDraftHash,
  createLearnSession,
  editLearnDraft,
  exportLearnSkill,
  finishLearnSession,
  getActiveDraft,
  learnDemoDir,
  learnRootDir,
  listLearnSessions,
  pauseLearnSession,
  readLearnSession,
  requireLearnSession,
  resumeLearnSession,
  startRedemonstration,
  toLearnContractSnapshot,
  undoLearnDraft,
  type ApproveLearnDraftOptions,
  type CreateLearnSessionInput,
  type ExportLearnSkillResult,
} from "./learn-store.js";
export {
  importLocalVideoForLearn,
  type ImportLocalVideoOptions,
  type ImportedVideoSummary,
  type VideoProbeInfo,
} from "./learn-video.js";
export { getPeerFile, listPeerFiles } from "./peers/client.js";
export { readInbox } from "./peers/mailbox.js";
export { allowedPeer, describePeers, runPeerService, sendToPeer } from "./peers/service.js";
export { allowPeer, closeFolder, denyPeer, openFolder } from "./peers/store.js";
export { findNode, readTailnet } from "./peers/tailnet.js";

export { SecretShownError, withCaptureLock, withCapturePermit, withSecretFill } from "./secret-guard.js";
