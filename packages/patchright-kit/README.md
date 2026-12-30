# `@rdartus/patchright-kit`

Socle TypeScript ESM mutualisé (Node.js 22+, `patchright` `1.61.1`) partagé entre `store-relay`, `automate-wx` et de futurs bots d'automatisation navigateur.

## Modules exportés
* **Config & secrets :** `SecretValue`, `loadCoreRuntimeConfig`, `loadJsonConfig`, `parseBooleanEnv`, `parseDurationMs`, `parseGpuMode`, `parseLogLevel`, `parsePositiveIntEnv`.
* **GPU & backend ANGLE :** `parseAngleBackend`, `resolveAngleBackend` (détection auto AMD → `vulkan`, Intel → `gl-egl`), `hasAccessibleRenderNode`.
* **Navigateur furtif :** `StealthBrowserManager`, `createStealthContext`, `buildChromiumArgs`, `cleanStaleChromiumLocks`, `computeViewport`.
* **Cycle de vie d'exécution & résilience :** `withStealthBrowserSession`, `buildRuntimeLogData`, `buildHumanInterventionConfig`, `applyStartupJitter`, `retryWithBackoff`.
* **Fichiers atomiques & CLI :** `writeFileAtomic`, `writeJsonAtomic`, `readCliFlag`, `hasCliFlag`, `isDirectExecution`.
* **Navigation & sélecteurs :** `waitForDomStable`, `ensureConditionOrReload`, `resolveSiteUrl`, `resolveSelector`, `findFirstVisible`, `isAnyVisible`, `SelectorChain`, `SelectorRoot`, `SelectorSurface`, `SelectorNotFoundError`.
* **Comportement humain :** `Humanizer` (scopé par page via `WeakMap`, loi de Fitts + profil *minimum-jerk*, courbes de Bézier avec overshoot, `computeSafeTargetPoint`, scroll progressif, `simulateReading`, frappe avec jitter, délais gaussiens).
* **Authentification, 2FA/TOTP & cookies multi-store :** `performSimpleLogin`, `handleMfaIfPresent`, `decodeBase32`, `generateTotp`, `generateFreshTotp`, `loadSessionCookies`, `saveCookiesToFile`, `mergeCookies`, `mergeCookieDataIntoFile`, `pruneCookiesFile`, `computeCookiesFingerprint`, `summarizeCookiesByStore`, `formatStoreCookieHealthReport`, `inspectCookiesData`, `encodeCookiesToBase64`.
* **Observabilité « Agent-Ready » :** `StructuredLogger` (JSON Lines + redaction récursive), `attachPageEvents`, `DiagnosticsCollector` (PNG pleine page, DOM nettoyé `.html`, `.aria.yaml`, `trace.zip`, `pruneOldRuns`), `runSannysoftCheck`, `detectHumanIntervention` / `waitForHumanIntervention` / `isCloudflareInterstitialTitle` (détection Cloudflare Managed Challenge / Turnstile).

## Installation via GitHub Packages
Dans `.npmrc` du dépôt consommateur :

```ini
@rdartus:registry=https://npm.pkg.github.com
```

Puis :

```bash
npm install @rdartus/patchright-kit@^1.2.0 patchright@1.61.1
```

## Image runtime commune
`packages/patchright-kit/runtime/Dockerfile` publie `ghcr.io/rdartus/patchright-gpu-runtime:latest` (Google Chrome + Xvfb + `x11vnc`/`noVNC` optionnel + drivers iGPU Intel/AMD, **sans `pandoc`**, `entrypoint.sh` paramétrable via `APP_ENTRY`).
