# Billing Queue Hardening, Firestore Read Optimization & Master Console Upgrades

Delivers a sub-50 reads/hour Firestore usage ceiling across customer and admin sessions, clean cascading closure of all preceding passes and attached extra seats during an override, consistent action-button alignment in queued pass rows, and upgraded Master Console workspace inspection and subscription analytics.

## User Review & Critical Decisions

> [!IMPORTANT]
> The confirmed choices below resolve caching, refresh behavior, and seat closure rules ahead of implementation.

- **Confirmed Decision — Listener Replacement Scope**: Only billing, entitlements, payments, audit logs, invites, announcements, and Master Console collections switch from live listeners to one-time fetches; active CRM workspace records keep real-time updates for collaborative editing.
- **Confirmed Decision — Extra Seat Handling on Pass Override**: Activating a later queued pass immediately closes **all** preceding active or queued passes ahead of it and marks **all** extra-seat entitlements linked to those closed passes as `overridden`, preventing any seat leakage onto the newly activated pass.
- **Confirmed Decision — Refresh Behavior**: Billing and Master Console views load on mount, automatically refresh after mutations (checkout return, refund, override, gift grant, or pack cancellation), and expose explicit **Refresh** controls for on-demand updates.

---

## 1. Overview & Core Concept

- **What It Does**:
  1. **Firestore Read Efficiency (`< 50 reads/hour` per user)**: Replaces continuous real-time listeners on infrequently changing administrative, billing, and announcement collections with bounded one-time reads, adds single-flight request guards, validates static favicon/manifest assets, and introduces a 60-second server-side cache for Master Console revenue and directory aggregations.
  2. **Cascading Pass Override Isolation**: When promoting a scheduled pass ahead in the queue (e.g., activating Pass 101 over Pass 1–100), every earlier pass and every extra-seat entitlement attached to those closed passes transitions cleanly to `overridden`, ensuring the promoted pass runs strictly on its own base seats plus any seats explicitly attached to it or later passes.
  3. **Queued Pass Action Alignment & Confirmation**: Aligns queued pass controls with refund status/actions pinned left and `Activate Now (Override)` aligned vertically down a fixed-width right column, backed by a dynamic confirmation message displaying exact closed-pass counts.
  4. **Master Console Workspace Inspector & Analytics**: Surfaces Customer Identity headers, full `Active` / `Queued` / `Historical` pass ledgers, single-queued-pack cancellation (`cancelled` status + sequential queue restitching), all 5 preset 1-click gift buttons (removing the legacy custom override card), and a **Subscribers by Pack** breakdown card.
- **Target Audience**: Workspace Company Admins managing multi-pass queues and Master Console platform operators overseeing accounts and revenue.
- **Key Value**: Eliminates runaway billing/admin read costs, guarantees zero seat leakage during pass overrides, and speeds up executive support workflows.

---

## 2. User Experience & Visual Design

### Key User Flows
- **Workspace Billing & Pass Queue**:
  - Loading the Pricing & Billing view fetches workspace entitlements and payment receipts once on mount (guarded by single-flight locks) and shows a quiet **Refresh** button alongside the header.
  - Every queued pass row separates actions horizontally on desktop: refund controls or *"Refund unavailable while newer pass is queued"* occupy the left action slot, while `Activate Now (Override)` sits inside a fixed-width right column so buttons align vertically across paid 30-Day passes, Multi-Year passes, and Free Giveaways.
  - Clicking `Activate Now (Override)` opens an inline confirmation stating: *"Activating this pass now will immediately close [N] active/queued pass(es) ahead of it and any extra seats attached to them."* Confirming executes the atomic transaction and immediately refreshes the queue and ledger.
- **Master Console Oversight**:
  - Platform operators load directory, revenue, and subscribers-by-pack metrics cached up to 60 seconds on the server, with a one-click **Refresh** button to bypass or refresh data after manual external changes and automatic cache invalidation after any admin mutation.
  - Above or alongside the workspace overview KPIs, a **Subscribers by Pack** breakdown card summarizes active workspace counts for `30-Day Pass`, `Starter 1-Year`, `Small Team 2-Year`, `Growing Company 2-Year`, `Enterprise 2-Year`, and `Free Giveaways`.
  - Opening the **Workspace Inspector** drawer displays a dedicated Customer Identity Header (`Full Name`, `Email`, `Workspace Name`, `Workspace ID`), followed by all passes and extra-seat records organized into `Active`, `Queued` (each carrying an admin-only **Cancel Pack** action), and collapsible `Historical` (`Overridden`, `Cancelled`, `Expired`, `Refunded`) rows.
  - Opening the **Manage Plan** drawer offers all 5 packs side-by-side in **1-Click Gifted Pass Grants** (`30-Day Pass`, `1-Year Starter`, `2-Year Team`, `2-Year Growing`, `2-Year Enterprise`) while removing the legacy custom tier & seat override form.

### Visual Identity & Theme
- *Aesthetic Direction*: Crisp, high-density enterprise SaaS operations console matching the existing Veylo workspace theme (`Plus Jakarta Sans` headings, `DM Sans` body text, `JetBrains Mono` / `tabular-nums` for dates, prices, counts, and identifiers).
- *Color & Surface Discipline*: Neutral slate canvas (`#F8FAFC`), crisp white surface cards (`#FFFFFF`) with hairline borders, semantic state indicators paired with explicit labels (`Emerald` for Active/Giveaway, `Blue` for Queued/Actions, `Crimson` for Refunded/Cancelled, `Slate` for Historical/Overridden).
- *Single-Line & Alignment Rules*: Fixed-width right action container on queued pass rows ensures vertical alignment across mixed pass types (`whitespace-nowrap shrink-0`).

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Selective One-Time Fetches vs. Global Listener Removal**:
  - *Chosen Approach*: Convert billing, payments, entitlements, audit logs, staff invites, announcements, and Master Console directory/oversight queries to bounded one-time reads (`getDoc`/`getDocs` + API sync), while keeping active CRM record listeners intact.
  - *Why*: Eliminates idle re-reads and re-render listener churn on rarely changing operational collections (pushing idle session reads well below 50/hour) without sacrificing live CRM record collaboration.
  - *Alternatives Considered*: Converting core CRM collections to polling/manual refresh—rejected to avoid degrading active deal pipeline editing.

- **Decision 2 — Strict Override Cutoff Across Pass 1..N and Attached Extra Seats**:
  - *Chosen Approach*: On Pass Override, identify every live pass ahead of the target pass in queue order (`startsAt <= target.startsAt` or preceding index) plus every extra-seat record whose `linkedPassEntitlementId` points to one of those closed passes (including seats created before or with those passes), mark them `overridden`, promote the target pass to `startsAt = now`, and restitch subsequent passes cleanly behind it.
  - *Why*: Previously, category pooling could preserve extra seats originally bought on an earlier closed pass onto the newly overridden pass. Closing tied extra seats at the transaction level guarantees clean isolation.
  - *Alternatives Considered*: Keeping same-category extra seats alive on override—explicitly excluded per confirmed user requirement.

- **Decision 3 — 60-Second Master Cache with Mutation Invalidation**:
  - *Chosen Approach*: Memoize aggregated Master directory, revenue analytics, pack breakdown, and active announcements in server memory for 60 seconds, with explicit cache busting whenever a webhook, checkout completion, admin gift/revoke/cancel, or announcement update runs.
  - *Why*: Prevents repeated N+1 subcollection scans across workspace tabs and rapid console refreshes while keeping admin state immediately consistent after actions.

---

## 4. Technical Architecture & Data Strategy

### Architecture & Request Flow Diagram

```
┌────────────────────────────────────────────────────────────────────────────┐
│ CLIENT WORKSPACE & BILLING VIEW                                            │
│                                                                            │
│  [One-Time Fetches + useRef Single-Flight Guards]                          │
│   • Announcements (/api/system/announcements) · AI Capabilities (/api/ai)  │
│   • Entitlements, Payments, Invites, Audit Logs (Mount + Refresh + Action) │
│   • Checkout Return -> Single POST /api/billing/sync-entitlements          │
│                                                                            │
│  [Current & Queued Passes Panel]                                           │
│   Row Layout: [ Pass Details ]  [ Left: Refund/Lock ]  [ Right: Override ] │
│   Override Modal: Confirms closure of N preceding passes + attached seats  │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ Bearer Firebase ID Token
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ SERVER API & TRANSACTION ENGINE                                            │
│                                                                            │
│  ┌──────────────────────────────────┐  ┌────────────────────────────────┐  │
│  │ 60s In-Memory Response Cache     │  │ Transaction-Safe Pass Engine   │  │
│  │ • Master Users & Pack Breakdown  │◄─┤ • sync-entitlements            │  │
│  │ • Master Revenue Analytics       │  │ • overrideWorkspacePass:       │  │
│  │ • Active System Announcements    │  │   Close Pass 1..N + LinkedSeats│  │
│  │ (Invalidated on any mutation)    │  │ • cancelQueuedEntitlement:     │  │
│  └──────────────────────────────────┘  │   Set status='cancelled' &     │  │
│                                        │   restitch queue + audit log   │  │
│                                        └────────────────────────────────┘  │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ Bounded Firestore Queries limit()
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ MASTER CONSOLE DASHBOARD & WORKSPACE INSPECTOR                             │
│                                                                            │
│  • Subscribers by Pack Card (30d / Starter / Team / Growing / Ent / Gift)  │
│  • Refresh Control + 60s Cached API & One-Time Fetches                     │
│  • Inspector Header: Full Name · Email · Workspace Name · Workspace ID     │
│  • Complete Ledger: Active / Queued (+ Cancel Pack) / Historical Collapsed │
│  • Manage Plan Drawer: All 5 1-Click Gift Presets (No Custom Override Card)│
└────────────────────────────────────────────────────────────────────────────┘
```

### Data & State Strategy
- **Entitlement Status Lifecycle**: Extends status handling across `active`, `scheduled`, `expired`, `refunded`, `overridden`, and `cancelled`. Cancelled queued packs drop out of active/scheduled queue timing calculation while remaining visible under the Inspector's Historical group.
- **Override Seat Isolation**: During queue recalculation and override transactions, extra seats explicitly closed (`status: "overridden"`) are excluded from category seat pooling, whereas seats linked directly to the promoted pass or later passes re-anchor normally within the promoted pass's billing category.
- **Manifest & Icon Verification**: Verify all `<link rel="icon">` and `<link rel="manifest">` asset references serve clean HTTP 200 responses with valid PNG/ICO/webmanifest payloads in static hosting.

### Interactive Component & Handler Mapping
- **Billing Refresh & Single-Flight Sync**: Refresh control and checkout return handler share a unified single-flight promise lock to avoid duplicate `/api/billing/sync-entitlements` calls or Firestore bursts, while explicitly re-loading workspace summary, entitlements, and payments after any checkout, override, or refund.
- **Queued Pass Row Action Alignment**: Uses a split action container where refund controls/messages render in a flexible left slot and the `Activate Now (Override)` button sits inside a consistent fixed-width right slot (`sm:w-[196px] sm:flex sm:justify-end`) with multi-pass closure warning copy.
- **Admin Queued Pack Cancellation**: Invokes `POST /api/master/workspaces/:workspaceId/entitlements/:entitlementId/cancel`, requires verified 2FA Master Admin session, validates the target is a `scheduled` pass, recalculates downstream start/expiry dates atomically, writes an audit entry, invalidates caches, and refreshes directory state.
- **Master Console Fetches & Pack Breakdown**: Aggregates `subscriberPackCounts` alongside directory metrics cleanly inside the 60s cached Master Users response and adds explicit Refresh buttons in Master Console toolbars.
