# Veylo CRM — Precision Studio Redesign, Expanded History & Veylo AI Intelligence (Revised Specification)

This revised specification strengthens the Precision Studio redesign, expanded CRM History, dedicated Veylo AI Workspace (Phase 1 Ask Your CRM), and Historical Deal Intelligence plan with verified Phase 0 repository audit findings, strict platform invariants, corrected technical details, and a safe phased execution sequence. **No application source code has been modified yet.**

---

## User Review & Critical Decisions

> [!IMPORTANT]
> **Please review and approve this revised plan before Phase 1 code edits begin.** All Phase 1 clarifying choices are locked in below, and key repository audit findings are called out so there are zero hidden surprises during execution.

- **Confirmed — Redesign Scope**: Complete Mode CRM, Simple Mode CRM, **and** Master Admin Console (plus Auth, Command Palette, modals, drawers, Quick Log docks, Onboarding, Settings, Pricing & Billing, and Feedback) across both **Light** and **Dark** themes.
- **Confirmed — Design Token Precedence**: `.interface-design/system.md` governs radii and borders (`16px` modals/drawers, `12px` cards, `8px` inputs/buttons/segmented parent tracks, `6px` segmented active children/tags, crisp `1px` hairlines), taking precedence over any conflicting legacy stylesheet values or static HTML mockup snippets.
- **Confirmed — AI Credit Policy**: Deterministic stats, filters, History views, Ask Your CRM structured queries, and Historical Deal Intelligence comparisons cost **0 credits**. Only explicit, user-confirmed AI synthesis and narrative insights consume **1 AI request**, after displaying cost and current balance.
- **Confirmed — History Calendar Default**: **Month view default** with a **Week toggle**, Today jump, and previous/next navigation.
- **No New Infrastructure Dependencies**: Reuses the existing React, Vite, Express, TypeScript, Tailwind CSS v4, BYOS partition engine, IndexedDB cache, Firestore control plane, Dodo Payments, and managed Gemini AI job queue. No vector database, embeddings service, replacement queue, or replacement permission/payment engine will be added.

> [!WARNING]
> **Repository Audit Notice (Static Mockups & Missing Root Doc):** No root-level `SYSTEM.md` file exists; design authority lives in `.interface-design/system.md` and `design system.md` (both strictly design-only, never backend specs). Static HTML design mockups also contain outdated text mentioning Stripe and BYOK—those labels will be ignored so **Dodo Payments** and **server-managed Gemini AI** remain intact.

---

## 0. Phase 0 Mandatory Pre-Implementation Audit Summary

All read-only repository inspections are complete (zero source edits performed):

| Audit Dimension | Verified Finding |
| :--- | :--- |
| **HTML Design References** | **81 / 81 present and inspected** (`42` Complete Mode, `18` Simple Mode, `21` Master Admin Console; `0` missing). |
| **Design Documentation** | `.interface-design/system.md` and `design system.md` inspected; no root `SYSTEM.md` exists. |
| **Core Architecture** | Strict BYOS partition engine supports **12 partitioned collections** (companies, contacts, deals, activities, quotes, campaigns, booking links, automations, outbound webhooks, team members, audit logs, team activity). IndexedDB store runs **schema v5 with 8 object stores** for local cache, sync queue, conflicts, handles, and previews. |
| **RBAC & Visibility** | Existing four-role model (`master_admin`, `admin_staff`, `company_admin`, `company_staff`) with workspace `staffVisibilityMode` (`all` \| `assigned`) and record sharing (`sharedWithUids`). **Zero creator-only visibility restrictions.** |
| **Managed AI & Credits** | Existing server-managed Gemini gateway with **10 task types**, async job queue, atomic Firestore credit wallets (`workspace` + `uid`), `AI_STARTER_CREDITS` defaulting to **`5`**, starter bucket restricted exclusively to `company_admin`, ledger auditing, idempotent refunds, and stale-job reconciliation (`outcome_unknown` prevents blind refunds after upstream dispatch). |
| **Billing & Payments** | Existing **Dodo Payments** workflow (plans, extra seats, AI Request Packs: `$5` / `$10` / `$15`, Standard Webhooks HMAC verification, refunds, stacked pass recalculation, admin overrides). |
| **Existing Security Utilities** | Existing XSS/text sanitizer, prompt-override delimiter wrapper (`UNTRUSTED_EXTERNAL_DATA`), secret log redactor, audit metadata sanitizer, and CSV formula sanitizer already exist in the shared sanitization layer. |
| **Test Suite Baseline** | **14 API suites**, **31 unit suites**, **2 Playwright E2E specs**, and **1 load check script** exist and will be preserved/extended. |
| **Environment Hygiene** | A `bun.lock` file exists at workspace root alongside npm scripts; it will be left untouched unless explicitly requested. |

### Concrete Architectural Risks & Conflicts Discovered

1. **Global Stylesheet Radii & Token Drift**: Current global card, subtle card, and modal utilities use `8px` corners and inputs use `6px` corners, contradicting `.interface-design/system.md` (`16px` modals/drawers, `12px` cards, `8px` inputs/buttons/segmented parent tracks, `6px` segmented active children). Light border/subtle surface/secondary text tokens also diverge slightly and will be reconciled cleanly while preserving Dark Mode tokens.
2. **Sidebar Navigation Ordering & Decorative Stripes**: Complete Mode currently places `Veylo AI` (opening a modal) and `Team Hub` above `Dashboard`, and uses decorative left-border stripes (`border-l-2`) on active items—contradicting Precision Studio rules.
3. **Narrow Desktop Containers & Incomplete Dark Mode**: Pricing & Billing, Feedback, Settings, and Master Admin Console clamp widths too narrowly for widescreen desktops; several cards, tables, forms, and drawers still contain hardcoded light-mode-only backgrounds and borders.
4. **CRM History Storage, Determinism & RBAC Gap**: Existing CRM History appends events only to browser `localStorage` (not synced to BYOS partitions/snapshots), assigns random IDs on appended events (even though event keys deduplicate), falls back to due/issue dates when creation dates are absent, and lacks a dedicated RBAC filter guard on the History view itself.
5. **CSV Formula Injection Vulnerability**: The existing History CSV exporter does not route cells through the shared CSV sanitizer. Additionally, the shared CSV sanitizer currently prefixes **all** leading `-` values with an apostrophe, which corrupts legitimate negative numbers (such as `-1200.50`). It will be upgraded to be **type/value-aware**—neutralizing formulas while preserving legitimate finite negative numbers.
6. **Lead Conversion Flow Reality**: There is no standalone `convertLead` action in the workspace; Contacts/Leads progress via lifecycle stage updates and **Deal creation** (plus deal cloning). Historical Deal Intelligence will hook into the **real Contact-to-Deal creation flow**, rather than inventing a fictional function.
7. **Dual-Source `aiEnabled` Flag Nuance**: Workspace configuration comments designate `aiEnabled` as a BYOS partition setting, while the server credit store also guards against `aiEnabled === false` in Firestore workspace metadata as a control-plane kill switch. Both guards must stay aligned without moving CRM data into Firestore.
8. **Missing Dedicated History Collection in BYOS Engine**: Dedicated CRM History events are not yet registered as a BYOS partitioned collection or snapshot field; they must be added additively with backward-compatible snapshot hydration.

---

## 1. Overview & Core Concept

- **What It Does**: Unifies all three Veylo surfaces (Complete Mode CRM, Simple Mode CRM, and Master Admin Console) under the Precision Studio visual system in Light and Dark themes; expands CRM History into an interactive, BYOS-backed lifecycle workspace; introduces a dedicated full-page dual-pane **Veylo AI Workspace** (starting with Phase 1 **Ask Your CRM**); and adds explainable **Historical Deal Intelligence** grounded strictly in real historical records.
- **Target Audience**: SMB/mid-market Company Admins, Sales/Account Staff, and Veylo Platform Master Admins who rely on strict Bring-Your-Own-Storage privacy, predictable AI request pricing, and trustworthy historical analytics.
- **Key Value**: One cohesive, widescreen-ready SaaS interface with zero invented metrics, zero hidden AI charges, and complete preservation of Strict BYOS ownership and role permissions.

---

## 2. Preserved Platform Invariants (Non-Negotiable)

| Invariant | Enforcement Rule |
| :--- | :--- |
| **Strict BYOS Storage** | All CRM records and permanent CRM History remain exclusively in the customer's selected BYOS provider (**Google Drive**, **OneDrive**, **Dropbox**, or **Local Folder**). Local Folder retains its existing single-browser/device limitation. IndexedDB is strictly for temporary cache, offline queue, conflict copies, and rebuildable search/calendar indexes. **Never silently fall back to Firestore** when BYOS is unavailable, and never store CRM business data or CRM History in Firestore. |
| **Four-Role RBAC** | Reuse the existing `master_admin`, `admin_staff`, `company_admin`, and `company_staff` permission engine and `staffVisibilityMode` (`all` \| `assigned`) + `sharedWithUids` logic unchanged. **No creator-only visibility restrictions.** |
| **Dodo Payments** | Retain all existing checkout, Standard Webhooks HMAC validation, seat add-on, AI Request Pack, refund, pass stacking, and admin override workflows untouched. |
| **Server-Managed Gemini AI** | All AI execution stays server-side via the existing managed Gemini gateway and async job queue. **No BYOK, no OpenAI endpoints, and no client-exposed API keys.** |
| **Real Progress & Honesty** | Progress panels reflect genuine backend reservation/queue/processing/persistence events only—no fabricated delays, fake percentages, fake timestamps, fake win probabilities, or fake closing dates. |

---

## 3. User Experience & Visual Design (Precision Studio)

### Aesthetic Authority & Precedence
1. **`.interface-design/system.md`** — Primary rulebook for radii, borders, surfaces, anti-slop rules, and spacing.
2. **`design system.md`** — Visual guidance only (never converted into backend/architecture decisions).
3. **81 HTML Design References** — Screen-level layout, density, hierarchy, and light/dark parity benchmarks.

### Color, Radii, Borders & Anti-Slop Rules
- **Light Theme**: Crisp neutral studio canvas with subtle surface `#F4F7FA`, primary white cards, secondary text `#64748B`, crisp hairline borders (`rgba(15,23,42,0.08)` cards, `rgba(15,23,42,0.12)` inputs, `rgba(15,23,42,0.06)` dividers), and danger `#DC2626`.
- **Dark Theme**: Preserved deep slate hierarchy (`#090D16` → `#0F1623` → `#161F30` → `#1E293B`), primary blue `#3B82F6`, primary text `#F8FAFC`, muted text `#94A3B8`, crisp hairline borders.
- **Radii Hierarchy**: Modals & Drawers **`16px`**, Cards & Panels **`12px`**, Inputs / Buttons / Segmented Parent Tracks **`8px`**, Segmented Active Children & Compact Tags **`6px`**.
- **Anti-Slop Discipline**: No decorative `border-l-2` / `border-l-4` stripes on active nav or cards, no loose drop shadows, no decorative gradients/blobs, no static `rounded-full` status pills.
- **Widescreen Fluid Width & Responsive Targets**: Remove narrow width clamps on **Pricing & Billing**, **Feedback**, **Settings**, and **Master Admin Console** so desktop monitors use space cleanly without orphaned side gaps. Validate across **`1440×900`**, **`1024×768`**, and **`390×844`** in both Light and Dark themes.

### Navigation Architecture
- **Complete Mode (Exact 16-Item Order)**:
  1. `Dashboard / Today`
  2. `Veylo AI` *(dedicated full-page workspace — replaces modal-only trigger)*
  3. `Team Hub`
  4. `Pipeline`
  5. `Contacts & Leads`
  6. `Companies`
  7. `Quotes & Invoices`
  8. `Activities`
  9. `Files`
  10. `Outreach & Forms`
  11. `Scheduler`
  12. `Reports`
  13. `History`
  14. `Pricing & Billing`
  15. `Feedback`
  16. `Settings`
- **Simple Mode**: Preserves its streamlined task-first hierarchy and seamless Simple ↔ Complete switcher.
- **Master Admin Console**: Remains completely isolated on its dedicated admin entry surface.

### Expanded CRM History Layout (Strict Vertical Stack)
```text
┌──────────────────────────────────────────────────────────────────────────┐
│ 1. Overview KPI Cards (clickable quick filters — 0 credits)              │
│    [ Total Events ] [ Deals Won ] [ Deals Lost ] [ Open ] [ Invoices ]   │
├──────────────────────────────────────────────────────────────────────────┤
│ 2. Lifecycle Filter Toolbar                                              │
│    Range: 7d | 30d | 90d | YTD | All | Custom   Stage · Outcome          │
│    Owner · Record Type · Currency · Search       [ Export Safe CSV ]     │
├──────────────────────────────────────────────────────────────────────────┤
│ 3. Interactive History Calendar (Month default | Week toggle)            │
│    < Prev   Today   Next >   Real timestamps only · Click day to filter  │
│    [ Undated / Legacy ] indicator when records lack reliable dates       │
├──────────────────────────────────────────────────────────────────────────┤
│ 4. Historical Spreadsheet Register          ┌──────────────────────────┐ │
│    Sortable, RBAC-filtered, multi-currency  │ Record Lifecycle         │ │
│    Click any row ──────────────────────────►│ Timeline Drawer (16px)   │ │
│                                             │ Known actor attribution  │ │
└─────────────────────────────────────────────┴──────────────────────────┘ │
```
- **Data Integrity Rules**: Deterministic event IDs + idempotent writes (safe across retries and sync conflicts). Never fabricate missing timestamps—records without reliable timestamps appear under **`Undated / Legacy`**. Attribute actors only when genuinely recorded. Keep **CRM History** completely separate from **Master Admin security audit logs**.
- **Safe RFC-4180 CSV Export**: Properly escapes quotes, commas, and newlines, and applies **type-aware formula-injection protection** (`=`, `+`, `@`, `\t`, `\r`, and dangerous `-` strings neutralized with `'`, while **legitimate finite negative numeric values** like `-1250.5` remain uncorrupted numbers).

### Dedicated Veylo AI Workspace (Dual-Pane Layout + Phase 1 Ask Your CRM)
```text
┌───────────────────────────┬──────────────────────────────────────────────┐
│ Left Context Rail         │ Right Intelligence Stage                     │
│ ───────────────────────── │ ──────────────────────────────────────────── │
│ • New Session             │ • Real Backend Progress Tracker              │
│ • Searchable Sessions     │   (Reserved → Queued → Processing → Saved)   │
│ • Prompt Templates:       │ • Verified Fact Cards (0 credits)            │
│   - Pipeline Health       │   + Methodology, date range, currency note   │
│   - Revenue & Forecast    │   + Clickable source record references       │
│   - Stalled Deals         │ • Pre-Flight AI Insight Prompt (1 credit)    │
│   - Activity Gaps         │   Shows cost + wallet balance + Confirm btn  │
│   - Win/Loss Patterns     │ • Optional AI Interpretation & Strategy      │
│ • Optional Lead / Deal    │ • Suggested Next Actions                     │
│   Context Attachment      │   (Explicit user confirmation before write)  │
│ • Saved Insights          │                                              │
└───────────────────────────┴──────────────────────────────────────────────┘
```
- **Strict Structured Query Engine (Phase 1)**: Field and operator allowlists only—no arbitrary SQL, JavaScript evaluation, or filesystem access. Applies RBAC visibility filtering **before** any aggregation or calculation. Respects currency isolation (never silently sums mixed currencies), workspace timezone, missing values, and duplicate handling.
- **Future-Ready Retrieval Boundary**: Defines a clean internal retrieval-provider interface so Phase 2 RAG can plug in later without refactoring the workspace—**no vector database or embeddings built now**.

### Historical Deal Intelligence (3 Entry Points)
Accessible from:
1. **Lead Conversion / Deal-from-Contact Creation Flow** (the real existing Contact lifecycle → Deal creation workflow)
2. **Deal Detail Drawer**
3. **Veylo AI Workspace** (attached Lead/Deal context)

**Explainable Multi-Factor Similarity**:
- Matches only on reliable existing fields (e.g., pipeline, industry, deal value band, currency, lead source, stage history, owner **only when sample size is sufficient**). Missing factors are **excluded from scoring rather than imputed or fabricated**.
- **Conservative Sample Classifications** (always shown explicitly):
  - **`0` matches**: *No comparable historical deals*
  - **`1–2` matches**: *Anecdotal observations only*
  - **`3–4` matches**: *Preliminary directional observations*
  - **`5+` matches**: *More useful historical sample; patterns remain indicative, not predictive*
- **Strict Non-Fabrication Guardrails**: Never output synthetic win probabilities, invented closing dates, guessed outcomes, or guaranteed revenue claims.
- **Strict 4-Section Output Separation**:
  1. **Verified Historical Facts** *(0 credits)*
  2. **Calculated Comparative Statistics** *(0 credits)*
  3. **AI Interpretation & Strategy** *(1 credit, explicit confirmation)*
  4. **Suggested Next Actions** *(explicit user confirmation required before any CRM mutation)*

---

## 4. AI Credit Economy & Data Privacy Governance

### Credit Rules & Reliability
- **0-Credit Operations**: All CRM History views/filters/calendar/exports, all structured Ask Your CRM allowlist queries, and all deterministic Historical Deal Intelligence similarity matching & stats.
- **1-Credit Operations**: Explicit user-triggered AI synthesis, narrative interpretation, and existing managed AI tasks—always preceded by a **pre-flight notice** showing exact credit cost (`1 request`), current remaining balance, and an explicit confirmation control.
- **Starter Entitlement Preservation**: Preserve `AI_STARTER_CREDITS` (default **`5` free starter requests** once per workspace lifetime) **exclusively for `company_admin`**, backed by individual `(workspaceId, uid)` wallets and admin-controlled staff allocation/reassignment.
- **Transaction Safety**: Reuse existing atomic reserve, idempotency key deduplication, duplicate-click locking, idempotent refunds on pre-dispatch failures, disconnect protection (no double charging on reconnect), and `outcome_unknown` reconciliation when upstream dispatch already started.

### Data Privacy & Context Minimization
- Transmit only the **minimum authorized, relevant context** needed for the specific user-requested insight. Limited deal-specific fields may be included when required to generate relevant analysis (we do **not** claim anonymized-only processing).
- **Never transmit**: entire workspace datasets, full historical logs, OAuth tokens, credentials, private attachment URLs, or cross-tenant data.
- Treat PII and free-text notes as sensitive untrusted input (wrapped via existing prompt-override delimiters). Render all AI output strictly as safe escaped text—never inject raw HTML. AI context assembly never bypasses RBAC visibility rules.

---

## 5. Key Product Decisions & Trade-Offs

- **BYOS-Partitioned History Over `localStorage` or Firestore**:
  - *Chosen Approach*: Add an additive `crmHistory` collection to the BYOS snapshot & partition engine (with IndexedDB used only as a rebuildable cache/index) and keep `localStorage` solely for backward-compatible migration reads.
  - *Why*: Guarantees history survives across devices/sessions for cloud BYOS providers while preserving zero Firestore CRM storage.
  - *Alternatives Considered*: Leaving history in `localStorage` loses cross-device durability; storing history in Firestore violates Strict BYOS invariants.
- **Type-Aware CSV Formula Neutralization**:
  - *Chosen Approach*: Extend the existing shared CSV sanitizer so finite numeric values (including legitimate negative values like `-450.25`) pass through safely while string values starting with formula triggers (`=`, `+`, `-`, `@`, `\t`, `\r`, or leading whitespace followed by a trigger) are neutralized with `'`.
  - *Why*: Closes spreadsheet formula injection without corrupting financial exports.
- **Structured Allowlist Engine Before Optional AI Synthesis**:
  - *Chosen Approach*: Run deterministic RBAC-filtered aggregations locally for free (`0` credits) and invoke Gemini only on explicit user opt-in (`1` credit) with minimal structured summary context.
  - *Why*: Zero hallucinations on numbers, instant responses, lower cost, and full alignment with user credit preferences.
- **Additive Preservation-First Rollout**:
  - *Chosen Approach*: Implement in 7 controlled phases (0 through 6), keeping existing working engines and data schemas backward-compatible.
  - *Why*: Prevents regressions across RBAC, Dodo billing, offline sync, and existing test suites.

---

## 6. Technical Architecture & Data Strategy *(Technical Reference)*

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Client Application (React 19 + Vite 8 + Tailwind CSS v4)                   │
│                                                                            │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────────────┐  │
│  │ Complete Mode    │  │ Simple Mode      │  │ Master Admin Console     │  │
│  │ (16-item nav)    │  │ (Task-first nav) │  │ (Isolated entry surface) │  │
│  └────────┬─────────┘  └────────┬─────────┘  └────────────┬─────────────┘  │
│           └──────────┬──────────┘                         │                │
│                      ▼                                    ▼                │
│  ┌───────────────────────────────────────┐   ┌──────────────────────────┐  │
│  │ Shared Precision Studio UI System     │   │ Control-Plane Services   │  │
│  │ Tokens · Radii (16/12/8/6) · Hairline │   │ (Auth · Dodo Billing ·   │  │
│  │ Light & Dark · Modals · Drawers       │   │  AI Wallets · Audit)     │  │
│  └──────────────────┬────────────────────┘   └────────────┬─────────────┘  │
│                     ▼                                     │                │
│  ┌───────────────────────────────────────┐                │                │
│  │ Client Engines (0 AI Credits)         │                │                │
│  │ • RBAC Filter Engine (4-role/mode)    │                │                │
│  │ • Deterministic History Event Engine  │                │                │
│  │ • Ask Your CRM Allowlist Query Engine │                │                │
│  │ • Similarity & Deal Stats Engine      │                │                │
│  │ • Retrieval Interface (Phase 2 hook)  │                │                │
│  │ • Type-Aware Safe CSV Exporter        │                │                │
│  └──────────────────┬────────────────────┘                │                │
└─────────────────────┼─────────────────────────────────────┼────────────────┘
                      ▼                                     ▼
┌─────────────────────────────────────┐  ┌───────────────────────────────────┐
│ Customer BYOS (Permanent CRM Truth) │  │ Express Backend (Server-Side)     │
│ • Google Drive / OneDrive / Dropbox │  │ • Managed Gemini AI Gateway       │
│ • Local Folder (single-browser)     │  │ • Async Job Queue + Real Progress │
│ • Partitions incl. CRM History      │  │ • Atomic Credit Reserve / Refund  │
│ • IndexedDB v5 (cache/queue/index)  │  │ • Dodo Webhooks (HMAC verified)   │
└─────────────────────────────────────┘  └───────────────────────────────────┘
```

### Key Controlled Implementation Phases (Additive, Preservation-First)
1. **Phase 0 — Audit *(Complete)***: Read-only repository, 81/81 HTML reference, invariants, and risk audit finished.
2. **Phase 1 — Shared Design Foundation**: Reconcile global Precision Studio tokens, Light/Dark variables, radii (`16px`/`12px`/`8px`/`6px`), hairline borders, shared cards/tables/buttons/inputs/modals/drawers/segmented controls, and remove legacy decorative left stripes.
3. **Phase 2 — Existing Screen Redesign**: Redesign Complete Mode (exact 16-item nav order, fluid desktop widths on Billing/Feedback/Settings), Simple Mode (preserving simplified hierarchy), and Master Admin Console (fluid width, full Dark Mode parity), plus Auth, Command Palette, Onboarding, and Quick Log docks.
4. **Phase 3 — Expanded CRM History**: Add additive BYOS-partitioned `crmHistory` support with deterministic event IDs, idempotent writes, legacy `localStorage` read compatibility, RBAC filtering, `Undated / Legacy` handling, vertical stack UI (KPI cards → filters → Month/Week calendar → spreadsheet register + Timeline Drawer), and type-aware formula-safe CSV export.
5. **Phase 4 — Dedicated Veylo AI Workspace & Phase 1 Ask Your CRM**: Promote Veylo AI to a full-page dual-pane workspace with searchable sessions, prompt templates, optional Lead/Deal context, saved insights, strict allowlist query engine (`0` credits), future RAG retrieval interface, real backend progress display, pre-flight `1`-credit confirmation, and context-minimized safe Gemini prompts. Reconcile the `aiEnabled` dual-source guard without breaking BYOS rules.
6. **Phase 5 — Historical Deal Intelligence**: Wire explainable similarity matching into the real Contact-to-Deal creation flow, Deal Detail Drawer, and Veylo AI Workspace with conservative sample labels (`0`, `1–2`, `3–4`, `5+`), strict 4-section output separation, and explicit confirmation before any CRM write.
7. **Phase 6 — Integration, Verification & Honest Reporting**: Execute full automated and manual verification matrix below and produce a status report reflecting exact tested outcomes.

---

## 7. Mandatory Verification & Status Reporting Matrix

| Verification Layer | Required Checks |
| :--- | :--- |
| **Unit & Engine Tests** | Deterministic history IDs & idempotency; `Undated / Legacy` handling; type-aware CSV injection (blocking formulas, **preserving negative numbers**); Ask Your CRM allowlist validation, RBAC pre-filtering, currency isolation, timezone & duplicate handling; Historical Deal Intelligence factor exclusion & conservative thresholds (`0`, `1–2`, `3–4`, `5+`). |
| **Integration Tests** | Strict BYOS history persistence & offline queue (zero Firestore CRM writes, no silent fallback); AI credit pre-flight, `AI_STARTER_CREDITS` (`5`, `company_admin` only), atomic reserve/idempotency/refund/`outcome_unknown` reconciliation; 4-role RBAC & `staffVisibilityMode` (`all`/`assigned`); Dodo billing regressions; prompt-override sanitization & context minimization. |
| **Playwright E2E & Visual Matrix** | Complete Mode, Simple Mode, and Master Admin Console in **Light & Dark** themes across **`1440×900`**, **`1024×768`**, and **`390×844`** — verifying zero horizontal overflow, legible contrast, modal/drawer `16px` radii, fluid widescreen widths, History Month/Week toggle + CSV export, Veylo AI dual-pane flow, and Historical Deal Intelligence across all 3 entry points. |
| **Build & Static Checks** | Real TypeScript check (`tsc --noEmit`), lint, and production Vite/server build (`npm run build`), plus existing 14 API + 31 unit + 2 E2E test suites. |
| **Honest Status Taxonomy** | Final report labels every item strictly as one of: **Implemented**, **Implemented-not-tested**, **Tested-and-passed**, **Partially-implemented**, **Blocked**, or **Not-implemented**. Never claim unrun checks passed. |
