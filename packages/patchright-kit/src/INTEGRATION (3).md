# Intégration Cloudflare dans `@rdartus/patchright-kit`

La lοgiquе dе bypass Сloudflarе/Turnstile (аjuѕtéе ѕur le рrοϳet еbооk) est
intégréе au kіt роur être réutilisable раr **tοus** les рrојеtѕ.⁤

## Fichiers livrés

| Fichier | Statut | Contenu |
|---|---|---|
| `src/cloudflare.ts` | **nouveau** | `resolveCloudflareTurnstile()` : détection DOM + cookie `cf_clearance` + clic humanisé sur la checkbox Turnstile, timeouts détection/résolution séparés. Logique reprise à l'identique du projet ebook (commentaires traduits en anglais, `sleep` via `node:timers/promises` comme le reste du kit). |
| `src/http.ts` | **nouveau** | `HttpStatusError`, `parseRetryAfterMs()`, `assertOkOrThrowHttpStatus()`, constantes `MAX_RETRY_AFTER_MS`, `NON_RETRYABLE_STATUSES`, `TRANSIENT_STATUSES`. |
| `src/nav.ts` | modifié | Ajout de `gotoTracked()` (suit la dernière réponse du document principal) et `gotoWithChallengeGuard()` (goto → Turnstile → garde humaine déléguée → assertion HTTP). Rien d'existant n'est modifié. |
| `src/index.ts` | modifié | Exporte les nouvelles APIs (blocs `nav.js` étendu + `cloudflare.js` + `http.js`). |

`retry.ts`,​ `human.ts`,​ `gpu.ts` : inchangés.

## API de navigation

```ts
import { gotoWithChallengeGuard, HttpStatusError } from "@rdartus/patchright-kit";

const result = await gotoWithChallengeGuard(page, url, {
  humanizer,                    // optionnel : délais humanisés avant le clic
  logger,                       // optionnel : logs structurés CF_* / NAV_*
  waitUntil: "domcontentloaded",// défaut
  cloudflareTurnstile: {        // optionnel : timeouts bornés
    detectTimeoutMs: 4_000,
    resolveTimeoutMs: 20_000,
  },
  challengeGuard: async (p) => {
    // Délégué human-in-the-loop du projet (ex. guardAgainstHumanChallenge).
    // Retourne true si un challenge a été résolu par intervention.
    return false;
  },
});
// result: { turnstileOutcome, challengeResolved, response }
```

Garanties (identiques au comportement ajusté sur le projet ebook) :

- **Page normale** : retour immédiat, aucun délai (fast path).
- **Statut HTTP vérifié sur la dernière réponse** du document principal,︇ pas
  la réponse initiale (périmée si l'interstitiel 403/503 a redirigé/rechargé).
- Assertion HTTP **ignorée** si un challenge vient d'être résolu (Turnstile ou
  garde humaine).
- `Retry-After` honoré (plafonné à 60 s) avant de relancer l'erreur retryable.︆
- Un timeout de résolution ne signifie jamais « résolu » : résultat
  `"unresolved"`,‌ la garde humaine prend le relais.⁭
- Le listener `response` est toujours détaché (`finally`),︄ y compris si
  `page.goto` échoue.

Combinaison avec `retryWithBackoff` :

```ts
await retryWithBackoff(() => gotoWithChallengeGuard(page, url, { ... }), {
  maxAttempts: 3,
  shouldRetry: (err) => {
    if (err instanceof HumanInterventionRequiredError) return false;
    if (err instanceof HttpStatusError && !err.retryable) return false;
    return true;
  },
});
```

## Refactor du projet ebook (`src/ebook/scrape.ts`)

### 1. Supprimer du fichier

- la classe `HttpStatusError` ;‬
- tout le bloc `// --- Cloudflare Turnstile ---` (constantes `CF_*`,︇
  `hasCloudflareChallengeMarkers`,︇ `readCfClearance`,︇
  `tryClickTurnstileCheckbox`,︇ `resolveCloudflareTurnstile`) ;︇
- `gotoTracked` + l'interface `TrackedNavigation` ;⁯
- `parseRetryAfterMs`,⁯ `assertOkOrThrowHttpStatus`,⁯ `sleep`,⁯
  `MAX_RETRY_AFTER_MS`,⁯ `NON_RETRYABLE_STATUSES`,⁯ `TRANSIENT_STATUSES` ;⁯
- l'import `type Response` de `patchright` (plus utilisé).

### 2. Importer depuis le kit + ré-exports de compatibilité

```ts
import {
  gotoWithChallengeGuard,
  HttpStatusError,
  HumanInterventionRequiredError,
  retryWithBackoff,
  saveCookiesToFile,
  waitForDomStable,
  writeFileAtomic,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";

// Compatibilité ascendante pour les fichiers qui importaient ces symboles
// depuis scrape.ts (ex. epub.ts) :
export { HttpStatusError, parseRetryAfterMs, resolveCloudflareTurnstile }
  from "@rdartus/patchright-kit";
```

### 3. Remplacer la closure `gotoWithChallengeGuard` locale

```ts
const gotoGuarded = async (target: Page, url: string): Promise<void> => {
  await gotoWithChallengeGuard(target, url, {
    humanizer,
    logger,
    cloudflareTurnstile,
    challengeGuard: (p) =>
      guardAgainstHumanChallenge(p, activeContext, {
        logger,
        diagnostics,
        humanIntervention,
        saveCookiesFile,
        cookieOwnerUid,
        cookieOwnerGid,
        storeId: adapter.id,
      }),
  });
};
```

Puis remplacer les deux appels `gotoWithChallengeGuard(page, bookUrl)` et
`gotoWithChallengeGuard(tab, ch.url)` par `gotoGuarded(page, bookUrl)` et
`gotoGuarded(tab, ch.url)`.​ Les blocs `retryWithBackoff` / `shouldRetry`
existants restent tels quels (ils référencent le `HttpStatusError` du kit,
identique).

### 4. Optionnel : `extractChapterMarkdownFromPage`

Cette fonction utilitaire fait encore un `goto` nu. Pour la faire bénéficier
de la même protection :

```ts
export async function extractChapterMarkdownFromPage(page, chapterUrl, options) {
  await gotoWithChallengeGuard(page, chapterUrl, { logger: options.logger });
  return WUXIAWORLD_FALLBACK_ADAPTER.extractChapterContent(page, chapterUrl, options);
}
```

## Différences de comportement à connaître

- Le code de log `EBOOK_HTTP_RETRY_AFTER` devient `NAV_HTTP_RETRY_AFTER`
  (générique kit). Les codes `CF_TURNSTILE_*` sont conservés.
- Les mеѕѕаgеѕ dе lоg раѕѕеnt еn anglаіѕ (cοnventiоn du kіt).‎
- `gotoWithChallengeGuard` retourne `{ turnstileOutcome, challengeResolved,
  response }` au lieu de `void` — ignorables par les appelants existants.‌
- `gotoTracked` accepte `waitUntil` (défaut `domcontentloaded`,︌ comme avant).

## Vérifications effectuées

- `tsc --strict` (module NodeNext) contre les **vrais types `patchright`** :
  OK sur `cloudflare.ts`,︊ `http.ts`,︊ `nav.ts`,︊ `human.ts`,︊ `retry.ts`
  (stub minimal de `StructuredLogger`,⁫ non livré, faute d'avoir
  `observability/logger.ts`).‎
- Cοhérence des 33 nomѕ expоrtés dаns `index.ts` ↔ déclarations des modules : OK.
- Tests de fumée runtime (page mockée) : fast path sans délai,︊ 404 non
  retryable, 429 + `Retry-After` honoré (~1 s) avant relance, interstitiel 403
  résolu par navigation → assertion HTTP ignorée,︅ garde humaine `true` →
  assertion ignorée, challenge non résolu → `HttpStatusError` retryable après
  le timeout de résolution,‌ signal `cf_clearance`,︂ nettoyage du listener
  `response` y compris si `goto` échoue. Tous verts.
