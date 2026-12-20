# Subscription Sync, Read-Only Mode, Queue Panel & Master Console Audit Plan

Resolve end-to-end entitlement activation, display, and lifecycle bugs across billing webhooks, Master Admin Free Giveaways, read-only CRM access, checkout return redirects, and transient quota handling while removing all leftover initial free-trial copy.

## User Review & Critical Decisions

> [!IMPORTANT]
> The following decisions are confirmed from your clarification responses and lock the product behavior:
>
> - **Confirmed Decision 1 — Unpaid Read-Only CRM Mode**: Workspaces without an active paid pass or admin grant allow verified members to browse CRM views (Dashboard, Pipeline, Contacts, Companies, Quotes, Activities, Reports, and Settings) in read-only mode with a persistent upgrade banner, while mutations, BYOS cloud sync, and BYOK AI stay paused until a pass activates.
> - **Confirmed Decision 2 — Checkout Return Sync**: When returning from Dodo checkout (including `?payment_id=...&status=succeeded&email=...`), the app strips query parameters cleanly to `/`, opens the main Dashboard, displays a payment confirmation toast, and polls briefly to synchronize the newly settled pass.
> - **Confirmed Decision 3 — Workspace Inspector History**: Inside the Master Console Workspace Inspector drawer, active and queued entitlements render first, with historical refunded, expired, and overridden items organized in a collapsible section.

- **Zero Initial Free Trial**: New unpaid workspaces start immediately in `unactivated` read-only mode with zero automatic trial period; the 5-day post-expiry grace window (`expiresAt + 5 days`) remains strictly scoped to all 5 paid passes (and paid/admin passes derived from them).
- **Top-of-Queue Refund Ordering**: When multiple passes are stacked chronologically, only the newest/top pass in the queue (if Multi-Year and within 14 days of purchase) is eligible for instant self-serve refund so underlying passes cannot be pulled out prematurely.

## 1. Overview & Core Concept

- **Root Causes Uncovered**:
  - **Giveaway Queue & Ledger Gaps**: Master Admin plan grants currently supersede running passes instead of queueing sequentially at the tail, omit link/seat fields (`entitlementId`, `billingCategory`, `seatsGranted`) on ledger entries, and perform a Firestore transaction write before reading member/entitlement subcollections when provisioning a brand-new workspace.
  - **Strict Read-Blocking vs Read-Only Viewing**: Client guards, data listeners, and Firestore security rules currently reject all CRM reads whenever a workspace lacks an active pass and redirect users away to Pricing & Billing, hiding existing CRM data.
  - **Checkout Return Mismatch & Quota Resets**: Return handling only checks `?billing=success` (ignoring Dodo's `payment_id`, `status`, and `email` query parameters), does not open Dashboard or poll for webhook settlement, and treats Firestore `resource-exhausted` quota errors as fatal crashes rather than transient sync delays—risking onboarding walkthrough resets.
  - **Missing Top-of-Queue Guard & UI Order**: Self-serve refund checks evaluate passes individually rather than requiring the pass to be the top/newest queued item, the queued passes list sits above the pass catalog rather than directly below Extra Seats, and the Master Console lacks category filter pills and per-pass entitlement breakdowns.
- **Target Outcome**: Unified, crash-free synchronization between server webhooks, Admin giveaways, Firestore security rules, Customer Pricing & Billing, and Master Console inspection.

## 2. User Experience & Visual Design

### Key User Flows

1. **Unpaid Read-Only CRM Access & Upgrade Banner**:
   - Unactivated, expired (past 5-day grace), or refunded workspaces enter read-only mode without redirecting away from CRM screens or triggering onboarding lockouts.
   - A clean, slim top banner clearly announces read-only status and provides a one-click **Activate a Pass** button, while creation buttons, inline editors, bulk imports, delete/trash controls, BYOS storage actions, and BYOK AI actions show disabled states or prompt pass activation.
2. **Compact "Current & Queued Passes" Panel Below Extra Seats**:
   - Directly below the **Extra Seat Add-On Packs** card in **Pricing & Billing**, a compact **Current & Queued Passes** panel presents the active workspace stack in chronological order:
     - **Active Pass First**: Displays active pass or Admin giveaway name, `Active` (or `Grace Window`) status, base + category extra seats, `Valid Until` date, and **Instant Refund** when eligible.
     - **Queued Passes Below**: Lists upcoming scheduled passes with `Queued` status, included seats, `Starts -> Ends` date range, **Activate Now (Override)**, and **Refund** when eligible.
     - **Top-of-Queue Refund Messaging**: Whenever a newer pass is stacked on top of an earlier Multi-Year pass within its 14-day window, the earlier pass disables its Refund action with a crisp inline note (*"Refund unavailable while newer pass is queued"*). Refunding the top pass restores eligibility to the pass immediately beneath it.
3. **Clean Checkout Return Redirect & Brief Polling**:
   - Returning from Dodo checkout with `payment_id`, `status=succeeded`, `email`, or `billing=success` immediately strips all return query parameters to `/`, navigates cleanly to the **Dashboard** view, displays a non-blocking toast (*"Payment confirmed — your pass is active!"*), and triggers a short-lived background polling sequence until the updated pass and seats reflect on screen.
4. **Master Console Workspace Filters & Inspector Breakdown**:
   - **Master Console → Workspaces** gains segmented filter buttons directly above the workspace list: **All**, **Monthly (30-Day)**, **Multi-Year (1–2 Year)**, **Extra Seats**, and **Free Giveaways**, alongside removal of all residual `"Trial / Expired"` labels in favor of `"Unactivated / Expired"`.
   - Opening the **Workspace Inspector** drawer displays a line-by-line **Passes & Entitlements Breakdown** listing **Active** and **Queued** items first (name, status, base/extra seats, start/end dates, and origin such as `Dodo Payment`, `Free Giveaway`, or `Bug Bounty`), followed by a collapsible toggle (*"Historical Records"*) containing `Refunded`, `Expired`, and `Overridden` items.
5. **Resilient Dashboard Hydration & Onboarding Protection**:
   - Returning workspace owners who have already completed onboarding and BYOS setup never fall back into the setup walkthrough or an infinite spinner during transient Firestore `resource-exhausted` quota bursts or network interruptions; the dashboard renders smoothly with a subtle non-blocking sync notice while recovering in the background.

### Visual Identity & Theme

- **Utilitarian Enterprise Ledger**: Preserves Veylo's clean `#FFFFFF` hairline surfaces on `#F8FAFC` canvas, `1px` `slate-200` borders, crisp display headings, and strict `font-mono tabular-nums` alignment for seat counts, durations, dates, and USD currency values.
- **Zero-Pill Metadata Discipline**: Status indicators, origins, and pass categories use clean inline typography and `·` text separators rather than pill chips; segmented tab controls (`All`, `Monthly (30-Day)`, `Multi-Year (1–2 Year)`, `Extra Seats`, `Free Giveaways`) provide crisp single-selection filtering.

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Database-Backed Read-Only Enforcement vs Client-Only Locking**:
  - *Chosen Approach*: Permit `get` and `list` reads for verified workspace members on CRM collections in Firestore security rules even when a pass is unactivated or expired, while keeping every `create`, `update`, and `delete` strictly gated behind active pass or 5-day grace checks.
  - *Why*: Guarantees read-only browsing shows real existing records immediately on load while enforcing write protection server-side at the database boundary.
- **Decision 2 — Appending Admin Giveaways to Queue Tail by Default**:
  - *Chosen Approach*: Both 1-click Free Giveaways (`+30d`, `+365d`, `+730d`) and Bug Bounty / Time Extensions append after any running or queued passes (`startsAt = tailPass.expiresAt`), activating immediately only when no active pass exists.
  - *Why*: Keeps Admin giveaways 100% consistent with paid Dodo queue semantics so gifted time never silently overwrites or shortens a customer's remaining paid pass days.
- **Decision 3 — Client Caching for Onboarding & Transient Quota Resilience**:
  - *Chosen Approach*: Persist verified onboarding-completion flags and workspace IDs per UID in local browser storage and classify `resource-exhausted` / timeout errors as recoverable transient sync states.
  - *Why*: Eliminates false walkthrough resets and ErrorBoundary lockouts on Firestore quota spikes without weakening authoritative server/Firestore state.

## 4. Technical Architecture & Data Strategy

### End-to-End Flow & Root-Cause Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│             Checkout Return & Resilient Workspace Hydration                 │
│                                                                             │
│  /?payment_id=...&status=succeeded&email=...                                │
│    ├─► Immediately clean URL -> '/' & navigate to Dashboard                 │
│    ├─► Show confirmation toast & poll sync-entitlements briefly             │
│    └─► On Firestore resource-exhausted/timeout: preserve state + cache      │
│        verified onboardingCompleted/workspaceId in localStorage (no reset)  │
└───────────────┬─────────────────────────────────────────┬───────────────────┘
                │                                         │
                ▼                                         ▼
┌─────────────────────────────────────────┐ ┌─────────────────────────────────┐
│     Dodo Purchases & Admin Giveaways    │ │     Entitlement Engine &        │
│                                         │ │     Top-of-Queue Refund Rule    │
│ • Webhook payment.succeeded:            │ │                                 │
│   └─ Fix extra_seats category parsing   │ │ • Active + Queued stacked items │
│   └─ Write entitlement + USD ledger doc │ │ • Only newest/top Multi-Year    │
│ • Admin Giveaways (+30d/+365d/+730d &   │ │   pass within 14d is refundable │
│   Bug Bounty +30d):                     │ │ • Earlier passes lock refund    │
│   └─ Move all tx reads BEFORE writes    │ │   while newer pass is queued    │
│   └─ Queue cleanly at tail of pass stack│ │ • Refunding top unlocks item    │
│   └─ Write $0.00 Granted ledger + link  │ │   directly underneath (<= 14d)  │
└───────────────┬─────────────────────────┘ └─────────────────┬───────────────┘
                │                                             │
                ▼                                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│              Read-Only Security Rules, Billing UI & Master Console          │
│                                                                             │
│ • Security Rules: allow read for workspace members; require active pass /   │
│   5-day grace strictly for create/update/delete + whitelist all fields      │
│ • Pricing & Billing: Extra Seats card -> "Current & Queued Passes" panel    │
│   -> Pass Catalog -> Payment & Pass History Ledger                          │
│ • Master Console: Directory reads entitlements + payments for Workspaces    │
│   filter pills & Inspector drawer (Active/Queued first, history collapsible)│
└─────────────────────────────────────────────────────────────────────────────┘
```

### Key Behavioral Fixes & Safeguards

1. **Server Billing, Webhook & Giveaway Reliability**:
   - Reorder Master Admin plan-action transactions so all document and subcollection reads execute before any workspace bootstrap writes.
   - Normalize Free Giveaways (`+30d`, `+365d`, `+730d`, and Bug Bounty `+30d`) to create properly linked `admin_grant` entitlement records (`startsAt = tailPass.expiresAt`, `status = "scheduled"` when queued or `"active"` when idle) alongside matching `$0.00` `Granted` ledger entries carrying `entitlementId`, `billingCategory`, `seatsGranted`, and `daysGranted`.
   - Fix category resolution on extra-seat webhooks so both `billingCategory` and `billingCycle` metadata attributes resolve reliably without misclassifying 30-day vs multi-year packs.
   - Synchronize parent workspace summary projections (`plan`, `licenseStatus`, `baseSeats`, `extraSeats`, `licenseExpiresAt`, `licenseGraceEndsAt`, `activeEntitlementId`, `lastPaymentId`) cleanly and ensure every projected field passes Firestore validation rules.

2. **Top-of-Queue Refund Enforcement (Client & Server)**:
   - Compute the single top-of-queue pass identifier (`scheduledQueue[last]` if queued passes exist, otherwise `activePass`).
   - Enforce on both client summary helpers and the server refund handler (`POST /api/billing/dodo/refund`) that attempting to refund an earlier queued/active pass while a newer pass sits queued above it returns a `409` error (*"Refund unavailable while newer pass is queued"*). Once that top pass is refunded, recalculation automatically restores eligibility to the next pass underneath if still within 14 days.

3. **Security & Data Access Safeguards**:
   - **Verified Member Read-Only Access**: Keep authenticated tenant scoping (`isCompanyMember`) mandatory on all read operations even when unpaid/expired, while maintaining active-pass + 5-day grace enforcement (`hasActiveWorkspacePass`) on all CRM mutations (`create`, `update`, `delete`), public form mutations, and webhook deliveries.
   - **Privileged Master Actions**: Retain Firebase Auth verified custom claims + delegated operator checks + 2FA verification on Master Console directory endpoints and plan-grant mutations, with immutable client read-only access on `entitlements` and `payments`.
   - **Clean Checkout Origin & Metadata Validation**: Continue computing USD prices strictly from server billing configurations and validating Dodo webhook signatures before trusting checkout settlement events.

4. **Master Directory & Inspector Enrichment**:
   - Extend the Master Admin directory aggregation to read the `entitlements` collection group alongside `workspaces`, `members`, `inviteCodes`, and `payments`, attaching compact workspace category flags (`hasMonthlyPass`, `hasMultiYearPass`, `hasExtraSeats`, `hasFreeGiveaway`) and ordered entitlement breakdown items for instant client-side filtering and drawer rendering without extra per-click latency.

## 5. Verification Plan

1. **Automated Unit & API Integration Tests (`npm test`)**:
   - Verify unpaid workspaces start `unactivated` with zero initial trial and preserve 5-day grace strictly on paid/admin passes.
   - Verify Dodo `payment.succeeded` and Master Admin Free Giveaways (`+30d`, `+365d`, `+730d`, Bug Bounty `+30d`) queue cleanly on active workspaces, activate immediately on unactivated workspaces (including brand-new workspaces without prior docs), write `$0.00` `Granted` ledger rows, and project accurate workspace summary fields.
   - Verify the **Top-of-Queue Refund Rule**: Pass A + queued Pass B blocks refund on Pass A with `409`, allows refund on Pass B within 14 days, and unlocks Pass A refund eligibility immediately after Pass B is refunded.
   - Verify Master Directory category filtering flags and ordered entitlement breakdowns (`active` / `scheduled` vs historical).
   - Verify return-URL cleanup helper logic (`payment_id`, `status`, `email`, `billing`) and transient `resource-exhausted` error classification.
2. **Production Build, Typecheck & Lint Verification**:
   - Run full production bundle (`npm run build`), build compilation check, and ESLint (`npm run lint`) with zero errors.
