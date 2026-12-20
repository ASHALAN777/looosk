# Precision Studio Redesign for Veylo CRM (User-Facing Experience)

A complete visual craft overhaul across the entire user-facing application—unifying the workspace shell, every sales and billing view, all modals and drawers, sign-in screens, and public lead forms under a cohesive Precision Studio Light design system while keeping every existing button, workflow, state hook, and backend handler untouched.

### User Review & Critical Decisions

> [!IMPORTANT]
> **Strict Functional Preservation Guarantee**: Zero business logic, API payloads, Firestore operations, button actions, tab routes, or test identifiers will be changed or removed. Every existing button, modal trigger, form submission, and keyboard shortcut continues to run the exact same logic underneath a refined visual layer.

- **Confirmed Visual Aesthetic**: **Precision Studio Light with Deep Slate Sidebar** — crisp daylight canvas paired with a quiet deep-slate navigation rail and focused cobalt accents reserved strictly for primary actions and active states.
- **Confirmed Depth & Density**: **Crisp Hairline Borders & Tight Workbench Density** — flat single-elevation surfaces bounded by whisper-quiet `1px` hairlines (`4px`/`8px` grid rhythm, `40px–44px` compact table rows, `16px–20px` card padding) with no heavy drop shadows or nested card boxes.
- **Confirmed Typography**: **Plus Jakarta Sans** (structural display & headings) + **DM Sans** (high-scannability workbench prose) + **JetBrains Mono** (strictly aligned `tabular-nums` for currency, probabilities, counts, and timestamps).
- **Confirmed Scope**: **Entire User-Facing Experience** — workspace navigation shell, all CRM views (Simple & Complete modes), Pricing & Billing, Feedback, Settings, all drawers/modals, Sign-In / Auth Portal, and Public Lead Capture Forms (admin console left untouched).

---

### 1. Overview & Core Concept

- **What It Does**: Elevates the entire user-facing workspace from generic utility cards into a cohesive, high-craft revenue workbench inspired by Linear and Stripe—establishing unmistakable visual hierarchy, consistent concentric geometry, quiet inset form controls, and razor-sharp tabular financial alignment.
- **Target Audience / Persona**: Founders, account executives, and small-business operators moving rapidly between pipeline boards, contact timelines, quotes, outreach drafts, and billing controls throughout the workday.
- **Key Value**: Faster visual scanning under daily load—users immediately separate hero metrics from supporting labels, locate interactive inputs without heavy borders, and experience consistent craft from public sign-in to deep record inspection.

---

### 2. User Experience & Visual Design

#### Domain Exploration (Craft Foundation)
- **Domain Territory**: Commercial ledger, deal desk, revenue forecast sheet, dispatch board, signed proposal, and client intake docket.
- **Color World**: Architectural blueprint paper (`#F8FAFC`), crisp drafting vellum (`#FFFFFF`), recessed graphite input wells (`#F1F5F9`), deep slate ink (`#0F172A`), obsidian drafting rail (`#0B1120`), precision cobalt ink (`#2563EB`), settled ledger emerald (`#059669`), deadline amber (`#D97706`), and overdue crimson (`#DC2626`).
- **Signature Element**: **Hairline-Precision Ledger Framing** — single-elevation cards framed by subtle `1px` rgba hairlines, recessed inset input wells (`darker than their parent surface` to invite typing without noisy borders), unboxed typographic metadata joined by middots (`·`), and vertically aligned `tabular-nums` financial columns.
- **Rejected Defaults**:
  1. *Nested "Cards Within Cards"* → Replaced with subtle tonal surface shifts and crisp horizontal hairline dividers inside a single card frame.
  2. *Capsule Pill Clutter* → Replaced static `rounded-full` status/tag badges with clean unboxed text paired with middot separators or small functional icons (retaining hue + explicit text labels for accessibility).
  3. *Flat Equal-Weight Metric Boxes* → Replaced with a 4-tier visual hierarchy (quiet `11px` uppercase-free/muted label, hero `26px–28px` semibold figure, secondary `12px` context line, and subdued metadata) so one focal point wins per view.

#### Key User Flows (Visual Refinement Across Touchpoints)
1. **Sign-In & Onboarding Flow**: Asymmetric two-column studio layout with `items-stretch` balance, clean inset email/password fields, subtle hairline preview framing, and unified modal elevation for walkthrough steps.
2. **Daily Shell Navigation**: Synchronized `56px` sticky header (`TopBar`) and deep-slate `240px` / `64px` collapsible navigation rail (`Sidebar`) without harsh left-border bars—using crisp `6px` rounded active states and unified `36px` (`h-9`) toolbar controls.
3. **Executive & Simple Today Views**: Visual dominance anchored on primary pipeline/action blocks, horizontal proportion bars with smooth compositor hover cues, and clean hairline-divided task rows with `40px` hit targets.
4. **Pipeline Kanban, Tables & Record Drawer**: Refined swimlanes with quiet header totals, compact `40px–44px` data table rows with clear numeric right-alignment, and a crisp slide-over 360° drawer using recessed composer tabs and clean timeline dividers.
5. **Quotes, Outreach & Lead Forms, Scheduler, Files & Billing**: Unified segmented controls, streamlined split builders free of nested box borders, clean pricing comparison cards with unmistakable active-pass clarity, and a matched studio Public Form experience that honors each workspace's custom brand accent color and logo.

#### Visual Identity & Theme Tokens
- **Canvas & Surfaces (`60%` neutral field / `30%` structural surfaces / `10%` accent)**:
  - `--bg-canvas`: `#F8FAFC` (crisp studio daylight canvas)
  - `--bg-surface`: `#FFFFFF` (primary card & table surface)
  - `--bg-surface-subtle`: `#F4F7FA` (hover / secondary strip tint)
  - `--bg-surface-inset`: `#F1F5F9` (recessed input wells, segmented track backgrounds)
  - `--bg-rail`: `#0B1120` with `--bg-rail-elevated`: `#111827` (quiet obsidian sidebar)
  - `--border-hairline`: `rgba(15, 23, 42, 0.08)` and `--border-hairline-strong`: `rgba(15, 23, 42, 0.14)`
  - `--accent-primary`: `#2563EB` (`hover: #1D4ED8`), focus ring `rgba(37, 99, 235, 0.18)`
- **Four-Level Ink Hierarchy**:
  - `--ink-primary`: `#0F172A` (headings, hero metrics, primary values)
  - `--ink-secondary`: `#334155` (body copy, table cells, action labels)
  - `--ink-tertiary`: `#64748B` (field labels, supporting descriptions)
  - `--ink-muted`: `#94A3B8` (placeholders, middot separators, disabled hints)
- **Typography & Concentric Radii**:
  - `Plus Jakarta Sans` (`600–700`, tight `-0.02em` tracking, `text-wrap: balance`) for display/headings, `DM Sans` (`400–500`, `1.5` line height) for UI prose, and `JetBrains Mono` (`tabular-nums`) for all currency, counts, percentages, and dates.
  - Strict concentric radius scale: `16px` (`rounded-2xl`) for modals, `12px` (`rounded-xl`) for primary cards, `8px` (`rounded-lg`) for inputs/buttons, `6px` (`rounded-md`) for nested segmented tabs (`outer - padding = inner`).
- **Interactive Feedback & Motion**:
  - Zero-latency availability on primary data; routine hover/active feedback settles within `150ms` using `cubic-bezier(0.23, 1, 0.32, 1)`.
  - Tactile `:active` micro-press (`scale(0.985)`) on primary action buttons, compositor-only (`transform`, `opacity`) modal/drawer transitions, and full `prefers-reduced-motion` support.

---

### 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Semantic CSS Variables + Reusable Surface Utility Tokens vs. Ad-Hoc Tailwind Classes**
  - *Chosen Approach*: Define clean semantic tokens and reusable hairline card, inset input, and segmented track classes in the global stylesheet (`:root` + `@theme`) and apply them consistently across every component, while preserving existing Tailwind layout/responsive classes.
  - *Why*: Eliminates visual drift across 40+ components and guarantees every button, table, input, and card shares exact border opacity, inset contrast, and radius math.
  - *Alternatives Considered*: Editing each component with raw `slate-*` utility strings independently (risks inconsistent shades and nested box clutter).

- **Decision 2 — Unboxed Metadata & Hairline Dividers vs. Pill Badges & Nested Card Boxes**
  - *Chosen Approach*: Convert static status tags, timestamps, and metadata rows into unboxed text with middot (`·`) separators and clean hairline dividers inside single-elevation white cards, reserving subtle surface fills strictly for interactive controls and clear semantic status markers (paired with explicit labels).
  - *Why*: Reduces visual noise on dense CRM screens (pipelines, contact tables, quotes, billing history) so users scan real numbers and actions effortlessly.
  - *Alternatives Considered*: Keeping bordered capsules around every tag and status (creates "badge fatigue" and weakens hierarchy).

- **Decision 3 — Strictly Zero Functional Regression**
  - *Chosen Approach*: Preserve every React prop, state hook, event handler (`onClick`, `onSubmit`, `onChange`, drag-and-drop handlers), `data-testid` selector, ARIA attribute, and keyboard shortcut across all components, plus save the finalized token/pattern contract into `.interface-design/system.md` for future consistency.
  - *Why*: Guarantees all 205 unit/API tests, E2E flows, and user workflows remain 100% intact.

---

### 4. Technical Architecture & Data Strategy *(Technical Reference)*

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    Global Design Token & Craft Layer                    │
│  (--bg-canvas, --bg-surface, --bg-surface-inset, --border-hairline,     │
│   4-level --ink-* scale, concentric radii, tabular-nums, motion curves) │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Applied uniformly (CSS classes untouched in logic)
       ┌───────────────────────────┼───────────────────────────┐
       ▼                           ▼                           ▼
┌──────────────┐          ┌─────────────────┐         ┌─────────────────┐
│ Workspace    │          │ User-Facing     │         │ Overlays, Auth  │
│ Shell        │          │ Workspace Views │         │ & Public Entry  │
│              │          │                 │         │                 │
│ • Sidebar    │          │ • Dashboard &   │         │ • Record Drawer │
│   (obsidian  │          │   Simple Today  │         │ • Quick Modals  │
│    rail)     │          │ • Pipeline &    │         │ • Command Pal.  │
│ • TopBar     │          │   Deals Table   │         │ • AI Copilot    │
│   (56px bar, │          │ • Contacts &    │         │ • Upgrade Modal │
│    inset     │          │   Companies     │         │ • Sign-In &     │
│    search)   │          │ • Quotes, Tasks │         │   Auth Portal   │
│ • Skeletons  │          │ • Outreach &    │         │ • Public Lead   │
│ • Banners &  │          │   Lead Forms    │         │   Capture Form  │
│   Call Dock  │          │ • Scheduler,    │         │                 │
│              │          │   Files, Reports│         │                 │
│              │          │ • Billing,      │         │                 │
│              │          │   Feedback,     │         │                 │
│              │          │   Settings      │         │                 │
└──────────────┘          └─────────────────┘         └─────────────────┘
       │                           │                           │
       └───────────────────────────┴───────────────────────────┘
                                   │
                                   ▼
      All existing hooks, API calls, Firestore bindings & test IDs preserved 1:1
```

- **State & Handler Mapping**:
  - *Workspace Shell (`Sidebar`, `TopBar`, `WorkspaceSkeleton`, `ExpiryWarningBanner`, `LiveCallDock`, `BackgroundJobsTray`, `BrandLogo`)*: Visual styling, height alignment (`56px` top bar), recessed search input, active rail state (tonal pill instead of thick left border), and typography hierarchy updated; collapse persistence, mode switcher, search dropdown, AI copilot, and quick-create menus retain exact handlers.
  - *Core CRM Views (`DashboardView`, `SimpleWorkspaceView`, `PipelineView`, `DealsTableView`, `ContactsView`, `CompaniesView`, `VirtualizedTable`, `SavedViewsBar`)*: Single-elevation card frames, 4-level metric hierarchy, clean `40px–44px` tabular table rows, unboxed status metadata, and hairline lane dividers; all drag-and-drop, inline editing, bulk actions, CSV import/dedupe, and filter state remain untouched.
  - *Revenue, Growth & Workspace Views (`QuotesView`, `ActivitiesView`, `OutreachView`, `CampaignsView`, `SchedulerView`, `FilesView`, `ReportsView`, `PricingBillingView`, `FeedbackView`, `SettingsView`)*: Nested card boxes replaced with flat dividers and subtle tonal zones, clean segmented tabs, aligned form grids, and crisp print/preview surfaces; all checkout, refund, pass override, BYOS/BYOK, email/WhatsApp launch, and form-builder actions remain identical.
  - *Overlays, Auth & Public Form (`RecordDetailDrawer`, `RecordModals`, `UpgradeModal`, `CommandPaletteModal`, `AiCopilotModal`, `OnboardingSetupModal`, `OnboardingWalkthroughModal`, `FilePreviewModal`, CSV/Dedupe modals, `SignInView`, `AuthPortal`, `PublicFormPage`)*: Concentric modal/drawer geometry, uniform backdrop scrims, recessed form controls, and consistent studio presentation on login and public forms while preserving workspace custom branding (`brandColor`, `logoUrl`) and form submission/resize bridges.
  - *Design System Memory*: Persist the finalized token and component measurement contract to `.interface-design/system.md` after verification so future sessions match the exact studio grid.
