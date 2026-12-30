# Spécifications & Architecture — `store-relay`

## 1. Vue d'ensemble & Objectifs

**`store-relay`** est un outil d'automatisation multi-boutiques résilient conçu pour maintenir des sessions actives et détecter/réclamer automatiquement les jeux gratuits (réduction de `100%`, montant final strictement égal à `0,00 €`) sur plusieurs plateformes paramétrables (`odysseus`, `planet`, `goat`), avec exécution du **keep-alive en première action** à chaque run.

Toutes les URLs réelles, domaines de cookies, sélecteurs spécifiques et motifs de classification sont **externalisés hors de git** (dans `./secrets/store.json`, `/config/store.json` ou via variables d'environnement / Secrets Kubernetes). Le dépôt n'utilise que des noms de code et des placeholders `*.example.com`.

### 1.1. Glossaire des noms de code

| Nom de code | Préfixe env / section JSON | Rôle fonctionnel |
| :--- | :--- | :--- |
| **`odysseus`** | `ODYSSEUS_*` / `stores.odysseus` | Boutique principale de distribution de jeux vidéo proposant des offres gratuites périodiques (fiches produit, éventuelle vérification d'âge `> 18 ans` et tunnel de commande/iframe vérifié strictement à `-100%` / `0,00 €`). |
| **`planet`** | `PLANET_*` / `stores.planet` | Portail secondaire de réclamation de jeux gratuits périodiques (onglet « Claim games ») regroupant des offres multi-plateformes : réclamation instantanée (`odysseus` ou natif `planet`), génération de code produit (`goat`), ou plateformes tierces non supportées (`other`, ignorées). |
| **`goat`** | `GOAT_*` / `stores.goat` | Boutique compagnon permettant d'activer (*redeem*) les codes produits générés depuis `planet` via un formulaire dédié en 2 étapes (avec détection de défi anti-bot et relais noVNC si nécessaire). |
| **`other`** | *(aucune variable dédiée)* | Toute autre plateforme tierce détectée dans le catalogue `planet` et ignorée sans interaction (`SKIPPED_UNSUPPORTED_STORE`). |

### Objectifs clés
* **Mutualisation avec `automate-wx` (branche `origin/playright`) :** Aligner la stack technique sur **Node.js 22 / TypeScript (ESM `NodeNext`) + `patchright` (`1.61.1`) + Google Chrome (`channel: "chrome"`)**, ainsi que sur l'outillage conteneur/K8s validé (`entrypoint.sh` Xvfb, drivers iGPU Intel/AMD, `home-ops` avec `/dev/dri/renderD128`).
* **Furtivité maximale (Stealth) :** Simuler un comportement humain réaliste (loi de Fitts + trajectoires *minimum-jerk*) et masquer les empreintes liées à l'automatisation (Patchright patche nativement les fuites CDP) et au conteneur (accélération iGPU matérielle AMD Vulkan / Intel EGL sur Kubernetes pour éviter *SwiftShader* / *llvmpipe*).
* **Fiabilité transactionnelle :** Garantir qu'aucun achat payant ne puisse être validé sur `odysseus` (vérification stricte de la réduction à `-100%` et du prix final à `0,00 €` sur la fiche produit **et** sur l'écran de confirmation final).
* **Résilience de session multi-boutiques :** Maintenir un coffre de cookies unique fusionné (`version: 2`, permissions `0600`) et exécuter le keep-alive **en première action** sur tous les stores activés afin que les cookies rafraîchis soient déjà persistés même si une étape ultérieure échoue.
* **Observabilité "Agent-Ready" :** Produire des artefacts de diagnostic structurés (logs JSON Lines, snapshot DOM nettoyé, snapshot ARIA/A11y, capture d'écran pleine page, trace Patchright `trace.zip` en opt-in/erreur) permettant à un développeur ou à un **agent IA** d'investiguer une panne de manière autonome.
* **Agilité & Confidentialité :** Isoler la logique métier dans `src/store/` et externaliser intégralement URLs, domaines et sélecteurs propriétaires dans `store.json` (gitignoré) ou variables d'environnement.

---

## 2. Stratégie de Mutualisation & Modularité (depuis `~/automate-wx` branche `origin/playright`)

### 2.1. Audit des briques existantes dans `automate-wx` (`origin/playright`)

La branche `origin/playright` de `~/automate-wx` contient la migration complète vers **TypeScript ESM + `patchright` + vrai Chrome** (abandon de Go / `go-rod`). La majorité de sa plomberie technique est directement réutilisable après modularisation :

| Domaine | Existant dans `automate-wx` (`origin/playright`) | Limites initiales | Module mutualisé (`@rdartus/patchright-kit`) |
| :--- | :--- | :--- | :--- |
| **Navigateur furtif, GPU & profil persistant** | `src/browser.ts` : `createStealthContext` via `patchright`, `channel: "chrome"`, `headless: false`, `launchPersistentContext("./user_data")`, `locale: "fr-FR"`, `timezoneId: "Europe/Paris"`, viewport fixe, flags GPU. | Chemin `./user_data`, viewport, backend ANGLE et `--disable-dev-shm-usage` codés en dur. | **`browser.ts` + `gpu.ts`** : options configurables (`profileDir`, `gpuMode`, `angleBackend` auto AMD→`vulkan` / Intel→`gl-egl`, `hasAccessibleRenderNode`, `useDevShm`, viewport natif `null`, `recycle()`). |
| **Furtivité & audit empreinte** | `src/furtif.ts` : `generateBezierPoints`, `humanClick`, `runSannysoftTest`. | `currentMousePos` global ; pas de `humanType`, `humanScroll` ni loi de Fitts / *minimum-jerk* ; sortie `console.log`. | **`human.ts`** (classe `Humanizer` scopée par page, protection petits éléments, Bézier + overshoot, Fitts/*minimum-jerk*, `type`, `scroll`, délais gaussiens) + **`observability/sannysoft.ts`** (rapport JSON structuré). |
| **Navigation & attente DOM** | `src/utils.ts` : `waitForDomStable`, `ensureLoggedIn`. | `ensureLoggedIn` couplé au site cible d'`automate-wx`. | **`nav.ts`** : `waitForDomStable`, `ensureConditionOrReload`, `SelectorChain` multi-fallback, support `Frame \| Page \| Locator`. |
| **Authentification & Cookies** | `src/auth.ts` : détection session active, saisie identifiants, confirmation `Promise.race`. | Variables et sélecteurs en dur ; pas de 2FA/TOTP ; pas de fusion multi-store. | **`auth/`** : `login.ts`, `totp.ts` (RFC 6238), `mfa.ts`, `session.ts` (merge/dedup/prune atomique `0600`, santé par domaine). |
| **Configuration hybride** | `src/config.ts` : lecture JSON avec fallback + `dotenv`. | Couplé à un schéma fixe. | **`config.ts`** : chargeur générique typé Env + JSON optionnel + `SecretValue` masqué. |
| **Logs & captures d'erreur** | `src/main.ts` : `attachPageLogging` + `error.png` fixe. | Non structuré ; écrasement du PNG ; pas de DOM/ARIA ni trace. | **`observability/`** : `logger.ts` (JSON Lines + redaction récursive), `pageEvents.ts`, `diagnostics.ts`, `humanIntervention.ts`. |
| **Conteneurisation & Xvfb** | `dockerfile`, `entrypoint.sh`, `docker-bake.hcl`. | Embarquait `pandoc` ; CI non alignée. | **Image runtime commune** (`ghcr.io/rdartus/patchright-gpu-runtime`) sans `pandoc`, `entrypoint.sh` paramétrable (`APP_ENTRY`), noVNC optionnel (`:6080`). |
| **Logique métier non partagée** | Logique spécifique d'`automate-wx`. | Non mutualisable. | **Isolée par application** : dans `store-relay`, le métier (`stores`, `auth`, `scanner`, `priceGuard`, `ageGate`, `checkout`, `planet/*`) réside exclusivement dans `src/store/`. |

### 2.2. Stratégie d'extraction en 2 temps (achevée)

1. **Temps 1 (`v0` → `v6`) — Modularisation dans `store-relay/src/core/`** avec frontière stricte (aucun import `core` → `store`).
2. **Temps 2 (`v7`+) — Extraction vers `@rdartus/patchright-kit` (`packages/patchright-kit/`, actuellement `1.2.0`)** et image runtime commune `ghcr.io/rdartus/patchright-gpu-runtime`.

---

## 3. Architecture Globale

Le système est conçu pour s'exécuter périodiquement (par ex. 1 fois par semaine via `CronJob` Kubernetes) dans un pod disposant d'un accès iGPU/GPU physique (`/dev/dri/renderD128`) et d'un serveur d'affichage virtuel (`Xvfb`) afin de faire tourner Google Chrome en mode **headful**.

```text
+---------------------------------------------------------------------------------+
|                           Cluster Kubernetes (K8s)                              |
|                                                                                 |
|  +---------------------------------------------------------------------------+  |
|  |                       CronJob / Pod : store-relay                         |  |
|  |    [iGPU /dev/dri/renderD128 + supplementalGroups / /dev/shm: 2Gi]        |  |
|  |                                                                           |  |
|  |  +----------------------+      +---------------------------------------+  |  |
|  |  | Xvfb / Display       |<---->| Google Chrome (channel: "chrome")     |  |  |
|  |  | + noVNC opt. (:6080) |      | Mode Headful + iGPU (Vulkan / GL-EGL) |  |  |
|  |  | (entrypoint.sh)      |      | + Patchright + profil persistant      |  |  |
|  |  +----------------------+      +-------------------+-------------------+  |  |
|  |                                                    ^                      |  |
|  |                                                    | (CDP patché)         |  |
|  |  +-------------------------------------------------+-------------------+  |  |
|  |  |           Core Engine (Node.js 22 / TypeScript ESM)                 |  |  |
|  |  |                                                                     |  |  |
|  |  |  [ Socle Mutualisé : @rdartus/patchright-kit@1.2.0 ]                |  |  |
|  |  |   - config.ts        (Env + JSON optionnel + SecretValue)           |  |  |
|  |  |   - gpu.ts           (resolveAngleBackend, hasAccessibleRenderNode) |  |  |
|  |  |   - browser.ts       (StealthBrowserManager, locks, recyclage)      |  |  |
|  |  |   - human.ts         (Humanizer : Fitts, minimum-jerk, Bézier)      |  |  |
|  |  |   - nav.ts           (waitForDomStable, SelectorChain, Frame/Page)  |  |  |
|  |  |   - auth/            (login.ts, totp.ts, mfa.ts, session.ts v2)     |  |  |
|  |  |   - observability/   (logger, pageEvents, diagnostics, sannysoft,   |  |  |
|  |  |                       humanIntervention)                            |  |  |
|  |  |                                                                     |  |  |
|  |  |  [ Orchestrateur & CLIs : src/* ]                                   |  |  |
|  |  |   - index.ts         (1. keep-alive -> 2. odysseus -> 3. planet)    |  |  |
|  |  |   - session-keepalive.ts | session-init.ts | session-check.ts       |  |  |
|  |  |   - planet-run.ts    (runner dédié au catalogue planet + goat)      |  |  |
|  |  |                                                                     |  |  |
|  |  |  [ Adaptateurs Métier : src/store/* ]                               |  |  |
|  |  |   - stores.ts | auth.ts | config.ts | selectors.ts                  |  |  |
|  |  |   - scanner.ts | priceGuard.ts | ageGate.ts | checkout.ts           |  |  |
|  |  |   - planet/ : selectors.ts | scanner.ts | goatRedeem.ts | claimer.ts|  |  |
|  |  +---------+--------------------------+-------------------------+------+  |  |
|  +------------|--------------------------|-------------------------|---------+  |
|               |                          |                         |            |
|               v                          v                         v            |
|  [PVC / Secrets: /app/secrets]  [PVC: /app/profile]      [PVC: /app/artifacts]  |
|  (cookies.json 0600, store.json,(Profil Chrome           (JSONL, DOM, ARIA,     |
|   URLs, identifiants, TOTP)      pour persistance)        PNG, trace.zip, scans)|
+---------------------------------------------------------------------------------+
```

---

## 4. Spécifications Fonctionnelles (Workflow)

### 4.1. Initialisation, Persistance Multi-Store & Keep-Alive en première action
1. **Nettoyage des verrous & profil persistant :** Avant lancement, `cleanStaleChromiumLocks` supprime tout verrou résiduel (`SingletonLock`, `SingletonCookie`, `SingletonSocket`). Le navigateur démarre avec `launchPersistentContext(profileDir, ...)`.
2. **Restauration et fusion multi-store des cookies (`packages/patchright-kit/src/auth/session.ts`) :**
   * Charge en priorité `SESSION_COOKIES_FILE` (défaut `./secrets/cookies.json`, mode `0600`, propriétaire `COOKIE_OWNER_UID`/`COOKIE_OWNER_GID`), avec fallback automatique sur `SESSION_COOKIES_B64`.
   * Format `version: 2` avec section `stores` indexée par nom de code (`odysseus`, `planet`, `goat`) : fusion atomique, déduplication canonique, purge des cookies expirés et des domaines parasites (`COOKIE_EXCLUDE_DOMAINS`).
   * Les valeurs de cookies ne sont jamais logguées (redaction dans `StructuredLogger`).
   * Capture initiale *human-in-the-loop* via noVNC (`:6080`) avec profil temporaire isolé par défaut pour `planet` et `goat`, et synchronisation continue toutes les `~2 s` (empêchant toute perte sur fermeture de Chrome ou `SIGTERM`) :
     * `npm run docker:session:init:odysseus`
     * `npm run docker:session:init:planet`
     * `npm run docker:session:init:goat`
   * Inspection, nettoyage, fusion externe et export Base64 sans exposition des valeurs via `npm run session:check` (`--prune`, `--merge <path>`, `--b64`, `--file <path>`).
3. **Keep-Alive en première action (`KEEPALIVE_ON_START=true` par défaut) :**
   * Dès le chargement des cookies (et éventuel audit SannySoft), `src/index.ts` exécute `runKeepAliveInContext` sur tous les stores activés disposant d'une URL (`odysseus`, `planet`, `goat`).
   * Les cookies rafraîchis sont **fusionnés et sauvegardés immédiatement après chaque store**.
   * Le bloc est isolé dans un `try/catch` avec `throwOnFailure: false` : même si l'un des stores retourne `EXPIRED`/`CHALLENGE`/`ERROR` ou si la suite du run plante, les cookies rafraîchis des autres stores restent persistés sur disque.
   * Un runner autonome reste disponible (`npm run docker:session:keepalive` / `k8s/cronjob-keepalive.example.yaml`).
4. **Activation par défaut de tous les stores :**
   * `ODYSSEUS_ENABLED`, `PLANET_ENABLED` et `GOAT_ENABLED` valent `true` par défaut.
   * Tout store peut être désactivé individuellement via variable d'environnement (ex: `PLANET_ENABLED=false`).
   * Tout store activé mais sans URL configurée est ignoré proprement (`ODYSSEUS_SKIP` / `PLANET_SKIP`) sans faire échouer le run.

### 4.2. Parcours `odysseus` (Jeux Gratuits)
1. **Authentification (`src/store/auth.ts`) :** Vérification via `ensureStoreAuthenticated` (indicateurs directs ou menu profil `profileMenuTrigger`), puis fallback `performSimpleLogin` si `ODYSSEUS_LOGIN` / `ODYSSEUS_PASSWORD` sont fournis (support 1 ou 2 étapes, TOTP RFC 6238, détection CAPTCHA avec relais noVNC ou *fail-fast*). Les alias rétrocompatibles `TARGET_STORE_URL`, `TARGET_FREE_GAMES_PATH`, `STORE_LOGIN`, `STORE_PASSWORD` et `STORE_TOTP_SECRET` restent supportés.
2. **Scan lecture seule (`src/store/scanner.ts`) :** Navigation vers `ODYSSEUS_STORE_URL` + `ODYSSEUS_FREE_GAMES_PATH` et classification (`ALREADY_OWNED`, `ELIGIBLE_FREE`, `AGE_GATED`, `SKIPPED_PAID`, `UNKNOWN`) dans `scan-report.json`.
3. **Age Gate & Checkout sécurisé (`src/store/ageGate.ts`, `src/store/checkout.ts`) :**
   * **Déjà possédé :** enregistrement `ALREADY_OWNED`, passage à l'offre suivante.
   * **Restriction d'âge (`> 18 ans`) :** saisie de `AGE_GATE_BIRTHDATE` (comboboxes React Aria/Floating UI, `<select>`, `<input>`, ou `<input type="date">`), puis reprise du flux normal.
   * **Garde-fou financier (CRITIQUE, *fail-closed*) :** vérification stricte de `-100%` (ou mention explicite « Gratuit ») et prix final `0,00 €` sur la fiche produit **et** sur le récapitulatif de commande (page ou iframe). Toute ambiguïté déclenche un **ABORT immédiat** avec bundle de diagnostic.
   * **`DRY_RUN=true` :** arrêt juste avant le clic final de validation (`DRY_RUN_STOP`) avec capture de preuve.
   * **`DRY_RUN=false` :** validation de la commande (gestion éventuelle de la modale de renonciation au droit de rétractation UE) et confirmation `CLAIMED_SUCCESS`.
4. **Sauvegarde des cookies** après authentification et après scan/claim (`storeMetadata.storeId = "odysseus"`).

### 4.3. Parcours `planet` & Activation `goat`
1. **Authentification (`src/store/auth.ts`) :** Vérification via `ensureStoreAuthenticated` (gestion du bouton explicite de connexion `loginTrigger` et fermeture éventuelle de bannière cookies).
2. **Scan du catalogue (`src/store/planet/scanner.ts`) :**
   * Sélection de l'onglet « Claim games », scroll progressif pour charger les cartes.
   * Exclusion optionnelle des cartes de streaming pur via `streamingExcludeSelector` (configuré dans `store.json`).
   * Classification de chaque offre par plateforme (`GOAT`, `ODYSSEUS`, `PLANET`, `OTHER`) grâce aux regex configurables `platformPatterns` de `store.json`.
   * Détection précise des cartes déjà collectées (`ALREADY_COLLECTED`) et écriture de `planet-scan-report.json`.
3. **Réclamation (`src/store/planet/claimer.ts`) :**
   * **`ODYSSEUS` & `PLANET` :** réclamation instantanée sur la fiche de l'offre (avec garde `DRY_RUN=true`).
   * **`GOAT` :**
     * Si `GOAT_ENABLED=false` ou sans `GOAT_REDEEM_URL`, l'offre est proprement ignorée **avant tout clic** (`SKIPPED_UNSUPPORTED_STORE`).
     * Sinon, génération/extraction du code produit (redaction stricte dans tous les logs : `XXXX...YYYY`), puis activation en 2 étapes sur `GOAT_REDEEM_URL` via `src/store/planet/goatRedeem.ts` (saisie du code → `Continue` → bouton explicite `Redeem` → confirmation de succès).
     * Détection de défi Cloudflare Turnstile : **aucun contournement automatique** ; pause noVNC si `REMOTE_UI_ENABLED=1`, sinon retour propre `CAPTCHA_BLOCKED`.
   * **`OTHER` :** ignoré sans interaction (`SKIPPED_UNSUPPORTED_STORE`).
4. **Sauvegarde des cookies** (`planet`, et `goat` lorsqu'une activation a été tentée).

---

## 5. Stratégie Anti-Détection & Furtivité (Stealth)

### 5.1. Masquage Navigateur & Empreinte (Patchright + Chrome + iGPU)
* **Patchright + Google Chrome réel :** `patchright` (`1.61.1`) avec `channel: "chrome"` patche nativement les fuites CDP et `navigator.webdriver`.
* **Mode Headful obligatoire :** exécution dans `Xvfb` (`PLAYWRIGHT_HEADFUL=1`, `headless: false`).
* **Accélération Matérielle GPU (`BROWSER_GPU_MODE` + `BROWSER_ANGLE_BACKEND`) :**
  * `BROWSER_ANGLE_BACKEND=auto` détecte le vendeur PCI sur les nœuds `/dev/dri/renderD*` réellement accessibles (`hasAccessibleRenderNode`) : **AMD (`0x1002`) → `vulkan`**, **Intel (`0x8086`) → `gl-egl`**, repli sûr sur `gl-egl`.
  * En mode `auto`, l'injection des flags ANGLE est conditionnée à la présence effective d'un render node accessible.
  * Suppression du flag obsolète `--disable-setuid-sandbox` (`--no-sandbox` conservé pour Docker/K8s non privilégié).
  * Contrôle automatisable via `runSannysoftCheck` (détection explicite de *SwiftShader*, *llvmpipe*, *softpipe*, absence de contexte WebGL et `WebDriver`).
* **Cohérence d'empreinte :** `locale: "fr-FR"`, `timezoneId: "Europe/Paris"`, viewport natif (`viewport: null` en mode headful avec taille de fenêtre cohérente), profil persistant (`PROFILE_DIR`).
* **Mémoire partagée (`/dev/shm`) :** volume `emptyDir` Memory `2Gi` sur Kubernetes ; `--disable-dev-shm-usage` activé uniquement si `USE_DEV_SHM=false`.

### 5.2. Comportement Humain (`packages/patchright-kit/src/human.ts`)
* **Trajectoires :** classe `Humanizer` scopée par page (`WeakMap`), loi de Fitts + profil de vitesse *minimum-jerk*, courbes de Bézier cubiques avec léger overshoot.
* **Clics sécurisés :** `computeSafeTargetPoint` avec marge adaptative sur les petits boutons.
* **Frappe & navigation :** frappe caractère par caractère avec jitter gaussien, scroll progressif à la molette, pauses gaussiennes.

---

## 6. Observabilité & Debug "Agent-Ready"

### 6.1. Logs Structurés (JSON Lines)
Émis simultanément sur `stdout` et dans `artifacts/<run_id>/events.jsonl` (avec écouteurs `pageEvents.ts` : `console`, `pageerror`, `crash`, `close`, `disconnected`, `requestfailed`) :

```json
{
  "timestamp": "2026-12-30T11:52:09.177Z",
  "run_id": "run-20261230-115208-7bb3",
  "step": "KEEPALIVE_START",
  "status": "START",
  "message": "Starting keep-alive for 3 store(s): odysseus, planet, goat",
  "data": {
    "stores": ["odysseus", "planet", "goat"],
    "cookies_file": "/app/secrets/cookies.json"
  }
}
```

### 6.2. Bundle d'artefacts en cas d'échec (ou mode verbose)
Généré automatiquement par `DiagnosticsCollector` :
1. **Snapshot DOM nettoyé (`.html`)** (sans `<script>`, `<style>` ni gros `<svg>` inline).
2. **Arbre d'accessibilité ARIA (`.aria.yaml`)** via `page.locator("body").ariaSnapshot()`.
3. **Capture d'écran pleine page (`.png`)** horodatée (`animations: "disabled"`).
4. **Trace Patchright (`trace.zip`)** : opt-in hors `LOG_LEVEL=info` (`TRACE_ENABLED`), sauvegardée automatiquement sur erreur ou en `trace`.

---

## 7. Configuration & Sécurité

**Aucune donnée sensible, URL réelle, domaine réel, marque ni sélecteur propriétaire ne doit être commité dans le dépôt.**

* **Variables d'environnement** (`.env` en local, K8s Secrets en production).
* **Fichier JSON de configuration** (résolu dans l'ordre : `STORE_CONFIG_FILE` → `/config/store.json` → `/app/secrets/store.json` → `./secrets/store.json` → `./store.json`). C'est l'emplacement recommandé pour `stores.{odysseus,planet,goat}` (URLs, `keepAliveUrl`, `redeemUrl`, `cookieDomains`, sélecteurs vérifiés, `streamingExcludeSelector`, `platformPatterns`).
* **Masquage automatique :** tous les secrets (`ODYSSEUS_*`/`STORE_*`, `PLANET_*`, `GOAT_*`, `SESSION_COOKIES_B64`, `REMOTE_UI_PASSWORD`), codes TOTP, valeurs de cookies et codes de rédemption `goat` (`XXXX...YYYY`) sont redactés dans les logs.

### Variables d'environnement principales

| Variable | Description | Obligatoire | Défaut |
| :--- | :--- | :--- | :--- |
| `STORE_CONFIG_FILE` | Chemin explicite vers `store.json` (prioritaire) | Non | — |
| `ODYSSEUS_ENABLED` | Active le store principal `odysseus` | Non | `true` |
| `ODYSSEUS_STORE_URL` | URL de base d'`odysseus` *(fallback: `TARGET_STORE_URL`)* | Oui pour `odysseus` | `""` (skip si vide) |
| `ODYSSEUS_FREE_GAMES_PATH` | Chemin/URL jeux gratuits *(fallback: `TARGET_FREE_GAMES_PATH`)* | Non | — |
| `ODYSSEUS_LOGIN_URL` | URL de connexion explicite `odysseus` | Non | — |
| `ODYSSEUS_KEEPALIVE_URL` | URL visitée lors du keep-alive `odysseus` | Non | `ODYSSEUS_STORE_URL` |
| `ODYSSEUS_COOKIE_DOMAINS` | Domaines cookies (CSV) pour le bilan de santé `odysseus` | Non | depuis `store.json` |
| `ODYSSEUS_LOGIN` / `ODYSSEUS_PASSWORD` / `ODYSSEUS_TOTP_SECRET` | Identifiants & 2FA `odysseus` *(fallbacks: `STORE_*`)* | Non si cookies valides (Secret) | — |
| `PLANET_ENABLED` | Active le portail secondaire `planet` | Non | `true` |
| `PLANET_STORE_URL` | URL de la page d'offres `planet` | Oui pour `planet` | `""` (skip si vide) |
| `PLANET_KEEPALIVE_URL` | URL de keep-alive `planet` | Non | `PLANET_STORE_URL` |
| `PLANET_COOKIE_DOMAINS` | Domaines cookies (CSV) pour `planet` | Non | depuis `store.json` |
| `PLANET_LOGIN` / `PLANET_PASSWORD` / `PLANET_TOTP_SECRET` | Identifiants & 2FA optionnels `planet` | Non si cookies valides (Secret) | — |
| `PLANET_TITLE_FILTER` | Filtre CSV de titres pour `planet-run` | Non | — |
| `PLANET_SCAN_ONLY` | Scan `planet` seul sans réclamation | Non | `false` |
| `PLANET_DRY_RUN` | Override `DRY_RUN` spécifique à `planet-run` | Non | `DRY_RUN` |
| `PLANET_RETRY_COLLECTED_GOAT` | Retente l'extraction/activation de codes `goat` déjà collectés | Non | `false` |
| `GOAT_ENABLED` | Active la boutique compagnon `goat` | Non | `true` |
| `GOAT_STORE_URL` | URL de base `goat` | Non | `""` |
| `GOAT_KEEPALIVE_URL` | URL de keep-alive `goat` | Non | `GOAT_STORE_URL` |
| `GOAT_REDEEM_URL` | URL d'activation des codes produits `goat` | Oui pour redeem `goat` | `""` (skip si vide) |
| `GOAT_COOKIE_DOMAINS` | Domaines cookies (CSV) pour `goat` | Non | depuis `store.json` |
| `GOAT_LOGIN` / `GOAT_PASSWORD` / `GOAT_TOTP_SECRET` | Identifiants & 2FA optionnels `goat` | Non si cookies valides (Secret) | — |
| `KEEPALIVE_ON_START` | Exécute le keep-alive **en première action** de `src/index.ts` | Non | `true` |
| `KEEPALIVE_STORES` | Stores ciblés (`auto`, `all`, ou liste CSV) | Non | `auto` |
| `KEEPALIVE_EXPIRY_WARN_DAYS` | Seuil d'alerte d'expiration des cookies (jours) | Non | `7` |
| `KEEPALIVE_FAIL_ON_EXPIRED` | Code retour erreur sur `session:keepalive` si session expirée | Non | `true` |
| `SESSION_COOKIES_FILE` | Fichier de cookies fusionné (`0600`, gitignoré) | Non | `./secrets/cookies.json` |
| `SESSION_COOKIES_B64` | Fallback JSON Base64 des cookies | Non (Secret) | — |
| `SESSION_TARGET` | Store ciblé par `session:init` | Non | `odysseus` |
| `SESSION_ISOLATED` | Profil temporaire isolé pour `session:init` | Non | `false` (`odysseus`), `true` (`planet`/`goat`) |
| `SESSION_RESET_COOKIES` | Supprime explicitement `cookies.json` avant `session:init` | Non | `false` |
| `SESSION_INIT_TIMEOUT` | Délai max de `session:init` | Non | `10m` |
| `COOKIE_EXCLUDE_DOMAINS` | Domaines parasites purgés au merge (`none` désactive) | Non | liste par défaut |
| `AGE_GATE_BIRTHDATE` | Date de naissance majeure (`YYYY-MM-DD`, `>= 18 ans`) | Non | `1990-01-01` |
| `CLAIM_FREE_GAMES` | Active la réclamation après le scan | Non | `true` |
| `SCAN_VISIT_PRODUCT_PAGES` | Visite les fiches produit en lecture seule lors du scan `odysseus` | Non | `true` |
| `DRY_RUN` | Arrêt avant validation finale | Non | `true` |
| `TRUST_DEVICE` | Coche « se souvenir de cet appareil » en 2FA | Non | `true` |
| `HUMANIZE` | Active `Humanizer` | Non | `true` |
| `PROFILE_DIR` / `ARTIFACTS_DIR` / `ARTIFACTS_RETENTION_RUNS` | Persistance profil et rotation des artefacts | Non | `./user_data` / `./artifacts` / `20` |
| `PLAYWRIGHT_HEADFUL` | Mode headful sous `Xvfb` | Non | `1` |
| `BROWSER_GPU_MODE` | Mode GPU (`hardware`, `auto`, `software`) | Non | `hardware` |
| `BROWSER_ANGLE_BACKEND` | Backend ANGLE (`auto`, `vulkan`, `gl-egl`, `gl`, `swiftshader`) | Non | `auto` |
| `USE_DEV_SHM` | Désactive `--disable-dev-shm-usage` si `true` | Non | `true` |
| `RUN_SANNYSOFT_CHECK` | Audit SannySoft au démarrage | Non | `false` |
| `TRACE_ENABLED` | Active l'enregistrement `trace.zip` | Non | `false` (`info`), `true` (`debug`/`trace`) |
| `REMOTE_UI_ENABLED` / `REMOTE_UI_PORT` / `REMOTE_UI_PASSWORD` / `REMOTE_UI_PUBLIC_URL` | Relais noVNC optionnel (`:6080`) | Non | `0` / `6080` / — |
| `HUMAN_INTERVENTION_TIMEOUT` / `NOTIFY_WEBHOOK_URL` | Timeout d'intervention humaine et webhook JSON | Non | `5m` / — |
| `LOG_LEVEL` / `STARTUP_JITTER_MAX` | Niveau de log et jitter anti-périodicité | Non | `info` / `0s` |

---

## 8. Déploiement Kubernetes & Conteneurisation

### 8.1. Image Docker multi-stage
* **Stage builder (`node:22-bookworm`) :** `npm ci` + `npm run build` (build `@rdartus/patchright-kit` puis `store-relay`).
* **Stage runtime (`ghcr.io/rdartus/patchright-gpu-runtime`) :** Google Chrome (`patchright@1.61.1`), `xvfb`, `x11vnc`, `novnc`, `websockify` (`EXPOSE 6080`), drivers iGPU Intel/AMD (VA-API / Mesa / Vulkan), **sans `pandoc`**, `entrypoint.sh` paramétrable (`APP_ENTRY`).
* **Usage local :** `compose.yaml` (`./user_data:/app/profile`, `./artifacts:/app/artifacts`, `./secrets:/app/secrets`, `127.0.0.1:6080:6080`) + override Linux `compose.gpu.yaml` (`/dev/dri/renderD128`, `group_add: [44, 109, 104]`).
* **CI :** `.github/workflows/ci.yml` (`verify`, `publish-kit`, `publish-runtime`, `docker`) + `renovate.json`.

### 8.2. Exigences du Pod / `CronJob` Kubernetes
* **Planification :** `CronJob` (`timeZone: "Europe/Paris"`, `concurrencyPolicy: Replace`, exécution hebdomadaire + `STARTUP_JITTER_MAX`).
* **Accès iGPU :** `hostPath: /dev/dri/renderD128` + `securityContext.supplementalGroups: [44, 109, 104]`.
* **Mémoire partagée :** `emptyDir` (`medium: Memory`, `sizeLimit: 2Gi`) sur `/dev/shm`.
* **Stockage Persistant (PVC) :** `/app/profile`, `/app/artifacts` et **`/app/secrets`** (indispensable pour conserver les cookies rafraîchis par le keep-alive entre les runs hebdomadaires).
* **Manifestes disponibles :** `k8s/cronjob.yaml`, `k8s/cronjob-keepalive.example.yaml`, `k8s/helm-values.example.yaml`, `k8s/configmap.example.yaml`, `k8s/secret.example.yaml`, `k8s/pvc.yaml`, `k8s/service-remote-ui.example.yaml` (`ClusterIP :6080`, VPN/SSO uniquement).

---

## 9. Structure Cible du Dépôt GitHub

```text
store-relay/
├── sp_cifications_et_architecture_store_relay.md
├── package.json / package-lock.json
├── tsconfig.json
├── .env.example                       # Template env avec placeholders (*.example.com)
├── store.example.json                 # Template sélecteurs & platformPatterns génériques
├── Dockerfile                         # Hérite de RUNTIME_IMAGE (patchright-gpu-runtime)
├── compose.yaml                       # Run local + port 127.0.0.1:6080 + ./secrets
├── compose.gpu.yaml                   # Override Linux iGPU (/dev/dri/renderD128)
├── docker-bake.hcl                    # Cibles runtime, runtime-local, default, local
├── renovate.json
├── .github/workflows/ci.yml           # verify + publish-kit + publish-runtime + docker
├── secrets/                           # (gitignored) cookies.json (0600), store.json réel
├── k8s/
│   ├── helm-values.example.yaml       # CronJob + /dev/dri/renderD128 + PVC secrets
│   ├── cronjob.yaml                   # Manifeste K8s principal (keep-alive first + all stores)
│   ├── cronjob-keepalive.example.yaml # CronJob keep-alive autonome optionnel
│   ├── service-remote-ui.example.yaml # Service ClusterIP :6080 (VPN/SSO uniquement)
│   ├── configmap.example.yaml         # Surcharge optionnelle /config/store.json
│   ├── secret.example.yaml            # Template secrets (URLs, Login, MDP, TOTP)
│   └── pvc.yaml                       # Volumes profil, artefacts et secrets
├── packages/
│   └── patchright-kit/                # @rdartus/patchright-kit@1.2.0
│       ├── package.json / tsconfig.json / README.md
│       ├── runtime/
│       │   ├── Dockerfile             # Image commune patchright-gpu-runtime (sans pandoc)
│       │   └── entrypoint.sh          # Xvfb + x11vnc/noVNC opt. + forwarding signaux
│       └── src/                       # config, gpu, browser, nav, human, auth/*, observability/*
├── src/
│   ├── index.ts                       # 1. keep-alive -> 2. odysseus -> 3. planet (+ goat)
│   ├── session-init.ts                # CLI interactif de capture multi-store (noVNC + sync 2s)
│   ├── session-check.ts               # CLI d'inspection/prune/merge/export --b64
│   ├── session-keepalive.ts           # Keep-alive réutilisable & CLI autonome
│   ├── planet-run.ts                  # Runner dédié au portail planet (+ goat)
│   └── store/
│       ├── stores.ts                  # Registre générique (odysseus, planet, goat)
│       ├── auth.ts                    # Authentification mutualisée (loginTrigger + profileMenu)
│       ├── config.ts                  # Config multi-store + lookup secrets/store.json
│       ├── selectors.ts               # Sélecteurs génériques (odysseus)
│       ├── priceGuard.ts              # Parsing strict -100% / 0,00 € (fail-closed)
│       ├── scanner.ts                 # Scan lecture seule odysseus + scan-report.json
│       ├── ageGate.ts                 # Gestion vérification d'âge (> 18 ans)
│       ├── checkout.ts                # Checkout sécurisé + DRY_RUN + claim-report.json
│       └── planet/
│           ├── selectors.ts           # Sélecteurs génériques & platformPatterns configurables
│           ├── scanner.ts             # Scan catalogue planet + planet-scan-report.json
│           ├── goatRedeem.ts          # Activation code 2 étapes sur goat + redaction
│           └── claimer.ts             # Orchestration claim planet/odysseus/goat + rapports
└── tests/
    ├── core.unit.test.ts              # Config, secrets, GPU auto, locks, DOM, Bézier, SannySoft
    ├── totp.unit.test.ts              # Vecteurs RFC 6238 Appendix B + Base32
    ├── session-and-intervention.unit.test.ts # Cookies file/b64, inspection, clearDir
    ├── multi-store-cookies.unit.test.ts # Merge multi-store, santé, config, keep-alive isolé
    ├── price-guard.unit.test.ts       # Prix, remises, faux gratuits, extraction cartes
    ├── age-gate-and-checkout.unit.test.ts # parseBirthdate, matchers FR/EN
    ├── integration.e2e.test.ts        # E2E login, 2FA, cookies, captcha, scan
    ├── v6-checkout.e2e.test.ts        # E2E VaultOfferCard, age gate, iframe checkout, DRY_RUN
    └── planet-and-goat.e2e.test.ts    # E2E planet scan/claim, goat 2 étapes, Turnstile, skip disabled
```

---

## 10. Feuille de Route & État d'avancement (`v0` → `v9`)

| Version | Statut | Titre | Périmètre principal | Critère clé de validation |
| :--- | :--- | :--- | :--- | :--- |
| **`v0`** | Fait | Socle & Login Simple | TS/Patchright, profil persistant, `Singleton*`, login simple | Login OK + skip au 2e run |
| **`v1`** | Fait | Observabilité "Agent-Ready" | DOM nettoyé, `.aria.yaml`, PNG horodaté, `trace.zip`, rotation | Bundle complet exploitable par agent IA |
| **`v2`** | Fait | Furtivité Avancée | `Humanizer` + audit SannySoft + variance viewport & `/dev/shm` | `webdriverPassed=true` |
| **`v3`** | Fait | Conteneurisation, Remote UI & K8s | `Dockerfile`, `entrypoint.sh`, Compose, CI, K8s, cookies | noVNC `200`, skip login validé *(K8s iGPU à valider sur cluster)* |
| **`v4`** | Fait | 2FA / TOTP | RFC 6238 natif (`node:crypto`) et écran 2FA | 18/18 vecteurs RFC 6238 verts |
| **`v5`** | Fait | Scanner & Garde-fou Prix | Scan lecture seule, *fail-closed*, `scan-report.json` | 58/58 tests verts + scan réel |
| **`v6`** | Fait | Age Gate & Checkout `0 €` | `VaultOfferCard`, Age Gate React Aria `> 18 ans`, double contrôle prix, modale UE | 69/69 tests verts + validations réelles (`offre > 18 ans`, `DLC payant`, `offre gratuite`) |
| **`v7`** | Fait | Extraction Mutualisée | `@rdartus/patchright-kit@1.0.0`, image runtime commune & migration `automate-wx` | 69/69 tests + runtime sans `pandoc` |
| **`v8`** | Fait | Multi-store, `planet`/`goat` & GPU Auto | `@rdartus/patchright-kit@1.2.0` (`gpu.ts` AMD Vulkan / Intel EGL, `hasAccessibleRenderNode`, suppression `--disable-setuid-sandbox`), merge cookies v2, `session-init` isolé avec auto-sync 2 s, `session-keepalive`, scanner/claimer `planet` + redeem `goat` 2 étapes | `100/100` tests + keep-alive live `3/3 AUTHENTICATED` + claims live validés |
| **`v9`** | Fait | Keep-Alive First, Noms de code & Zéro fuite (`0.9.0`) | Keep-alive exécuté en **première action** isolée (`KEEPALIVE_ON_START=true`), tous stores activés par défaut (`*_ENABLED=false` pour désactiver), renommage complet en `odysseus`/`planet`/`goat`, externalisation intégrale des URLs/domaines/sélecteurs réels dans `./secrets/store.json`, nettoyage de l'historique git | `101/101` tests + leak check **0 match** + `session:check` `3/3 OK` + smoke test Docker live `DRY_RUN=true` **`SUCCESS`** |
