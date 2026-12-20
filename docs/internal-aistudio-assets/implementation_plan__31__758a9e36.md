# Veylo CRM — Strict BYOS Partitioned Storage, 10K Scale & Team Hub Blueprint (Final Technical Revision)

This blueprint specifies the incremental upgrade of Veylo CRM to a **strict Bring Your Own Storage (BYOS)** partitioned JSON architecture scaled for **10,000 active users**, paired with a **6-Section Expandable Team Hub** identical across Simple and Complete modes. All permanent CRM and team business data resides exclusively in customer BYOS, while Firestore is strictly confined to minimal SaaS metadata.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> Your 10 final technical corrections have been applied in full. Please review these confirmed architectural boundaries before implementation begins.

- **Strict Firestore Boundary**: Firestore will store **only** minimal SaaS identity, workspace membership, authorization (the 4 system roles + company-scoped custom roles), billing/seat entitlements, encrypted OAuth token envelopes, and minimal opaque coordination pointers. Firestore will **never** store permanent CRM records, temporary public lead payload queues, transfer payloads, CRM backups, synchronization queues, or permanent team business settings/notifications/audit history.
- **Dedicated Non-Firestore Encrypted TTL Staging**: Temporary inbound public form leads and cross-workspace transfer payloads use a **dedicated encrypted, bounded-TTL staging store outside Firestore** (server-managed encrypted TTL spool), deleting staged payloads only after verified BYOS delivery or TTL expiration.
- **Journaled Recoverable Writes (No False Atomic Claims)**: Cross-provider BYOS operations do not claim distributed atomic transactions; instead, they use **journaled staged writes, SHA-256 checksums, documented provider conditional metadata commits, startup recovery, and safe cleanup**.
- **Canonical Partition Naming & Thresholds**: Numbered collection partition files (`contacts-001.json`, `deals-001.json`, `activities-001.json`, etc.) split at **500 records or 512 KB**, paired with stable internal partition identifiers, separate oversized-record files with stable references, and rebuildable secondary indexes.
- **6-Section Team Hub Parity & Authoritative Seat Enforcement**: Both Simple Mode and Complete Mode share the exact same **6 Team Hub submenu items**, workflows, permissions, and backend-authoritative seat calculations (`purchased - active - pending`).

---

## 1. Overview & Core Concept

- **What It Does**:
  - **Strict BYOS Partitioned Engine**: Relocates all CRM records, pipelines, custom fields, forms, attachments, recycle bin entries, team settings, team notifications, and governance/business audit logs strictly into customer BYOS (**Google Drive**, **Microsoft OneDrive**, **Dropbox**, or **Local Folder**).
  - **Non-Firestore Encrypted Staging & IndexedDB Working Layer**: Uses IndexedDB strictly as a temporary client cache and dependency-ordered idempotent operation queue, alongside a dedicated non-Firestore server encrypted TTL spool for offline public form leads and staged transfers.
  - **6-Section Expandable Team Hub**: Embeds complete team governance, backend-enforced seat quotas, company-scoped custom roles, private workspace isolation, scoped sharing/assignment, recoverable ownership transfers, and non-private aggregate analytics inside one collapsible sidebar group.
- **Target Audience / Persona**: Individual sales professionals and multi-rep teams needing zero-bloat storage ownership, strict rep privacy, predictable 10K-user responsiveness, and transparent outage/sync reporting.
- **Key Value**: Removes Firestore CRM read/write bottlenecks, guarantees customer data sovereignty, handles real-world provider concurrency/outage constraints honestly, and prevents silent data loss or double-counted revenue metrics.

---

## 2. User Experience & Visual Design

### Visual Identity & Mode Parity
- **Aesthetic Direction**: Retains Veylo CRM's **Precision Studio** SaaS aesthetic (low-contrast structural borders, `tabular-nums`, semantic status accents, and full light/dark theme support).
- **Simple vs. Complete Mode Parity**: Controlled exclusively by the existing global Simple/Complete toggle. Simple Mode simplifies layout density and surfaces essential actions; Complete Mode unlocks advanced multi-column tables, granular permission matrices, deep filters, and diagnostics. Neither mode ever removes, disables, or hides any Team Hub feature, record, or permission.

### Expandable Team Hub Navigation (Identical 6 Sections in Both Modes)
One expandable **Team Hub** entry in the existing sidebar displays a live backend-authoritative seat counter (e.g., *"7 of 10 seats used · 3 available"*, reflecting active members and reserved pending invites) plus an **Invite Member** CTA and exactly six submenu pages:

1. **Team Overview**: Live KPI strip (Active Members, Purchased/Used/Available Seats, Pending Invites, Pending Shares, Pending Transfers, Verified Closed-Won Deal Value), actionable queue, and quick invite launch.
2. **Members & Invitations**: Active roster (suspend/reactivate/remove/role assign) and single-use invitation management handling duplicate checks, concurrent seat-limit enforcement, expiry countdowns, resend, and revocation.
3. **Roles & Permissions**: Displays the 4 locked system roles (`master_admin`, `admin_staff`, `company_admin`, `company_staff`) plus a **Company-Scoped Custom Role Builder** capped strictly inside the Company Owner's own company and capability ceiling.
4. **Lead & Deal Collaboration**: Unified console for **Scoped Sharing** (share to 1, selected, or all eligible teammates with recipient preview, Accept/Reject, and Revoke), **Lead Assignment** (manual, manager-selected, or owner-enabled Round-Robin), and **Recoverable Ownership Transfers** (Original/Previous/New Owner lineage, transfer state visibility, retry/cancel recovery).
5. **Performance & Revenue**: Authorized, verifiable aggregate team analytics (date/rep/role/type filters) and **Revenue Attribution** locked to one primary attribution rule per company (zero double counting, labeled **"Closed-Won Deal Value"** unless payment-verified), never exposing private rep notes or unrelated workspace records.
6. **Team Activity & Settings**: BYOS-persisted **Team Notifications** (deduplication, read/unread, preferences, optional email alert dispatch), chronological **Team Activity & Governance Audit Stream**, and **Team Settings** (routing rules, share acceptance policy, transfer safeguards, private workspace posture).

### Honest Sync, Discovery, Migration & Outage UX
- **Smart Folder Discovery & Prompted Legacy Migration**: Distinguishes parent folder vs. `Veylo_CRM_Data`, validates schemas/workspace UUIDs, disambiguates multiple workspaces, warns on read-only permissions, and prompts users before running a resumable migration when `veylo-crm-data.json` is detected.
- **Honest Persistence Messaging**: Status indicators never promise guaranteed writes during outages; they explicitly distinguish **Verified Persisted to BYOS**, **Saved Locally (Queued — Pending BYOS Sync)**, **Write Failed / Retrying with Backoff**, **Reconnect / Permission Required**, **Queued in Temporary Ingress Relay (TTL)**, **Expired / Dead-Lettered**, and **Conflict Copy Created**.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Zero Firestore CRM, Queue, Backup, or Team-Business Storage**
  - *Chosen Approach*: Audit and remove all Firestore CRM `onSnapshot` listeners, CRM subcollection reads/writes, `inbound_lead_queue` payload storage, backup snapshots, and permanent team settings/notifications/audit history from Firestore. Keep only minimal auth/workspace pointers, membership, 4-role + company-custom-role authorization, billing/seat entitlements, encrypted OAuth refresh tokens, and minimal opaque coordination state.
  - *Why*: Enforces strict BYOS ownership, prevents Firestore read explosions at 10K active users, and eliminates PII/business data leakage into cloud databases.

- **Decision 2 — Canonical Numbered Partitions + Journaled Staged Writes**
  - *Chosen Approach*: Standardize canonical partition filenames inside `Veylo_CRM_Data/<workspace-slug>/`:
    - Numbered entity partitions (`contacts-001.json`, `deals-001.json`, `companies-001.json`, `activities-001.json`, `quotes-001.json`, `audit-001.json`, `team-activity-001.json`) split at **500 records or 512 KB**, each carrying a stable internal partition ID.
    - Oversized records (>512 KB) stored separately (`oversized/<record-id>.json`) with stable pointer references inside the collection partition.
    - Lightweight `manifest.json` + per-collection metadata files (`<collection>.meta.json`) + rebuildable indexes (`indexes/*.json`) + `team-settings.json` / `team-notifications.json`.
  - *Write Protocol*: Rather than claiming distributed atomic transactions across storage providers, writes execute as: (1) write staged partition/journal record with `SHA-256` checksum, (2) verify staged content, (3) perform conditional metadata commit on collection meta/manifest, (4) clean up superseded temporary staging only after verification, and (5) recover/reconcile unfinished journals or orphaned partitions on startup.

- **Decision 3 — Verified, Documented Provider-Specific Concurrency**
  - *Chosen Approach*: Implement explicit, tested concurrency strategies matching each provider's documented API capabilities:
    - **Google Drive**: Conditional `PATCH` using HTTP `If-Match` against the file's ETag (plus head/revision verification before/after write and conflict-copy fallback on `412 Precondition Failed`), `401` token refresh deduplication, `429`/`Retry-After` backoff, and separated `drive.file` vs. optional Gmail scopes.
    - **Microsoft OneDrive**: Documented HTTP `If-Match` header with Microsoft Graph `eTag` on `PUT` content uploads (plus upload sessions for oversized payloads and `429`/`Retry-After` backoff).
    - **Dropbox**: Documented `mode: { ".tag": "update", "update": rev }` on `/2/files/upload` (returning explicit `409` conflict on stale revision) plus upload sessions and rate-limit handling.
    - **Local Folder (Browser File System Access API)**: Because local directory handles lack cross-process ETag locks, verify pre-write `file.lastModified` and `SHA-256` digest against the last-read baseline, stage via writable stream/temp handle verification where supported, and write a non-destructive conflict copy if external modification occurred mid-flight, alongside `queryPermission`/`requestPermission` handling and browser capability detection.

- **Decision 4 — Non-Firestore Encrypted Bounded-TTL Staging for Leads & Transfers**
  - *Chosen Approach*: Store temporary encrypted public form submissions and staged cross-workspace transfer payloads in a **dedicated encrypted, bounded-TTL server spool outside Firestore** (with configurable storage cap, request/size validation, spam/honeypot/rate limits, idempotency keys, retry limits, dead-letter handling, and automatic TTL expiration cleanup). Staged payloads are deleted strictly after destination BYOS write verification or TTL expiry; minimal opaque coordination metadata tracks state without storing business record payloads in Firestore.

- **Decision 5 — Authoritative Backend Seat Enforcement & Recoverable Transfer State Machine**
  - *Chosen Approach*: Compute available seats server-side inside transactional seat checks (`purchasedSeats - activeMembers - reservedPendingInvitations`), guarding against duplicate invites to the same email, concurrent redeem races, expired invite cleanup, and suspended member seat accounting. Ownership transfers run through a recoverable state machine (`initiated → staged → awaiting_destination_ack → destination_verified → completed` or `failed/cancelled/expired`), preserving the sender's record on any failure and recording Original, Previous, and New Owner lineage only after verified destination persistence.

- **Decision 6 — Strict Incremental Implementation & Honest Verification**
  - *Chosen Approach*: Audit existing routes/hooks first, refactor incrementally across four verified phases, preserve all working CRM/auth/billing/AI/BYOK/offline features, and publish repeatable test evidence across all four providers, security isolation, backup restoration into usable workspaces, and progressive `100 → 10,000` active user load benchmarks.

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Persistence & Staging Boundary Diagram

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                     CLIENT APPLICATION (React + TS + Vite)                   │
│  • Existing CRM Views (Simple & Complete) + 6-Section Expandable Team Hub    │
│  • Partition Engine: 500 records / 512 KB split + Oversized Record Offload   │
│  • IndexedDB Working Layer: Idempotent Op-Queue, Dependency Order, Backoff   │
└──────────────┬──────────────────────────────────┬────────────────────────────┘
               │ Provider-Specific Adapters       │ Auth, RBAC, Seats,
               │ (Drive If-Match / OneDrive eTag  │ Encrypted TTL Spool APIs
               ▼  Dropbox rev / Local Hash+Perm)  ▼
┌──────────────────────────────────┐  ┌────────────────────────────────────────┐
│ CUSTOMER BYOS (Sole Truth)       │  │ EXPRESS SERVER (App Layer)             │
│                                  │  │  • Authoritative Seat & Role Enforcer  │
│ Veylo_CRM_Data/<ws-slug>/        │  │  • Encrypted Bounded-TTL Staging Spool │
│  ├── manifest.json (light root)  │  │    (Non-Firestore: Public Leads, DLQ,  │
│  ├── <col>.meta.json (checksums) │  │     Staged Transfers; Delete on ACK)   │
│  ├── contacts-001.json (≤512KB)  │  └──────────────────┬─────────────────────┘
│  ├── deals-001.json    (≤512KB)  │                     │ Minimal Metadata Only
│  ├── audit-001.json / team-*.json│                     ▼
│  ├── oversized/<record-id>.json  │  ┌────────────────────────────────────────┐
│  ├── indexes/*.json (rebuild)    │  │ MINIMAL FIREBASE (Auth + SaaS Meta)    │
│  └── attachments/*               │  │  • Auth, Membership, 4 Roles + Custom  │
│                                  │  │    Company Roles, Entitlements/Seats,  │
│  [Write Journal + Recovery Log]  │  │    Encrypted OAuth Vault, Opaque Coord │
└──────────────────────────────────┘  └────────────────────────────────────────┘
```

### Journaled Staged Write & Recoverable Transfer Flow

```
  [Journaled BYOS Partition Write]
   Create Write Journal ─▶ Stage Partition Data + SHA-256 ─▶ Verify Staged Payload
         ▲                                                            │
         └──(Startup Orphan/Journal Recovery)                         ▼
   Cleanup Old Superseded Staging ◀── Conditional Metadata Commit (If-Match / rev)

  [Team Hub: Private Workspace Isolation & Verified Transfer]
   Private Rep A BYOS ──(Encrypted Non-Firestore Staging)──▶ Rep B BYOS Write
         │                                                        │
   [Failure/Timeout: Preserve Origin] ◀── Verify Checksum ────────┴──▶ Verified? Commit Transfer
                                                                       (Orig/Prev/New Owner Logged)
```

### Interactive Component & State Mapping
- **Sidebar & Dual-Mode Team Hub Shell**: One collapsible **Team Hub** section displaying live backend-authoritative seat availability and six identical submenu routes (`Team Overview`, `Members & Invitations`, `Roles & Permissions`, `Lead & Deal Collaboration`, `Performance & Revenue`, `Team Activity & Settings`) across Simple and Complete modes.
- **Collaboration, Seats & Role State Controllers**: Enforce backend seat counts, duplicate/expired invite invariants, company-scoped custom role ceiling checks, private workspace access denial, scoped share accept/reject/revoke, manual/round-robin lead routing, and recoverable transfer state transitions.
- **BYOS Adapter, Discovery & Recovery UI**: Validates folder structure, prompts before legacy migration, surfaces provider-specific auth/permission/quota/throttling errors, displays honest queued/failed/persisted states, and drives full export/restore verification.

### Phased Execution & Acceptance Gates
1. **Phase A — Persistence Audit & Non-Firestore Security Boundaries**: Eliminate Firestore CRM listeners/writes/queues/backups, deploy updated Firestore rules, enforce backend-authoritative seat logic, harden OAuth scopes/PKCE/refresh deduplication, and move public lead & transfer staging to the encrypted non-Firestore bounded-TTL spool.
2. **Phase B — Canonical Partitioned BYOS Engine & Provider Reliability**: Implement `contacts-001.json` / `deals-001.json` partitions (`500 records / 512 KB`), oversized record offloading, journaled staged writes with checksums, provider-specific conditional concurrency adapters, dependency-ordered IndexedDB queue recovery, prompted legacy migration, and full restore verification.
3. **Phase C — 6-Section Expandable Team Hub (Simple & Complete Parity)**: Build all 6 Team Hub sections with identical features across both modes, 4 system roles + company-scoped custom roles, private workspace isolation, scoped sharing/assignment, recoverable ownership transfers, aggregate attribution analytics, and BYOS-persisted team notifications/audit/settings.
4. **Phase D — Automated, Security, Recovery & Progressive 10K Load Verification**: Execute independent provider tests, offline crash/recovery tests, RBAC isolation tests, end-to-end backup-to-usable-workspace restoration tests, real-browser dual-mode checks, and repeatable `100 → 500 → 1,000 → 2,500 → 5,000 → 10,000` active-user load tests—reporting each requirement honestly as `PASS`, `FAIL`, `BLOCKED`, or `NOT TESTED`.
