export const packageName = "@pickforge/lab-browser";

export {
  SUPPORTED_CHROME_BINARIES,
  detectChromeBinary,
  requireChromeBinary,
  type DetectChromeOptions,
} from "./detect.js";

export {
  browserRuntimeLayout,
  buildBrowserEnv,
  type BrowserRuntimeLayout,
  type BuildBrowserEnvOptions,
} from "./env.js";

export { buildChromeArgs, type BuildChromeArgsOptions } from "./args.js";

export {
  CONTAINER_SESSION_LABEL,
  browserContainerImage,
  buildBrowserContainerSpec,
  removeBrowserContainers,
  type BrowserContainerSpec,
} from "./container.js";

export {
  SANDBOX_PROFILE_DIR,
  buildBrowserSandboxSpec,
  type BrowserSandboxSpec,
  type BrowserSandboxSpecOptions,
} from "./sandbox.js";

export {
  buildSupervisedBrowserCommand,
  resolveSupervisorScript,
  type SupervisedBrowserCommand,
} from "./supervisor.js";

export {
  browserSessionLogDir,
  createBrowserSession,
  destroyBrowserSession,
  getBrowserSessionStatus,
  teardownBrowserSession,
  type BrowserSessionHandle,
  type BrowserSessionStatus,
  type CreateBrowserSessionOptions,
} from "./session.js";

export { createDeferred, type Deferred } from "./deferred.js";

export {
  JsonRpcNdjsonBuffer,
  DEFAULT_MAX_JSON_RPC_RECORD_BYTES,
  JsonRpcProtocolError,
  assertJsonRpcMessage,
  serializeJsonRpcMessage,
  writeWithBackpressure,
  type JsonRpcHook,
  type JsonRpcId,
  type JsonRpcIntercept,
  type JsonRpcMessage,
  type JsonRpcRecord,
} from "./ndjson.js";

export {
  SESSION_CHECK_FAILED_ERROR_CODE,
  SESSION_ENDED_ERROR_CODE,
  TAKEOVER_BUSY_ERROR_CODE,
  createSessionEndedIntercept,
  createTakeoverBusyIntercept,
  resolveLiveBrowserSession,
  runProjectDevtoolsMcp,
  type LiveBrowserSession,
  type RelayExit,
  type ResolveLiveBrowserSessionOptions,
  type RunProjectDevtoolsMcpOptions,
} from "./devtools-mcp.js";

export {
  DEVTOOLS_PERMIT_WATCH_MS,
  createDevtoolsPermitGate,
  type DevtoolsPermitGate,
  type DevtoolsPermitGateOptions,
  type TakeoverQuiescenceState,
} from "./devtools-permits.js";

export {
  buildCamoufoxConfigFromIdentity,
  createBrowserIdentity,
  deleteBrowserIdentity,
  getBrowserIdentity,
  listBrowserIdentities,
  validateIdentityName,
  type BrowserIdentity,
  type CreateBrowserIdentityInput,
  type IdentityEngine,
  type IdentityGeolocation,
  type IdentityOs,
  type IdentityViewport,
} from "./identities.js";

export {
  buildCamoufoxSandboxCommand,
  chunkCamoufoxConfigEnv,
  detectCamoufoxBinary,
  requireCamoufoxBinary,
  type BrowserEngine,
  type CamoufoxSandboxCommandOptions,
  type DetectedCamoufox,
} from "./engines.js";

export {
  BROWSER_PROFILE_NAME,
  argvUsesBrowserProfile,
  browserProfileDir,
  claimBrowserProfile,
  releaseBrowserProfile,
  listBrowserProfiles,
  deleteBrowserProfile,
  validateBrowserProfileName,
  type BrowserProfileEntry,
} from "./profiles.js";

export { extensionRequest } from "./extension-client.js";

export { SECRET_KINDS, fillSecret, type FillSecretOptions, type SecretAnswer, type SecretKind } from "./secret-fill.js";

export {
  lookAtForms, parseFormValues, sendForm,
  type FormButton, type FormField, type FormLook, type FormSend, type FormValues, type LookAtFormsOptions, type PageForm, type SendFormOptions,
} from "./form-send.js";

export { SECRET_KINDS, fillSecret, type FillSecretOptions, type SecretAnswer, type SecretKind } from "./secret-fill.js";

export {
  BrowserLearnObserver,
  applyPortableSkillInBrowser,
  listLearnBrowserTabs,
  type ApplyPortableSkillOptions,
  type ApplyPortableSkillResult,
  type ApplySkillStepReport,
  type LearnBrowserTabInfo,
  type StartBrowserLearnOptions,
} from "./learn-browser.js";
