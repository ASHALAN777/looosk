# Clean Removal of Automations Page & Sidebar Navigation

Streamline the Veylo CRM navigation and workspace by removing the Automations view, sidebar navigation item, command palette shortcut, and stale-deal banner, keeping the Complete Mode sidebar laser-focused on core revenue tools (Dashboard, Pipeline, Contacts, Companies, Activities, Quotes, Outreach & Forms, Meeting Scheduler, Files, Reports, Billing, Settings).

## User Review & Critical Decisions

> [!IMPORTANT]
> The following user preferences were confirmed in Phase 1 and govern the implementation:

- **Confirmed Decision 1 (Route Redirection)**: Any direct visit or bookmark to `/automations`, `?section=automations`, or `#/automations` will safely and immediately redirect to `/dashboard`.
- **Confirmed Decision 2 (Outbound Webhooks)**: Outbound webhook trigger dispatches and client state will be completely removed from the workspace while keeping backend API validation tests intact.
- **Confirmed Decision 3 (Stale-Deal Sweep Banner)**: The Smart Stale-Deal Sweep alert banner and sweep button will be removed completely from `DashboardView.tsx` and the workspace.

---

## 1. Overview & Core Concept

- **What It Does**: Prunes the separate Automations section from Veylo CRM across both `/live` Demo and signed-in workspaces, concentrating user focus on primary revenue-generating tools.
- **Target Audience**: B2B sales reps, founders, and account executives who need a fast, uncluttered interface without workflow builder complexity.
- **Key Value**: Zero dead links, zero broken state dependencies, cleaner sidebar navigation, and 100% preserved reliability for Contacts, Pipeline Kanban, Quotes, Public Lead Forms, and Meeting Scheduler.

---

## 2. User Experience & Navigation Changes

### A. Sidebar & Top Bar
- **Sidebar (`Sidebar.tsx`)**: Remove the `{ id: 'automations', label: 'Automations', icon: Zap }` entry from `COMPLETE_NAV_ITEMS`. The sidebar cleanly transitions from `Scheduler` (Meeting Scheduler) directly to `Files` and `Reports`.
- **Top Bar (`TopBar.tsx`)**: Remove `'automations'` from the breadcrumb title dictionary.
- **Quick Jump / Command Palette (`CommandPaletteModal.tsx`)**: Remove the `'Go to Automations'` command entry.

### B. Routing & Redirection
- **Safe Fallback (`CrmWorkspace.tsx`)**:
  - Remove `'automations'` from `VALID_NAV_SECTIONS` and `COMPLETE_MODE_SECTIONS`.
  - In `parseSectionFromLocation()`, detect any query parameter (`?section=automations`) or hash (`#/automations`) and normalize it to `'dashboard'`.
  - Remove the lazy import for `AutomationsView` and the `{effectiveSection === 'automations' && <AutomationsView ... />}` render branch.

### C. Dashboard View Streamlining
- **Dashboard (`DashboardView.tsx`)**: Remove the stale-deal alert banner and sweep button props (`staleDeals`, `staleSweepFeedback`, `onRunStaleSweep`), keeping the top of the dashboard opening cleanly with Row 1 KPI cards as previously locked in.

### D. Component Deletion
- **Delete File**: Remove `src/components/AutomationsView.tsx` so there are zero orphaned or unused UI components.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1: Direct Deletion vs. Stubbing**:
  - *Chosen Approach*: Completely delete `AutomationsView.tsx` and remove the route branch from `CrmWorkspace.tsx`.
  - *Why*: Eliminates dead bundle weight and ensures zero confusion about whether automations are active.
- **Decision 2: Core CRM Decoupling**:
  - *Chosen Approach*: In `useCrmData.ts`, ensure `createContact`, `updateDeal` (Kanban drag-and-drop), and `createQuote` execute directly without waiting on or dispatching automation rules.
  - *Why*: Guarantees rock-solid reliability for core CRM interactions.
- **Decision 3: Safe Redirection to Dashboard**:
  - *Chosen Approach*: Intercept any legacy `/automations` URL in `parseSectionFromLocation` and route to `dashboard`.
  - *Why*: Prevents 404s or blank screens if a user opens a bookmarked link or presses the browser back button.

---

## 4. Technical Architecture & Navigation Mapping

```
┌────────────────────────────────────────────────────────────────────────┐
│                        Veylo CRM Streamlined                           │
├────────────────────────────────────────────────────────────────────────┤
│  Sidebar Navigation Items (Laser-Focused on Core Revenue)              │
│  ├── Dashboard          (/dashboard)                                  │
│  ├── Pipeline (Kanban)  (/pipeline)                                   │
│  ├── Contacts           (/contacts)                                   │
│  ├── Companies          (/companies)                                  │
│  ├── Activities         (/activities)                                 │
│  ├── Quotes & Invoices  (/quotes)                                     │
│  ├── Outreach & Forms   (/campaigns)                                  │
│  ├── Meeting Scheduler  (/scheduler)                                  │
│  ├── Files & Storage    (/files)                                      │
│  ├── Reports            (/reports)                                    │
│  ├── Billing            (/billing)                                    │
│  └── Settings           (/settings)                                   │
│                                                                        │
│  Legacy URL /automations ──[Redirect]──> Dashboard                    │
│                                                                        │
│  Removed:                                                              │
│  ✕ Sidebar 'Automations' item                                         │
│  ✕ AutomationsView.tsx component                                       │
│  ✕ Dashboard stale-deal alert banner                                   │
│  ✕ Command palette automations shortcut                                │
└────────────────────────────────────────────────────────────────────────┘
```

### Verification Plan
1. **Compilation & Linting**: Run `compile_applet` and `lint_applet` together to verify zero TypeScript errors or missing imports.
2. **Automated Tests**: Run `npm test` to ensure all unit and API tests pass.
3. **Interactive Validation**:
   - Verify sidebar in `/live` Demo and authenticated workspace shows no Automations item.
   - Verify visiting `?section=automations` smoothly redirects to Dashboard.
   - Verify creating contacts, moving deals on Kanban, creating quotes, and public form submissions function cleanly.
