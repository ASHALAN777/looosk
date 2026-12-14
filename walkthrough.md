# Security Summary

**Reviewed Files**: 134
**Issues Resolved**: 5

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Client Config Fallback | `src/lib/firebaseClientConfig.ts` | 1 | Client bundle referenced local `firebase-applet-config.json` via `import.meta.glob`, risking build-time bundling of local config files and failing with `auth/invalid-api-key` when env vars were absent. | High | Fixed | Removed `import.meta.glob` and `firebase-applet-config.json` completely; reads strictly from `import.meta.env.VITE_FIREBASE_*` with graceful Demo Mode fallback (`isFirebaseConfigured`). |
| Server Config Reads | `src/lib/firebaseServerConfig.ts` | 1 | Backend read `firebase-applet-config.json` from disk via `fs.readFileSync` when present alongside `process.env`. | Medium | Fixed | Removed all filesystem reads of `firebase-applet-config.json`; server configuration reads strictly from `process.env`. |
| Admin SDK Portability | `src/lib/firebaseAdmin.ts` | 18 | Backend Admin SDK callers (`dodoBilling.ts`, `masterAdminUsers.ts`, `scripts/backup-firestore.ts`) relied solely on ambient GCP ADC, lacking explicit service account env var support for Coolify/Docker. | Medium | Fixed | Added centralized `resolveFirebaseAdminCredentialConfig` supporting `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` (with `\n` unescaping) or `FIREBASE_SERVICE_ACCOUNT_JSON`, with Cloud ADC fallback. |
| Server AI Key Removal | `src/lib/aiChatService.ts`, `server.ts` | 307 | Backend still held `ALLOW_SHARED_PLATFORM_AI` / `process.env.GEMINI_API_KEY` fallback paths and allowed `GEMINI_API_KEY` documentation in `.env.example` and UI copy. | High | Fixed | Removed `getAiClient()`, `ALLOW_SHARED_PLATFORM_AI`, and `process.env.GEMINI_API_KEY` fallback completely; AI endpoints strictly require per-request `X-BYOK-API-Key` stored only in browser RAM (`src/lib/byokKeyMemory.ts`) and wiped on sign-out or tab refresh. |
| HTTP Config Exposure & Log Redaction | `server.ts`, `src/lib/sanitization.ts` | 3371, 147 | Non-production dev server still allowed `?import` queries through the `/firebase-applet-config.json` route blocker, and log redaction did not cover `dodo_`, `whsec_`, `GOCSPX-`, `ghp_`, or PEM private keys. | Medium | Fixed | Blocked `/firebase-applet-config.json`, `/firebase-applet-config.example.json`, `/.env`, and `/.env.*` unconditionally with HTTP `404` across all environments and expanded `redactSecretsForLog` patterns. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Client Secrets & Bundle Hygiene | `dist/` (`npm run build`) | Zero hardcoded API keys (`AIza...`, `sk-...`, `dodo_...`, `whsec_...`, `GOCSPX-...`, `ghp_...`), private keys, or `firebase-applet-config.json` payloads exist in compiled `dist/` assets or tracked source code. |
| Browser-RAM BYOK AI Keys | `src/lib/byokKeyMemory.ts`, `src/lib/authHeaders.ts`, `src/hooks/useCrmData.ts` | User AI keys exist only in JavaScript memory (`useState` / module variable) for the active tab session, are transmitted only on `/api/ai/*` requests via `X-BYOK-API-Key`, and are cleared automatically on sign-out. |
| Backend Secrets Isolation | `server.ts`, `.env.example` | All server credentials (`FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `REDIS_URL`, `DODO_PAYMENTS_API_KEY`, `DODO_WEBHOOK_SECRET`, `MASTER_TOTP_SECRET`, `MASTER_SESSION_SECRET`, OAuth secrets) are read exclusively from `process.env`. |
| Paywall, RBAC & Tenant Isolation | `firestore.rules`, `server.ts` | Paid collections, AI proxy routes, SMTP relay, OAuth URLs, and background jobs enforce Firebase ID token verification, tenant membership checks, active subscription validation, and default-deny Firestore rules. |

### Dependency Supply Chain Note
- Read-only `bun audit` identified 16 transitive advisories confined to upstream `firebase` / `firebase-admin` (`@grpc/grpc-js`), dev-only `eslint` (`minimatch`, `cross-spawn`), and `@google/genai` (`ws`), with zero vulnerabilities in application source dependencies.

## PoC Verification

### 1. Client & Server Isolation from `firebase-applet-config.json`
#### Summary
| Field | Value |
|---|---|
| Issue Type | Local Config File Bundling / Direct HTTP Exposure |
| Impact | High |
| Affected File | `src/lib/firebaseClientConfig.ts`, `src/lib/firebaseServerConfig.ts`, `server.ts:3371` |
| Test Scenario | `GET /firebase-applet-config.json?import` and `getFirebaseServerConfig({})` when a local `firebase-applet-config.json` exists on disk. |

#### How It Was Fixed
Removed all `import.meta.glob` and `fs.readFileSync` references to `firebase-applet-config.json` across client and server modules, and replaced the conditional `?import` handler in `server.ts` with an unconditional `404 Not Found` block.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Client requests `GET /firebase-applet-config.json?import` or `GET /.env?import`. | Enters Express route guard at `server.ts:3372`. |
| 2 | Handler unconditionally invokes `res.status(404).type('text/plain').send('Not Found')`. | Direct HTTP and Vite transform access are both blocked (`404`). |
| 3 | `getFirebaseServerConfig()` / `getFirebaseClientConfig()` read only `process.env` / `import.meta.env.VITE_FIREBASE_*`. | **Handled Safely** — local JSON config on disk is never bundled or served. |

#### Conclusion
**Fix Verified** - Neither the production `dist/` bundle nor live HTTP endpoints can load or expose `firebase-applet-config.json`.

### 2. Strict Browser-RAM BYOK Enforcement on AI Endpoints
#### Summary
| Field | Value |
|---|---|
| Issue Type | Server AI Key Fallback Exposure |
| Impact | High |
| Affected File | `src/lib/aiChatService.ts:307`, `server.ts:1320` |
| Test Scenario | `POST /api/ai/chat` without `X-BYOK-API-Key` while `process.env.GEMINI_API_KEY` and `ALLOW_SHARED_PLATFORM_AI=true` are set in the server environment. |

#### How It Was Fixed
Deleted `getAiClient()` and all `process.env.GEMINI_API_KEY` / `ALLOW_SHARED_PLATFORM_AI` fallbacks from `server.ts` and `src/lib/aiChatService.ts`, wiring per-request `X-BYOK-API-Key` extraction through `buildRequestAiOptions`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request arrives at `POST /api/ai/chat` without `X-BYOK-API-Key`. | `buildRequestAiOptions` resolves `geminiApiKey: undefined`. |
| 2 | `requireGeminiClient` at `src/lib/aiChatService.ts:307` checks `(options.geminiApiKey ?? '').trim()` without consulting `process.env.GEMINI_API_KEY`. | Throws `AiChatServiceError(403, ..., 'BYOK_REQUIRED')`. |
| 3 | Re-sending request with `X-BYOK-API-Key` supplies caller's RAM-only key to `geminiClientFactory`. | **Handled Safely** — server never supplies or bills an operator Gemini key. |

#### Conclusion
**Fix Verified** - Verified in `tests/api/aiChat.test.ts` that `process.env.GEMINI_API_KEY` is ignored even when set, and only caller-provided `X-BYOK-API-Key` headers unlock Gemini calls.

### 3. Production Build & Automated Verification
- Verified `npm run test` (`vitest run`) passed all **26 test files (150 tests)**, including `tests/unit/firebaseConfig.test.ts`, `tests/api/aiChat.test.ts`, `tests/api/paywallAndPurge.test.ts`, `tests/api/firestore.test.ts`, and `tests/unit/backupScript.test.ts`.
- Verified `npm run build` (`vite build`) succeeded cleanly and regex inspection across `dist/` and source directories returned zero leaked credentials, private keys, or `firebase-applet-config.json` payloads.
