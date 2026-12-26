# Veylo CRM — Local SQLite + Temporary PostgreSQL + 4-Hour Google Drive Archival Architecture

Build a local-first collaborative CRM synchronization system where **SQLite in the browser** provides fast local operations, **PostgreSQL** (configured solely via `DATABASE_URL`) acts as a temporary shared collaboration hub with real-time SSE delivery, and **Google Drive** serves as the permanent canonical CRM storage archived automatically after **4 continuous hours of workspace inactivity**.

> [!IMPORTANT]
> **Architecture Revision:** The previous 60-second periodic Google Drive upload strategy has been **completely removed**. Archival to Google Drive now triggers **only** on the server after a workspace has experienced **4 continuous hours** without a new accepted CRM change, followed by full read-back verification before any archived temporary payload is removed from PostgreSQL.

## User Review & Critical Decisions

- **Confirmed — Local-first store:** Install SQLite WASM with OPFS where supported and migrate existing IndexedDB workspace data, pending queues, and recovery state safely (retaining IndexedDB fallback for browsers without OPFS).
- **Confirmed — Temporary PostgreSQL testing:** Use the standard `pg` driver with bounded connection pooling, paired with a dual local verification setup — **PGlite** (real PostgreSQL engine runnable directly in this sandbox) and **Docker Compose PostgreSQL** for multi-connection `DATABASE_URL` integration tests.
- **Confirmed — Real-time collaboration:** Server-Sent Events (SSE) with workspace-scoped channels, short-lived server-issued stream tickets, sequence cursors, missed-event replay, and duplicate suppression.
- **Confirmed — Conflict handling:** Auto-merge disjoint field edits when safe; surface same-field edits, delete-vs-edit collisions, and permission-sensitive ownership/relationship conflicts in a **Conflict Resolution Drawer** without silent overwrites.
- **Confirmed — Active Cloud BYOS archival parity:** Run the exact same verified 4-hour archival flow for both **Google Drive** and **Dropbox** through Veylo's existing single-active-BYOS-provider broker (Local Folder stays local-only; OneDrive remains removed).
- **Confirmed — Cleanup timing:** Clean archived temporary CRM payload and operations (`seq_no <= W`) from PostgreSQL **immediately after** full read-back verification and manifest confirmation succeed. Minimum checkpoint metadata, schema, unresolved conflicts, and any ops arriving after `W` remain intact.
- **Confirmed — Manual Admin trigger:** Provide a Company Admin-only **Archive now** button in the Sync Status panel that invokes the exact same safe 10-step archival sequence (Staff cannot trigger it).

> [!WARNING]
> **Honest Recovery Boundary & Environment Constraints:**
> - If **both** PostgreSQL and every employee device holding unarchived local changes are permanently lost before the next verified 4-hour Google Drive archive, those unarchived changes cannot be guaranteed recoverable. The app will never claim data is permanently backed up until Google Drive read-back verification succeeds.
> - Real PostgreSQL `DATABASE_URL` tests require a running PostgreSQL server (provided via Docker Compose), and live Google Drive upload/read-back tests require real Company Admin OAuth credentials. Test reports will clearly separate PGlite engine tests, `DATABASE_URL` integration tests, mocked Drive tests, and live Drive OAuth tests.
> - No deployment, Coolify setup, Oracle Cloud provisioning, or destructive production migration will occur in this phase.

---

## 1. Overview & Core Concept

- **What It Does:** Employees work at local speed against SQLite WASM/OPFS with a durable outbox. Accepted edits commit transactionally to PostgreSQL and broadcast immediately to teammates over SSE. After a workspace stays quiet for 4 continuous hours, a server-side coordinator snapshots the accumulated CRM state into versioned, compressed JSON/JSONL files on the Company Admin's Google Drive, reads them back to verify checksums and completeness, publishes a new manifest, and *only then* cleans up the safely archived temporary CRM payload from PostgreSQL. When users return, Veylo restores from the latest verified Drive archive and reconciles any newer PostgreSQL or local outbox changes.
- **Target Audience:** Multi-user sales and operations teams collaborating across devices, with a Company Admin managing the single workspace-level Google Drive BYOS connection.
- **Key Value:** Zero-latency local editing, live team collaboration, dramatically fewer Google Drive API calls, predictable storage hygiene in PostgreSQL, durable crash recovery, and full hosting portability (future Coolify deployment requires only setting `DATABASE_URL`).

---

## 2. User Experience & Visual Design

### Exact Sync Status States & Honest Messaging
A compact **Sync Status Control** (anchored cleanly in the existing workspace controls — no bottom telemetry tickers, no pulsing fake dots, no pill-badge sandwiches) surfaces the exact real backend/local state, the **last successful cloud backup timestamp**, and a **Company Admin-only “Archive now”** action:

1. **Saved on this device** — Written to local SQLite/outbox, not yet committed to PostgreSQL.
2. **Shared with team** — Committed to PostgreSQL and broadcast to authorized teammates.
3. **Waiting for Google Drive archival** — Safely in PostgreSQL; server inactivity timer active until 4 quiet hours elapse.
4. **Archiving to Google Drive** — Archival lock acquired and archive upload in progress.
5. **Verifying Google Drive backup** — Reading uploaded files back to confirm checksums and sequence coverage.
6. **Backed up to Google Drive** — Only shown *after* read-back verification and manifest publication succeed.
7. **Conflict needs attention** — One or more concurrent edits require authorized user resolution.
8. **PostgreSQL unavailable** — Edits remain safely queued locally; team sync paused until PostgreSQL reconnects.
9. **Google Drive needs reconnection** — Token expired or Drive inaccessible; PostgreSQL retains unarchived data untouched with admin reconnect guidance.
10. **Recovery in progress** — Restoring verified Drive archive and replaying newer PostgreSQL / local outbox operations.

### Key User Flows
1. **Immediate local write:** Create/edit/delete updates local SQLite and its durable outbox in a single transaction; UI updates instantly without waiting for PostgreSQL or Google Drive.
2. **Live team collaboration:** Authorized members receive SSE updates right after PostgreSQL commits, with automatic cursor replay after reconnects.
3. **Returning after inactivity:** Opening Veylo verifies auth/workspace, checks the latest verified Drive manifest *and* checks PostgreSQL for newer accepted operations beyond the archived watermark, restores or incrementally reconciles local SQLite without overwriting pending local outbox edits, and subscribes to SSE.
4. **Conflict Resolution Drawer:** Slide-over drawer matching Veylo's existing light/dark theme tokens (`--bg-canvas`, `--surface-lowest`, `--text-primary`, `--border-hairline`, `--primary`, semantic emerald/amber/rose with explicit text/icon labels). Displays side-by-side *Base*, *Yours*, and *Team's* values using tabular numerals (`tabular-nums`), unboxed `·`-separated metadata, touch-friendly controls, one-click field selection (*Keep mine* / *Use team's* / *Custom value*), and a single **Apply resolution** action. All surfaces include complete light/dark pairs, loading skeletons, empty states, and clear error recovery actions.

---

## 3. Key Product Decisions & Trade-Offs

- **4-Hour Server-Side Inactivity Archival (Replacing 60s Uploads):**
  - *Chosen Approach:* Track each workspace's latest accepted change timestamp and sequence watermark in PostgreSQL. Every accepted CRM change resets the 4-hour countdown (`14,400,000 ms` production default). A server-side coordinator (never browser timers) triggers archival only once 4 continuous hours pass without a new accepted change.
  - *Why:* Eliminates continuous Drive churn, rate-limit pressure, and redundant partial snapshots during active workdays while preserving immediate collaboration through PostgreSQL.
  - *Alternatives Considered:* 60-second background uploads cause excessive Drive API traffic and manifest churn; client-side timers are unreliable across closed tabs and conflicting employee clocks.
- **SQLite WASM/OPFS with IndexedDB Bridge:**
  - *Chosen Approach:* Run SQLite WASM backed by OPFS where supported, performing a one-time idempotent migration from Veylo's existing IndexedDB database (workspace snapshots, pending sync queue, conflicts, recovery state) and retaining IndexedDB fallback when OPFS is unavailable. Never upload binary `.sqlite` files to Google Drive.
  - *Why:* Provides genuine single-transaction local durability (record mutation + outbox insert together) while protecting existing browser sessions and restricted browsers.
- **Temporary PostgreSQL Hub (`DATABASE_URL` + `pg` + Versioned SQL):**
  - *Chosen Approach:* Strict server-side `DATABASE_URL` validation, secret redaction, bounded `pg` pool, parameterized SQL, forward-only versioned migrations, reconnect backoff, and graceful shutdown. **No in-memory substitute** is allowed for persistent PostgreSQL sync state.
  - *Why:* Environment-independent portability across local Postgres, Docker, staging, and Coolify without heavy ORM abstraction.
- **Structured, Read-Back-Verified Google Drive Archive:**
  - *Chosen Approach:* Reuses the existing Company Admin-connected BYOS transport (Staff inherit; OAuth refresh tokens stay encrypted server-side). Uploads versioned, gzip-compressed JSON/JSONL files, reads them back from Drive to verify byte contents, SHA-256 checksums, schema version, and sequence coverage, and publishes `manifest.json` *only after* verification succeeds.
  - *Why:* Protects canonical CRM history from partial uploads, silent corruption, timeouts, and cross-device schema drift.
- **Conditional PostgreSQL Cleanup After Verification:**
  - *Chosen Approach:* Deletes only archived temporary CRM payload and operation history covered by the verified watermark `W`. Keeps database schema, minimum checkpoint metadata (latest verified manifest pointer, archive ID, archived watermark, schema version), unresolved conflicts, and any operations accepted *after* `W`.
  - *Why:* Keeps temporary PostgreSQL lean between active sessions without losing a single newer edit or breaking future restore/reconciliation.

---

## 4. Technical Architecture & Data Strategy

### System Architecture Diagram

```
┌───────────────────────────────────────────────────────────────────────────┐
│                         EMPLOYEE DEVICE (Browser)                         │
│  ┌──────────────────────┐  ┌─────────────────────┐  ┌──────────────────┐  │
│  │  CRM Views & Drawers │◄─┤  Sync Engine &      │◄─┤  Sync Status &   │  │
│  │  (Instant Local UI)  │  │  Durable Outbox     │  │  Conflict Drawer │  │
│  └──────────┬───────────┘  └──────────┬──────────┘  └──────────────────┘  │
│             │ single tx               │ HTTPS + Bearer / SSE ticket       │
│  ┌──────────▼───────────┐             │                                   │
│  │  SQLite WASM / OPFS  │             │                                   │
│  │  (fallback: IDB)     │             │                                   │
│  │  • CRM records       │             │                                   │
│  │  • Outbox & cursors  │             │                                   │
│  │  • Tombstones/state  │             │                                   │
│  └──────────▲───────────┘             │                                   │
│             │ safe migration bridge   │                                   │
│  ┌──────────┴───────────┐             │                                   │
│  │  Existing IndexedDB  │             │                                   │
│  └──────────────────────┘             │                                   │
└───────────────────────────────────────┼───────────────────────────────────┘
                                        │
┌───────────────────────────────────────▼───────────────────────────────────┐
│                     VEYLO BACKEND (Node.js + Express)                     │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │ Auth & RBAC: Firebase Auth · Workspace Membership · Custom Roles    │  │
│  │              Record Ownership Checks · Short-Lived SSE Tickets      │  │
│  └───────────────────┬───────────────────────────────┬─────────────────┘  │
│                      │                               │                    │
│  ┌───────────────────▼──────────┐   ┌────────────────▼─────────────────┐  │
│  │ Sync API & Conflict Engine   │   │ Workspace SSE Stream Broker      │  │
│  │ • Idempotent op commit       │   │ • Ticket-authenticated           │  │
│  │ • 3-way field merge          │   │ • Sequence cursor replay         │  │
│  │ • Tombstones & conflicts     │   │ • Duplicate protection           │  │
│  │ • Return restore/reconcile   │   │ • Strict workspace isolation     │  │
│  └───────────────────┬──────────┘   └────────────────▲─────────────────┘  │
│                      │                               │ post-commit emit   │
│  ┌───────────────────▼───────────────────────────────┴─────────────────┐  │
│  │      PostgreSQL Temporary Sync Hub (pg Pool via DATABASE_URL)       │  │
│  │  • Versioned SQL migrations & parameterized queries                 │  │
│  │  • Per-workspace last_accepted_change_at & archive_due_at (+4 hrs)  │  │
│  │  • Advisory locks, sequence watermarks & minimum checkpoint state   │  │
│  └──────────┬──────────────────────────────────────────────────────────┘  │
│             │                                                             │
│  ┌──────────▼────────────────────┐           ┌─────────────────────────┐  │
│  │ 4-Hour Inactivity Archival    │◄──────────┤ Redis / BullMQ          │  │
│  │ Coordinator (Server-Side)     │  optional │ (Temp coordination &    │  │
│  │ • Scans due workspaces (4h)   │  triggers │  locks; NOT canonical)  │  │
│  │ • Locks & captures watermark  │           └─────────────────────────┘  │
│  │ • Builds gzip JSON/JSONL      │                                        │
│  │ • Uploads -> Reads back ->    │                                        │
│  │   Verifies -> Publishes       │                                        │
│  │   manifest -> Cleans ≤ W      │                                        │
│  └──────────┬────────────────────┘                                        │
└─────────────┼─────────────────────────────────────────────────────────────┘
              │ Company Admin-connected BYOS (server-side encrypted tokens)
┌─────────────▼─────────────────────────────────────────────────────────────┐
│                GOOGLE DRIVE (Canonical Permanent Storage)                 │
│  Company / Workspace /                                                    │
│    manifest.json                (published ONLY after full verification)  │
│    snapshots/snapshot-vNNN.json.gz                                        │
│    modules/contacts.jsonl.gz · leads.jsonl.gz · companies.jsonl.gz        │
│            deals.jsonl.gz · activities.jsonl.gz · quotes.jsonl.gz         │
│            <all other existing CRM modules>.jsonl.gz                      │
│    metadata/schema-version.json · checksums.json                          │
│  (Adapted cleanly into Veylo's existing workspace BYOS folder layout)     │
└───────────────────────────────────────────────────────────────────────────┘
```

### PostgreSQL Schema & Temporary-to-Archived Lifecycle
All schema changes run through idempotent, forward-only versioned SQL migrations tracked in `schema_migrations`:
- **`sync_workspace_state`**: Per-workspace `next_seq_no`, `last_accepted_seq_no`, `last_accepted_change_at`, `archive_due_at` (`last_accepted_change_at + 4 hours`), `archival_status` (`idle` / `waiting` / `archiving` / `verifying` / `backed_up` / `failed`), `active_archive_id`, `active_archive_watermark`, `last_verified_archive_id`, `last_verified_manifest_version`, `last_verified_seq_watermark`, `last_verified_drive_path`, `last_verified_manifest_sha256`, `last_verified_at`, `schema_version`, and `last_error`. *(Minimum checkpoint retained permanently after cleanup.)*
- **`sync_operations`**: Unique `(workspace_id, operation_id)`, monotonic `seq_no`, `actor_uid`, `module`, `record_id`, `op_type`, `base_revision`, `resulting_revision`, `payload_json`, `changed_fields_json`, `schema_version`, `client_created_at`, `server_received_at`, `idempotency_key`, `status` (`accepted`, `archiving`, `drive_verified`, `cleaned`), and `archive_id`.
- **`sync_records`**: Temporary collaborative head state per `(workspace_id, module, record_id)` with `current_revision`, `data_json`, `field_revisions_json`, `is_deleted` (tombstone), `deleted_at`, `last_seq_no`, and `last_operation_id`.
- **`sync_conflicts`**: Durable unresolved/resolved conflicts preserving `base_json`, `local_json`, `remote_json`, `conflicting_fields`, originating operation IDs, resolution payload, resolver UID, and timestamps. Unresolved conflicts are never purged during archival cleanup.
- **`sync_archives`**: Idempotent archival job ledger (`archive_id`, `workspace_id`, `manifest_version`, `watermark_seq`, `op_count`, `record_count`, `tombstone_count`, `schema_version`, `checksums_json`, `drive_files_json`, `status`: `building` → `uploading` → `verifying` → `manifest_published` → `verified` → `cleaned` / `failed`, `attempt_count`, `last_error`, timestamps).
- **`sync_consumer_cursors`**: Tracks connected devices/sessions for sequence replay and missed-event recovery.
- **`sync_sse_tickets`**: Short-lived, single-use hashed SSE tickets bound to `(user_uid, workspace_id, expires_at)`.

### Safe 10-Step Archival & Cleanup Sequence
1. Server-side coordinator detects a workspace where `now() >= archive_due_at` and unarchived payload exists (production interval strictly `4 hours`; injectable clock / test-only interval strictly for automated tests).
2. Acquire exclusive workspace archival lock (PostgreSQL advisory lock + optional Redis coordination lock).
3. Capture consistent sequence watermark `W` (`last_accepted_seq_no`) and create/reuse deterministic `archive_id`. Re-check `now() >= archive_due_at` inside the lock so a concurrent write resets the timer and aborts archival cleanly.
4. Build the complete recoverable archive up to `W`: all CRM modules, relationships, ownership/permissions, attachment BYOS references, deletion tombstones, record revisions, conflict-resolution results, and required history/timestamps, serialized as versioned gzip JSON/JSONL with SHA-256 checksums.
5. Upload archive files to the Company Admin's connected Google Drive under Veylo's existing workspace BYOS folder structure.
6. **Read every uploaded file back** from Google Drive.
7. Verify decompressed contents, SHA-256 checksums, byte lengths, schema version, and sequence coverage (`<= W`).
8. Publish the new `manifest.json` *only after* step 7 succeeds.
9. Confirm by reading back the published manifest that it references the complete verified archive and watermark `W`.
10. Mark operations `seq_no <= W` as `drive_verified`, update the workspace's permanent minimum checkpoint metadata, and **immediately** delete archived temporary CRM payload (`sync_operations` with `seq_no <= W` and `sync_records` whose `last_seq_no <= W` and have no unresolved conflicts). Any operations accepted *after* `W` stay completely untouched for the next 4-hour cycle.

*(Both automatic 4-hour inactivity triggers and the Company Admin-only manual **Archive now** action execute this exact same 10-step flow against the workspace's active cloud BYOS provider — Google Drive or Dropbox.)*

On *any* failure (upload timeout, 401 token expiry, 429 rate limit, 507 quota exceeded, checksum mismatch, manifest failure, or crash): **keep all PostgreSQL data**, preserve the previous verified Drive snapshot, persist the error, and retry idempotently with the same `archive_id`.

### Return, Restore & Reconcile Flow (11 Steps)
1. Authenticate via Firebase Auth.
2. Resolve authorized workspace and permissions.
3. Fetch latest verified Google Drive `manifest.json` (through server-side Admin-brokered transport).
4. Query PostgreSQL for any accepted operations with `seq_no > manifest.watermark_seq` (and unresolved conflicts).
5. If local SQLite already holds a valid current workspace state, reconcile deltas instead of re-downloading the full snapshot.
6. If this is a new device or local SQLite is missing/corrupted, download the latest verified Drive snapshot and module archives.
7. Validate checksums and schema compatibility.
8. Rebuild local SQLite from the verified structured JSON/JSONL data.
9. Replay newer PostgreSQL operations (`seq_no > watermark_seq`).
10. Reconcile any unacknowledged pending operations from the local outbox (never overwriting them).
11. Open the workspace-scoped SSE stream from the reconciled cursor.

If Google Drive is unreachable during return, keep existing local SQLite data usable, apply any available PostgreSQL state safely, and show an honest recovery/sync status without falsely reporting full restoration.

### Security & Preservation
- **Strict auth & isolation:** Every sync, ticket, conflict resolution, archival trigger, and restore route verifies Firebase Auth, workspace membership, Custom Role rules, and record ownership server-side. Cross-workspace access and client-supplied identities/roles are rejected.
- **Credential & query hygiene:** `DATABASE_URL` and encrypted Google Drive OAuth tokens stay strictly server-side with automatic log redaction; all PostgreSQL SQL is parameterized with bounded pooling; SSE uses short-lived single-use tickets rather than long-lived auth tokens in URLs.
- **Zero disruption to existing Veylo stack:** Preserves Firebase Auth, Firestore SaaS metadata only (no CRM records in Firestore), Google Drive / Dropbox / Local Folder BYOS (one active provider per workspace; OneDrive remains removed), Team Hub, Custom Roles, employee resignation/handover, Redis/BullMQ (never authoritative CRM storage), Dodo Payments, AI wallets/Gemini/Staff AI permissions, and keeps `bun.lock` untouched.

### Testing Strategy (Real Engines, Clearly Separated)
- **PGlite real PostgreSQL engine tests (run directly in this environment):** Clean versioned migrations, transactions/rollback, idempotent duplicate `operation_id`, concurrent writes, workspace isolation, RBAC enforcement, tombstones, consumer cursors, and conditional cleanup retaining operations `> W`.
- **Docker Compose + `DATABASE_URL` integration suite:** Ready-to-run local PostgreSQL Compose setup and test script covering connection pooling limits, multi-client concurrent writes, PostgreSQL restart recovery, backend restart recovery, and graceful shutdown.
- **4-Hour inactivity lifecycle tests (controllable test clock; production default stays strictly 4 hours):** Verify timer starts on first accepted change, resets on every new change, skips archival if a write lands before lock acquisition, locks exclusively against simultaneous archival attempts, preserves operations arriving *after* watermark `W` for the next cycle, skips cleanup on any upload/verification/manifest failure, retries idempotently, and cleans up *only* verified payload `<= W`.
- **Local SQLite, conflict, SSE & restore tests:** SQLite WASM/OPFS atomic record+outbox writes, IndexedDB migration bridge & fallback, offline persistence across refresh/reopen, 3-way disjoint auto-merge, same-field & delete-vs-edit conflicts, SSE ticket expiry/cursor replay/duplicate suppression, new-device restoration from verified Drive archive + newer PostgreSQL replay + pending local outbox reconciliation, and Drive 401/429/507/timeout fault injection.
- **Google Drive verification clearly separated:** Mocked Drive transport fault-injection tests kept distinct from opt-in real Google Drive OAuth + upload + read-back tests.
