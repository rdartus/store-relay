export {
  SecretValue,
  loadCoreRuntimeConfig,
  loadJsonConfig,
  parseAcceptLanguagesEnv,
  parseAngleBackend,
  parseBooleanEnv,
  parseDurationMs,
  parseGpuMode,
  parseLogLevel,
  parsePositiveIntEnv,
  type AngleBackend,
  type ConcreteAngleBackend,
  type CoreRuntimeConfig,
  type GpuMode,
  type LogLevel,
} from "./config.js";

export {
  PCI_VENDOR_AMD,
  PCI_VENDOR_INTEL,
  hasAccessibleRenderNode,
  resolveAngleBackend,
  type AngleBackendSource,
  type ResolveAngleBackendOptions,
  type ResolvedAngleBackend,
} from "./gpu.js";

export {
  DEFAULT_VIEWPORT,
  StealthBrowserManager,
  buildChromiumArgs,
  buildDefaultAcceptLanguages,
  buildIgnoreDefaultArgs,
  cleanStaleChromiumLocks,
  computeViewport,
  createStealthContext,
  seedProfileLanguagePreferences,
  toPosixUtf8Locale,
  type BrowserContextOptions,
  type ViewportSize,
  type ViewportVariance,
} from "./browser.js";

export {
  writeFileAtomic,
  writeJsonAtomic,
  type WriteFileAtomicOptions,
} from "./fs.js";

export { retryWithBackoff, type RetryOptions } from "./retry.js";

export { hasCliFlag, isDirectExecution, readCliFlag } from "./cli.js";

export {
  applyStartupJitter,
  buildHumanInterventionConfig,
  buildRuntimeLogData,
  withStealthBrowserSession,
  type BrowserRunSession,
  type BrowserRunSessionOptions,
  type StartupJitterOptions,
} from "./runtime.js";

export {
  SelectorNotFoundError,
  ensureConditionOrReload,
  findFirstVisible,
  formatSelector,
  formatSelectorChain,
  gotoTracked,
  gotoWithChallengeGuard,
  isAnyVisible,
  resolveSelector,
  resolveSiteUrl,
  waitForDomStable,
  type AriaRole,
  type EnsureConditionOptions,
  type FindSelectorOptions,
  type GotoWaitUntil,
  type GotoWithChallengeGuardOptions,
  type GuardedNavigationResult,
  type MatchedSelector,
  type SelectorChain,
  type SelectorRoot,
  type SelectorSpec,
  type SelectorSurface,
  type TrackedNavigation,
  type WaitForDomStableOptions,
} from "./nav.js";

export {
  resolveCloudflareTurnstile,
  type CloudflareTurnstileOutcome,
  type ResolveCloudflareTurnstileOptions,
} from "./cloudflare.js";

export {
  HttpStatusError,
  MAX_RETRY_AFTER_MS,
  NON_RETRYABLE_STATUSES,
  TRANSIENT_STATUSES,
  assertOkOrThrowHttpStatus,
  parseRetryAfterMs,
} from "./http.js";

export {
  Humanizer,
  clamp,
  computeFittsSteps,
  computeSafeTargetPoint,
  gaussianRandom,
  generateBezierPoints,
  minimumJerk,
  type BezierOptions,
  type BoundingBox,
  type HumanizerOptions,
  type Point,
} from "./human.js";

export {
  decodeBase32,
  generateFreshTotp,
  generateTotp,
  generateTotpFromBuffer,
  type FreshTotpOptions,
  type FreshTotpResult,
  type TotpAlgorithm,
  type TotpCodeResult,
  type TotpOptions,
} from "./auth/totp.js";

export {
  handleMfaIfPresent,
  type MfaOptions,
  type MfaResult,
  type MfaSelectors,
} from "./auth/mfa.js";

export {
  performSimpleLogin,
  type AuthSelectors,
  type HumanInterventionLoginConfig,
  type LoginResult,
  type SimpleLoginOptions,
} from "./auth/login.js";

export {
  DEFAULT_NOISE_COOKIE_DOMAINS,
  clearDirectoryContents,
  computeCookiesFingerprint,
  cookieMatchesAnyDomain,
  cookieMatchesDomain,
  encodeCookiesToBase64,
  formatCookieInspectionReport,
  formatStoreCookieHealthReport,
  getCookieKey,
  inspectCookiesData,
  loadCookiesFromBase64,
  loadCookiesFromFile,
  loadSessionCookies,
  mergeCookieDataIntoFile,
  mergeCookies,
  normalizeCookieDomain,
  normalizeCookieInput,
  normalizeSameSite,
  pruneCookiesFile,
  saveCookiesToFile,
  summarizeCookiesByStore,
  type CookieInspectionEntry,
  type CookieInspectionSummary,
  type CookieJarFile,
  type LoadCookiesResult,
  type MergeCookiesOptions,
  type MergeCookiesResult,
  type NormalizeCookieOptions,
  type NormalizeCookieResult,
  type NormalizedCookie,
  type SaveCookiesOptions,
  type SaveCookiesResult,
  type StoreCookieHealth,
  type StoreCookieHealthStatus,
  type StoreCookieMetadata,
} from "./auth/session.js";

export {
  DEFAULT_HUMAN_CHALLENGE_SELECTORS,
  HumanInterventionRequiredError,
  detectHumanIntervention,
  isCloudflareInterstitialTitle,
  sendInterventionWebhook,
  waitForHumanIntervention,
  type HumanInterventionResult,
  type InterventionWebhookPayload,
  type WaitForHumanInterventionOptions,
} from "./observability/humanIntervention.js";

export {
  encodeNtfyHeader,
  formatDurationHuman,
  formatShortUrl,
  isNtfyWebhookUrl,
  resolveWebhookFormat,
  sendNotificationWebhook,
  type NtfyMessageOptions,
  type NtfyPriority,
  type NtfyViewAction,
  type SendNotificationWebhookOptions,
  type WebhookFormat,
} from "./observability/webhook.js";

export {
  StructuredLogger,
  createRunId,
  type ArtifactRefs,
  type LogStatus,
  type LoggerOptions,
  type StructuredLogEvent,
} from "./observability/logger.js";

export { attachPageEvents } from "./observability/pageEvents.js";

export {
  DiagnosticsCollector,
  cleanDomHtml,
  pruneOldRuns,
  type CaptureBundleOptions,
} from "./observability/diagnostics.js";

export {
  INVALID_WEBGL_PATTERNS,
  SOFTWARE_RENDERER_PATTERNS,
  evaluateSannysoftResults,
  runSannysoftCheck,
  type DirectWebglInfo,
  type RunSannysoftOptions,
  type SannysoftEntry,
  type SannysoftReport,
} from "./observability/sannysoft.js";

export {
  collectBrowserFingerprint,
  computeFingerprintScore,
  evaluateFingerprintAnomalies,
  formatFingerprintReport,
  pickObservedFingerprintHeaders,
  type BrowserFingerprintSnapshot,
  type CollectFingerprintOptions,
  type FingerprintAnomaly,
  type FingerprintAuditReport,
} from "./observability/fingerprint.js";

export {
  formatPatchrightActionLine,
  parseSandboxOptions,
  renderReproScript,
  runVncSandbox,
  sanitizeNetworkHeaders,
  type RecordedSandboxAction,
  type RunVncSandboxOptions,
  type SandboxOptions,
  type SelectorCandidate,
  type VncSandboxResult,
} from "./observability/sandbox.js";
