# Veylo CRM — 1,000 Concurrent Users Scalability Engineering Plan (Revised)

Prepare the existing Veylo CRM architecture to reliably sustain **1,000 concurrently active users** under realistic production workloads—plus a separate **1,000 simultaneous API request burst** test—by eliminating measured process-local bottlenecks, hardening multi-provider Bring-Your-Own-Storage (BYOS) resilience, tightening Redis-backed multi-instance coordination, and replacing the minimal health-only load check with a progressive, failure-injecting load-testing suite.

> [!IMPORTANT]
> **Strict Preservation & Scope Guardrails**
> - Preserve the existing frontend/backend stack, Firebase Authentication, metadata-only Firestore control plane, Google Drive / OneDrive / Dropbox / Local Folder BYOS storage, IndexedDB recovery and sync queue, existing Redis and BullMQ AI worker infrastructure, Dodo Payments billing, and Team Hub / RBAC.
> - **Do not** introduce a new database, queue engine, or external service, and **do not** modify the Bun lockfile.
> - **Do not** repeat completed security hardening unless scalability testing exposes a concrete defect.
> - **Do not** cache CRM business payloads in Firestore or cache revoked authentication/entitlement decisions.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> **Decision Gates Requiring Alignment Before Execution**
> 1. **Load-Testing Engine**: Because `k6` is not guaranteed to be installed in all local/CI environments, this plan adds a zero-extra-dependency Node.js progressive load harness (supporting think-time virtual users, concurrent bursts, failure injection, and live provider simulation) alongside an optional `k6` script configuration for staging/CI runners that have `k6` installed.
> 2. **Multi-Instance Encrypted TTL Spool Storage**: The temporary encrypted spool currently combines an in-process memory map with local OS temp files. For horizontal scaling across multiple API instances, confirm whether production Coolify deployments will mount a **shared persistent volume** across API replicas or require migrating spool payload pointers to Redis-coordinated storage.
> 3. **External Provider Live Testing Boundary**: Local and mock-transport benchmarks can verify API throughput, Redis contention, lock fairness, queue backpressure, and retry behavior, **but cannot verify real Google Drive, OneDrive, or Dropbox tenant rate limits**. Final `1,000 CONCURRENT USERS VERIFIED` status requires live Redis, multi-instance deployment (Coolify), and representative sandboxed provider quotas.

---

## 1. Overview & Engineering Targets

The goal is **not** to add product features or redesign the UI. The goal is to prove—through code hardening and progressive load testing—that 1,000 people can simultaneously browse dashboards, manage contacts/companies/deals/tasks, search and filter, collaborate in Team Hub, upload attachments, sync to BYOS, check subscriptions, and run AI actions without crashes, unacceptable latency, sync corruption, or cross-tenant leaks.

| Metric | Target | Measurement Scope |
| --- | --- | --- |
| Normal API read latency (p95) | `< 500 ms` | Server-side processing, excluding external BYOS provider latency |
| Normal API write latency (p95) | `< 800 ms` | Server-side processing, excluding external BYOS provider latency |
| External BYOS sync & transfer latency | Reported separately | Tracked per provider (`google-drive`, `onedrive`, `dropbox`, `local`) |
| Request error rate | `< 0.5%` | Excluding intentional rate-limit/validation/failure-drill assertions |
| Data loss / duplicate writes | `0` | Verified under concurrent edits, retries, restarts, and webhook replays |
| Memory & queue growth | Bounded & flat after warm-up | No monotonic heap creep across sustained run and recovery |
| Cross-tenant & auth/entitlement leaks | `0` | Zero stale-revoked auth or wrong-workspace cache hits |

### Already-Strong Foundations (Keep, Do Not Rewrite)
An evidence-based inspection confirmed several scalability pillars are already built well and should be preserved and verified rather than replaced:
- **Route & modal code splitting**: Primary workspace views, drawers, modals, and CSV tools already load lazily with retry wrappers.
- **Vendor chunking**: Production builds already separate framework, Firebase, icon, and virtualization bundles.
- **AI workload isolation**: AI execution is already decoupled onto a dedicated BullMQ worker using minimal pointer payloads, bounded worker concurrency (default 40, clamped 1–60), 120s leases with 30s renewals, checkpointed recovery, and clean shutdown signals.
- **Billing & credit concurrency safety**: Dodo Payments webhook processing and AI credit deductions/refunds already run inside Firestore transactions with idempotent deduplication flags.
- **Honest local sync semantics**: The client auto-sync controller never marks local-only edits as synced and preserves revisions queued while an earlier flush is in flight.
- **Client cloud transport retry baseline**: Client-side Google Drive transport already implements retry/backoff with jitter, `Retry-After` handling, and deduplicated in-flight token refreshes.

---

## 2. User Experience & Operational Behavior

- **Predictable Degradation Under Provider Throttling**: When a user's BYOS provider returns `429` or `503`, requests back off with jitter rather than failing immediately or triggering synchronized retry storms across teammates sharing a workspace. Surface honest sync states (`syncing`, `offline-queued`, `needs-reconnect`, `conflict`, `read-only`) without falsely marking unsaved edits as synced.
- **NAT & Corporate Office Fairness**: Up to 1,000 concurrent users often include large teams sharing a single corporate egress IP. Rate limiting must key primarily on authenticated user/workspace identity for signed-in endpoints (keeping IP-based guards only on unauthenticated/public endpoints) so an active office does not lock out its own team.
- **Responsive Large Workspaces**: Heavy list views, contact/company tables, and dashboard summaries remain snappy without eager full-dataset rerenders, duplicate live listeners, or unbounded client polling loops.
- **Zero-Disruption Deployments**: Rolling restarts and container scale-downs allow in-flight writes, webhook acknowledgments, and streaming BYOS transfers to finish cleanly instead of aborting connections after a 3-second cutoff.

---

## 3. Key Architectural Decisions & Trade-Offs

### A. Shared Redis Coordination for Multi-Instance API Nodes
**Defect found**: While AI jobs and the custom Redis sliding-window limiter already use Redis, several critical subsystems still rely on process-local memory:
- The **background job processor** keeps pending queues, active job indexes, cancellation sets, and concurrency checks in RAM. Worse, its Redis pop helper discards the popped job ID instead of claiming and dispatching it—preventing multiple API instances from safely sharing work.
- **Guest token replay protection (`jti`)** and **job-queue rate limit buckets** live in process-local maps, weakening enforcement and inflating per-node memory under scale-out.
- All **eight Express rate limiters** use default in-memory stores with fixed per-IP quotas—causing inconsistent enforcement across replicas and false throttling behind shared corporate IPs.

**Decision**:
- Move Express rate-limiting counters, job-queue sliding limiters, and consumed guest token JTIs to the existing Redis pool (with bounded, graceful in-memory fallback strictly during Redis outages).
- Re-architect the background job queue dispatch path so Redis acts as the authoritative work claim/cancel/active-cap coordinator across instances, rather than keeping disconnected local copies.
- Serialize job progress updates only at meaningful checkpoints instead of cloning and rewriting full job snapshots on every small batch chunk, keeping Redis memory and serialization CPU flat.
- Eliminate redundant extra Redis round-trips on rate-limit rejections (`ZREM` after threshold exceeded) and fix the parallel-connect race in the Redis lock client when multiple concurrent callers initialize simultaneously.

### B. Multi-Provider BYOS Broker Resilience (Server-Side)
**Defect found**: Unlike the client-side transport wrapper, the server-side BYOS broker makes raw `fetch` calls across Google Drive, OneDrive, and Dropbox with **no retry/backoff/jitter**, **no request timeouts (`AbortSignal`)**, **no `429`/`503` `Retry-After` handling**, **no per-workspace single-flight lock or concurrency cap**, and an **unbounded folder-ID cache map**. OneDrive binary uploads also traverse nested folders sequentially on every upload without caching.

**Decision**:
- Wrap all server-side Google Drive, OneDrive, and Dropbox metadata and content calls with a unified bounded timeout, jittered exponential backoff, and `Retry-After` parser—retaining strict distinction between retryable transient errors (`429`, `503`, timeouts), conditional conflict responses (`412` / Dropbox `409`), and expired auth (`401`).
- Enforce **per-workspace single-flight locking** for manifest/partition mutations and **provider-scoped concurrency semaphores** to prevent a single busy workspace or burst from exhausting upstream quotas or server sockets.
- Replace unbounded folder-ID maps with a bounded LRU cache with short TTL, and cache verified OneDrive nested folder segments to cut redundant lookup calls per upload.
- Add **jitter** to the client auto-sync controller's exponential retry schedule (currently deterministic 1.5s–30s backoff) so 1,000 reconnecting clients never hammer providers in lockstep.
- Deduplicate concurrent server-side OAuth token refreshes per workspace/provider connection so a burst of parallel requests triggers only one refresh call.

### C. Safe Caching & Zero-Trust Boundaries
**Decision**:
- **Do not** introduce blind "aggressive query caching" of CRM snapshots or Team Hub permission bundles that could leak cross-tenant data or serve revoked access.
- Cache only: (1) short-TTL **immutable/non-sensitive metadata** (e.g., FX rates, public announcements, bounded master directory projections) with explicit stampede coalescing, and (2) **ETag/version-validated** BYOS partition reads where the caller's live authorization and workspace membership are verified first.
- Preserve short, bounded TTLs and explicit invalidation triggers whenever Team Hub membership, roles, sharing, or workspace revocation changes.

### D. Bounded Encrypted Spool & Memory Safety
**Defect found**: The temporary encrypted TTL spool keeps envelope metadata in an in-memory map while writing bytes to the local OS temp directory. Its default limits (10 MB per AI entry × 100,000 global entries) permit catastrophic heap/disk exhaustion under sustained bursts, and local temp directories are invisible across separate API instances.

**Decision**:
- Tighten global byte and entry budgets to explicit, memory-safe production defaults with strict LRU/expired sweep bounds and backpressure (`503`/`429`) before hitting heap pressure.
- Define a single shared-volume deployment contract for multi-instance Coolify replicas (or switch transient spool coordination to Redis-backed pointers if replicas have ephemeral-only disks).
- Remove redundant full-body JSON re-serialization used solely to measure request payload sizes before validation (use Content-Length / streaming byte guards instead).

### E. Graceful Shutdown, Readiness & Multi-Instance Lifecycle
**Defect found**: Server shutdown currently triggers a **3-second force-exit timeout** and closes all active connections immediately, cutting off in-flight BYOS uploads, webhook replies, and AI job enqueues during rolling deploys.

**Decision**:
- Increase the graceful drain window (configurable, default 20–30s) so `/api/ready` flips to `503` first, new HTTP keep-alive connections stop cleanly, active requests and streams finish draining, and Redis/BullMQ connections close last.
- Confirm `/api/health` stays ultra-lightweight (liveness only) while `/api/ready` accurately checks Redis reachability, drain state, and critical runtime readiness without performing expensive queries.
- Document required reverse-proxy settings (keep-alive timeouts slightly above load-balancer idle timeout, request body caps aligned with attachment policy, streaming proxy buffering disabled for binary transfers).

### F. Frontend Subscription, Polling & Rerender Hygiene
**Decision**:
- Audit and tighten client-side Firestore listeners (workspace metadata and Team Hub members) to prevent duplicate subscriptions across view transitions and clean up listeners promptly on unmount/logout.
- Add jitter and visibility-aware pausing to the 30-second encrypted spool poll timer so hidden browser tabs across 1,000 active sessions stop generating wasted traffic.
- Confirm dashboard summary views avoid eager full-collection scans on initial load and heavy tables consistently apply virtualization with memoized selectors.

---

## 4. Technical Architecture & Data Flow

```text
┌──────────────────────────────────────────────────────────────────────┐
│                   1,000 Concurrent Active Users                      │
│   (Browsers: Lazy-Loaded Views, Virtual Lists, IndexedDB + Jitter)   │
└──────────────────────────────┬───────────────────────────────────────┘
                               │ HTTPS (Keep-Alive / Streaming)
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│                Reverse Proxy / Load Balancer (Coolify)               │
│     Health/Ready Routing · Timeouts > App Keep-Alive · Body Caps     │
└──────────────┬───────────────────────────────────┬───────────────────┘
               │                                   │
               ▼                                   ▼
┌──────────────────────────────┐    ┌──────────────────────────────┐
│      API Node Instance 1     │    │      API Node Instance N     │
│  · Auth-Keyed Redis Limiter  │    │  · Auth-Keyed Redis Limiter  │
│  · Redis-Coordinated Jobs    │    │  · Redis-Coordinated Jobs    │
│  · BYOS Single-Flight Broker │    │  · BYOS Single-Flight Broker │
│    (Timeouts/Retry/Jitter)   │    │    (Timeouts/Retry/Jitter)   │
│  · Graceful Drain (20–30s)   │    │  · Graceful Drain (20–30s)   │
└──────┬──────────┬────────┬───┘    └───┬──────────┬──────────┬────┘
       │          │        │            │          │          │
       │          │        └──────┬─────┘          │          │
       ▼          ▼               ▼                ▼          ▼
┌────────────┐ ┌──────────┐ ┌──────────────┐ ┌───────────┐ ┌──────────┐
│  Firestore │ │  Redis   │ │ Shared TTL   │ │   BullMQ  │ │   BYOS   │
│  Control   │ │  (Pool)  │ │   Spool      │ │ AI Worker │ │  Cloud   │
│  Plane     │ │ Limiters │ │ (Bounded +   │ │ (Isolated │ │ GDrive   │
│ Auth/RBAC  │ │ JTI/Jobs │ │ Backpressure)│ │  Pool     │ │ OneDrive │
│ Billing    │ │ Locks    │ │              │ │ 40 conc.) │ │ Dropbox  │
└────────────┘ └──────────┘ └──────────────┘ └───────────┘ └──────────┘
```

### Progressive Load-Test & Failure-Drill Strategy

```text
Stage 1: Warm-Up      ──▶  50 VUs  (baseline latency, memory, cache warm)
Stage 2: Light Load   ──▶ 100 VUs  (verify rate-limit keys, auth, RBAC)
Stage 3: Quarter Load ──▶ 250 VUs  (observe Redis pool wait, job claims)
Stage 4: Half Load    ──▶ 500 VUs  (stress BYOS single-flight & retries)
Stage 5: Near Peak    ──▶ 750 VUs  (verify spool bounds & GC stability)
Stage 6: Full Peak    ──▶ 1,000 VUs sustained with realistic think time
Stage 7: Burst Test   ──▶ 1,000 simultaneous API requests (separate run)
Stage 8: Recovery     ──▶ Ramp down to 50 VUs; confirm latency/heap reset
```

**Realistic Virtual-User Mix** (with think time, separate from burst):
- Auth/session restore & entitlement checks
- Dashboard load & KPI summaries
- Contacts, companies, deals/pipeline listing, search & filtering
- Record CRUD, tasks & activities updates
- Team Hub membership, sharing, assignment & notifications
- CSV imports & attachment upload/download metadata
- BYOS sync (tested in **both** distributed-provider and single-provider-concentrated scenarios)
- AI copilot enqueue/poll requests (isolated worker verification)
- Concurrent Dodo Payments webhook replay & idempotency burst

**Failure & Resilience Drills**:
1. Temporary Redis disconnect & reconnect during active traffic (verify safe degradation and lock recovery).
2. Rolling API instance restart under load (verify graceful drain, zero dropped writes, no duplicate jobs).
3. Simulated BYOS `429` / `503` throttling and `Retry-After` storms (verify jittered backoff, no false-synced acks, isolated slow tenant).
4. Slow downstream API latency injection (verify timeouts, semaphore bounds, and backpressure).
5. Brief client network blip + reconnect surge (verify IndexedDB dirty queue recovery without lockstep retries).
6. Background & AI queue buildup (verify bounded depth, DLQ/retry behavior, and memory ceiling).

> [!WARNING]
> **Missing Deployment Artifacts in Repository**
> No container Dockerfile, Compose stack, or Coolify deployment manifest was detected in the repository root. Before finalizing production multi-instance readiness, deployment configuration must explicitly define: replica count, CPU/RAM limits, persistent/shared mount for the encrypted TTL spool (or alternative coordination), Redis connection sizing across `API replicas × pool max + AI worker replicas`, reverse-proxy timeouts, and health/readiness probe paths.

---

## 5. Phased Execution Roadmap

1. **Redis & Multi-Instance State Hardening**
   - Move Express rate limiters, job-queue limiters, and guest JTI replay protection onto Redis with auth-keyed fairness for NAT/office IPs and safe outage fallback.
   - Fix the multi-instance background job pending-queue claim defect, align active-job caps and cancellation checks with Redis, and reduce per-chunk cloning/serialization overhead.
   - Remove the redundant `ZREM` round-trip in the rate limiter and fix the Redis lock parallel-connect race.
2. **BYOS Scalability & Sync Resilience**
   - Add unified timeout, jittered exponential backoff, `Retry-After`, and error-classification wrappers to all server-side Google Drive, OneDrive, and Dropbox calls.
   - Add per-workspace single-flight mutation locks, provider-scoped concurrency caps, bounded LRU folder-ID caching (including OneDrive path caching), and deduplicated server-side token refreshes.
   - Add jitter to client auto-sync retries and confirm zero false-synced acknowledgments under `429`/`503`/`412`/`409`.
3. **Backend Memory, Spool, Caching & Lifecycle Hardening**
   - Tighten encrypted TTL spool memory/entry/byte caps and enforce clean backpressure.
   - Eliminate full-body re-serialization for byte-size checks; verify stampede-safe caching for non-sensitive metadata without caching revoked auth/entitlements.
   - Extend graceful shutdown drain window and ensure clean `/api/ready` draining behavior.
4. **Frontend Listener, Polling & Rerender Verification**
   - Verify no duplicate Firestore listeners or leaked timers across navigation/logout.
   - Add jitter and visibility-aware pausing to the encrypted spool poll loop.
   - Spot-check dashboard initial data fetches and virtualization on high-row-count views.
5. **Team Hub, Auth, Billing & AI Concurrency Verification**
   - Confirm Dodo webhook replay bursts and parallel AI credit deductions remain strictly idempotent inside existing transactions.
   - Verify AI queue/worker isolation prevents slow AI jobs from stalling normal CRM reads/writes.
6. **Progressive Load-Testing Suite & Coolify Assessment**
   - Replace the minimal health-only load check with a progressive 50 → 100 → 250 → 500 → 750 → 1,000 VU harness, separate 1,000-request burst mode, distributed vs. concentrated BYOS profiles, and automated failure drills.
   - Add an optional `k6` script configuration for CI/staging environments.
   - Document Coolify deployment sizing, proxy timeouts, Redis connection budget, and shared-volume requirements.
7. **Verification, Measurements & Final Deliverables**
   - Run full compile, lint, unit, API, and local progressive load/burst/failure-drill suites.
   - Report measured before/after metrics (p50/p95/p99, throughput, error rate, heap/RSS, Redis latency, queue depth) separately for backend vs. BYOS.

---

## 6. Final Deliverables & Verdict Criteria

Upon execution completion, the final engineering report will include:
1. Summary of verified architectural preservation and confirmed unchanged lockfile.
2. Root-cause defect inventory (before vs. after evidence).
3. Multi-instance Redis & job-queue coordination verification.
4. BYOS throttling, conflict, single-flight lock, and retry-storm mitigation results (distributed & concentrated).
5. Frontend listener, polling, virtualization, and bundle check summary.
6. Spool bounding, memory profiling, caching safety, and graceful shutdown verification.
7. Team Hub, auth/entitlement, Dodo webhook idempotency, and AI isolation test results.
8. Progressive load-test matrix (`50 / 100 / 250 / 500 / 750 / 1,000 VUs` + recovery).
9. Separate `1,000` simultaneous API burst test report.
10. Failure-drill matrix (Redis blip, restart, BYOS `429`/`503`, slow API, network blip, queue buildup).
11. Coolify multi-instance infrastructure sizing & reverse-proxy checklist.
12. **Explicit Final Verdict** using only evidence-backed status:
    - **`1,000 CONCURRENT USERS VERIFIED`** — Only if all targets pass under real Redis, multi-instance deployment, and live/representative provider quotas.
    - **`PARTIALLY VERIFIED`** — If local/single-instance/mock-transport progressive load, burst, and failure tests pass while live external BYOS quotas or Coolify multi-instance production verification remain pending.
    - **`NOT READY FOR 1,000 USERS`** — If any target fails, leaks memory/data, drops writes, or bypasses auth/tenant isolation.
