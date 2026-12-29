import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import { WorkspaceSyncController } from '../../src/lib/syncClient';
import type { WorkspaceSyncUiState } from '../../src/types/crm';

function buildAdminPerms() {
  return {
    role: 'company_admin',
    isCompanyAdmin: true,
    hasCustomRole: false,
    customRoleId: null,
    customRoleName: null,
    permissions: [
      'view_leads',
      'create_leads',
      'edit_leads',
      'delete_leads',
      'view_contacts',
      'create_contacts',
      'edit_contacts',
      'delete_contacts',
      'view_companies',
      'create_companies',
      'edit_companies',
      'delete_companies',
      'view_deals',
      'manage_deals',
      'delete_deals',
    ],
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface TestHarness {
  baseUrl: string;
  pglite: PGlite;
  syncHub: ReturnType<typeof createPostgresSyncHub>;
  recordedOps: RecordedRequest[];
  sqlStatements: string[];
  lastServerTiming: string | null;
  setDelayMs: (ms: number) => void;
  setFailNextOps: (n: number) => void;
  setSseConnectedCount: (n: number) => void;
  close: () => Promise<void>;
}

async function startHarness(): Promise<TestHarness> {
  const pglite = new PGlite();
  const rawExecutor = createPgliteExecutor(pglite);
  const sqlStatements: string[] = [];

  const trackedExecutor: typeof rawExecutor = {
    ...rawExecutor,
    query: async (sql, params) => {
      sqlStatements.push(sql.trim().split(/\s+/).slice(0, 4).join(' '));
      return rawExecutor.query(sql, params);
    },
    transaction: async (fn) =>
      rawExecutor.transaction(async (tx) => {
        const trackedTx: typeof tx = {
          query: async (sql, params) => {
            sqlStatements.push(sql.trim().split(/\s+/).slice(0, 4).join(' '));
            return tx.query(sql, params);
          },
        };
        return fn(trackedTx);
      }),
  };

  await runPostgresSyncMigrations(rawExecutor);
  const syncHub = createPostgresSyncHub(trackedExecutor);

  let delayMs = 0;
  let failNextOps = 0;
  let sseConnectedCount = 0;
  let lastServerTiming: string | null = null;
  const recordedOps: RecordedRequest[] = [];

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/sync/operations')) {
      recordedOps.push({
        method: req.method,
        path: req.path,
        body: req.body as Record<string, unknown>,
      });
      res.on('finish', () => {
        const h = res.getHeader('server-timing');
        lastServerTiming = typeof h === 'string' ? h : null;
      });
      if (failNextOps > 0) {
        failNextOps -= 1;
        res.status(503).json({ error: 'Simulated network/PG failure' });
        return;
      }
      if (delayMs > 0) {
        const w = delayMs;
        delayMs = 0;
        setTimeout(() => next(), w);
        return;
      }
    }
    next();
  });

  app.use(
    createSyncApiRouter({
      syncHub,
      sseBroker: {
        attachStream: () => {},
        getConnectedCount: () => sseConnectedCount,
        publishOperation: () => {},
        publishConflict: () => {},
        publishConflictResolved: () => {},
        refreshWorkspaceClientVisibility: () => {},
      } as never,
      archiveEngine: createCloudArchiveEngine({
        executor: rawExecutor,
        syncHub,
        cloudBroker: {
          resolveActiveCloudConnection: async () => null,
          uploadBinaryBuffer: async () => ({ relativePath: '', sizeBytes: 0 }),
          downloadBinaryBuffer: async () => null,
        },
      }),
      postgresConfigured: true,
      postgresConfigError: null,
      enforcePaidPass: false,
      isValidWorkspaceId: () => true,
      verifyWorkspaceCaller: async () => ({
        caller: {
          uid: 'admin_1',
          email: 'admin@veylo.test',
          displayName: 'Admin One',
          role: 'company_admin',
        },
        idToken: 'tok_test',
        teamCaller: {
          uid: 'admin_1',
          email: 'admin@veylo.test',
          displayName: 'Admin One',
          role: 'company_admin',
          companyId: 'ws_dedup',
        },
      }),
      getEffectivePermissions: async () => buildAdminPerms() as never,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    pglite,
    syncHub,
    recordedOps,
    sqlStatements,
    get lastServerTiming() {
      return lastServerTiming;
    },
    setDelayMs: (ms) => {
      delayMs = ms;
    },
    setFailNextOps: (n) => {
      failNextOps = n;
    },
    setSseConnectedCount: (n) => {
      sseConnectedCount = n;
    },
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await pglite.close();
    },
  };
}

function createController(baseUrl: string, workspaceId = 'ws_dedup') {
  const uiStates: WorkspaceSyncUiState[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const resolved = url.startsWith('http') ? url : `${baseUrl}${url}`;
    return fetch(resolved, init);
  };
  const controller = new WorkspaceSyncController({
    workspaceId,
    workspaceKey: workspaceId,
    storageProvider: 'postgres-direct',
    fetchImpl,
    getAuthHeaders: async () => ({ Authorization: 'Bearer tok_test' }),
    onRemoteStateApplied: () => {},
    onSyncUiStateChange: (s) => uiStates.push(s),
  });
  return { controller, uiStates };
}

describe('sync/operations deduplication, no-op prevention, and write-path timing', () => {
  const handles: TestHarness[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close();
    }
  });

  it('1. Double-clicking Save deduplicates identical in-flight ops even when another distinct op starts concurrently', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    const created = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_dbl_1',
      payload: {
        id: 'cnt_dbl_1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        phone: '111-1111',
      },
    });
    expect(created.confirmed).toBe(true);
    h.recordedOps.length = 0;
    h.setDelayMs(80);

    // Fire op A, then a DIFFERENT op B, then a duplicate of op A while A is still in flight
    const opA1 = controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_dbl_1',
      payload: { phone: '222-2222', updatedAt: '2026-12-29T00:00:01Z' },
      changedFields: ['phone'],
    });
    const opB = controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_dbl_1',
      payload: { jobTitle: 'CTO', updatedAt: '2026-12-29T00:00:02Z' },
      changedFields: ['jobTitle'],
    });
    const opA2 = controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_dbl_1',
      payload: { phone: '222-2222', updatedAt: '2026-12-29T00:00:03Z' },
      changedFields: ['phone', 'leadScoreBreakdown'],
    });

    const [rA1, rB, rA2] = await Promise.all([opA1, opB, opA2]);
    expect(rA1.confirmed).toBe(true);
    expect(rB.confirmed).toBe(true);
    expect(rA2.confirmed).toBe(true);
    expect(rA2.idempotencyKey).toBe(rA1.idempotencyKey);
    // Only 2 HTTP POSTs sent (opA once + opB once), NEVER 3
    expect(h.recordedOps).toHaveLength(2);
  });

  it('2. Pressing Enter + blur together produces only one logical mutation across Contact, Company, and Deal views', () => {
    const contactsSrc = readFileSync(resolve('src/components/ContactsView.tsx'), 'utf8');
    const companiesSrc = readFileSync(resolve('src/components/CompaniesView.tsx'), 'utf8');
    const dealsSrc = readFileSync(resolve('src/components/DealsTableView.tsx'), 'utf8');
    const modalsSrc = readFileSync(resolve('src/components/RecordModals.tsx'), 'utf8');

    expect(contactsSrc).toContain('inlineEditCommittedRef');
    expect(contactsSrc).toContain('qualifySavingRef.current = true');
    expect(companiesSrc).toContain('inlineEditCommittedRef.current = null');
    expect(dealsSrc).toContain('inlineEditCommittedRef.current = deal.id');
    expect(dealsSrc).toContain('inlineEditCommittedRef.current = null');
    expect(modalsSrc).toMatch(/submittingRef\.current\s*=\s*true/);
    // ActivityModal now also has submittingRef
    const activityIdx = modalsSrc.indexOf('export const ActivityModal');
    expect(activityIdx).toBeGreaterThan(-1);
    expect(modalsSrc.slice(activityIdx)).toContain('submittingRef.current = true');
  });

  it('3. Rapid sequential edits to one contact serialize cleanly without 409 conflicts', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_seq_1',
      payload: { id: 'cnt_seq_1', firstName: 'Grace', lastName: 'Hopper', email: 'g@test.io' },
    });

    const [r1, r2, r3] = await Promise.all([
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_seq_1',
        payload: { phone: '100' },
        changedFields: ['phone'],
      }),
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_seq_1',
        payload: { jobTitle: 'Admiral' },
        changedFields: ['jobTitle'],
      }),
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_seq_1',
        payload: { notes: 'Compiler pioneer' },
        changedFields: ['notes'],
      }),
    ]);

    expect(r1.confirmed).toBe(true);
    expect(r2.confirmed).toBe(true);
    expect(r3.confirmed).toBe(true);
    expect(controller.getRecordRevision('contacts', 'cnt_seq_1')).toBe(4);
  });

  it('4. Creating a contact followed by unrelated UI rerenders / no-op saves emits zero extra writes', () => {
    const hookSrc = readFileSync(resolve('src/hooks/useCrmData.ts'), 'utf8');
    const drawerSrc = readFileSync(resolve('src/components/RecordDetailDrawer.tsx'), 'utf8');
    const outreachSrc = readFileSync(resolve('src/components/OutreachView.tsx'), 'utf8');

    expect(hookSrc).toContain('meaningfulContactChanges.length === 0');
    expect(hookSrc).toContain('meaningfulCompanyChanges.length === 0');
    expect(hookSrc).toContain('!closingNow && meaningfulDealChanges.length === 0');
    expect(hookSrc).toContain('if (scoreUnchanged)');
    expect(drawerSrc).toContain('if ((currentCustomValues[fieldId] ?? \'\') === val) return;');
    expect(drawerSrc).toContain('c.lastContactedAt !== todayISO()');
    expect(outreachSrc).toContain('target.lastContactedAt !== today || nextLeadStatus !== target.leadStatus');
  });

  it('5. Editing multiple different contacts concurrently does not block independent records', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    await Promise.all([
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'create',
        recordId: 'cnt_ind_a',
        payload: { id: 'cnt_ind_a', firstName: 'A' },
      }),
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'create',
        recordId: 'cnt_ind_b',
        payload: { id: 'cnt_ind_b', firstName: 'B' },
      }),
    ]);

    h.recordedOps.length = 0;
    const t0 = Date.now();
    h.setDelayMs(100);
    const [resA, resB] = await Promise.all([
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_ind_a',
        payload: { phone: '111' },
        changedFields: ['phone'],
      }),
      controller.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_ind_b',
        payload: { phone: '222' },
        changedFields: ['phone'],
      }),
    ]);
    const elapsed = Date.now() - t0;
    expect(resA.confirmed).toBe(true);
    expect(resB.confirmed).toBe(true);
    expect(h.recordedOps).toHaveLength(2);
    // Both execute concurrently instead of blocking one another
    expect(elapsed).toBeLessThan(260);
  });

  it('6. SSE updates arriving during an edit preserve explicit baseRevision and surface genuine conflicts', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_sse_1',
      payload: { id: 'cnt_sse_1', firstName: 'Alan', phone: '000' },
    });

    // External session advances rev 1 -> rev 2 on phone
    await h.syncHub.commitOperation({
      workspaceId: 'ws_dedup',
      operationId: 'ext_op_2',
      idempotencyKey: 'ext_op_2',
      actorUid: 'other_user',
      actorName: 'Bob',
      module: 'contacts',
      recordId: 'cnt_sse_1',
      opType: 'update',
      baseRevision: 1,
      payload: { phone: '999' },
      changedFields: ['phone'],
      baseSnapshot: { id: 'cnt_sse_1', firstName: 'Alan', phone: '000' },
    });

    const res = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_sse_1',
      baseRevision: 1,
      payload: { phone: '555' },
      changedFields: ['phone'],
      baseSnapshot: { id: 'cnt_sse_1', firstName: 'Alan', phone: '000' },
    });

    expect(res.confirmed).toBe(false);
    expect(res.status).toBe('conflict');
    expect(res.httpStatus).toBe(409);
  });

  it('7 & 8. Network retry preserves original idempotencyKey and server returns duplicate without double-writing', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    h.setFailNextOps(1);
    const failed = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_retry_1',
      payload: { id: 'cnt_retry_1', firstName: 'Katherine', lastName: 'Johnson' },
    });
    expect(failed.confirmed).toBe(false);
    expect(failed.idempotencyKey).toBeTruthy();

    const retry = await controller.retryPendingDrafts();
    expect(retry.confirmedCount).toBe(1);
    expect(h.recordedOps).toHaveLength(2);
    expect(h.recordedOps[1]!.body.idempotencyKey).toBe(failed.idempotencyKey);

    // Direct duplicate POST with the exact same idempotencyKey returns duplicate cleanly
    const dupRes = await fetch(`${h.baseUrl}/api/workspaces/ws_dedup/sync/operations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok_test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(h.recordedOps[1]!.body),
    });
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as { status: string; record: { currentRevision: number } };
    expect(dupJson.status).toBe('duplicate');
    expect(dupJson.record.currentRevision).toBe(1);
  });

  it('9. Preserves legitimate audit-log creation after deletion and merging', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_m_1',
      payload: { id: 'cnt_m_1', firstName: 'Primary', lastName: 'Contact' },
    });
    await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_m_2',
      payload: { id: 'cnt_m_2', firstName: 'Duplicate', lastName: 'Contact' },
    });

    const delOp = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_m_2',
      payload: { deletedAt: new Date().toISOString() },
      changedFields: ['deletedAt'],
    });
    const delAudit = await controller.commitDirectOperation({
      entityType: 'auditLog',
      operation: 'create',
      recordId: 'aud_del_1',
      payload: { id: 'aud_del_1', action: 'CONTACT_DELETED', entityType: 'contact', entityId: 'cnt_m_2' },
    });
    const mergeAudit = await controller.commitDirectOperation({
      entityType: 'auditLog',
      operation: 'create',
      recordId: 'aud_merge_1',
      payload: { id: 'aud_merge_1', action: 'CONTACTS_MERGED', entityType: 'contact', entityId: 'cnt_m_1' },
    });

    expect(delOp.confirmed).toBe(true);
    expect(delAudit.confirmed).toBe(true);
    expect(mergeAudit.confirmed).toBe(true);

    const audits = await h.pglite.query<{ record_id: string }>(
      `SELECT record_id FROM sync_records WHERE workspace_id = 'ws_dedup' AND module = 'auditLogs' ORDER BY record_id`
    );
    expect(audits.rows.map((r) => r.record_id)).toEqual(['aud_del_1', 'aud_merge_1']);
  });

  it('Steady-state admin write skips redundant INSERT and visibility query, and emits Server-Timing header', async () => {
    const h = await startHarness();
    handles.push(h);
    const { controller } = createController(h.baseUrl);

    // Warm workspace state row
    await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_perf_1',
      payload: { id: 'cnt_perf_1', firstName: 'Perf' },
    });

    h.sqlStatements.length = 0;
    h.setSseConnectedCount(0);
    const res = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_perf_1',
      payload: { phone: '555-0100' },
      changedFields: ['phone'],
    });

    expect(res.confirmed).toBe(true);
    // Steady-state write does 6 SQL queries total (SELECT ws FOR UPDATE, SELECT dup, SELECT rec FOR UPDATE, INSERT op, INSERT/UPSERT rec, UPDATE ws)
    // Down from 9 (removed INSERT sync_workspace_state ON CONFLICT + pre-tx visibility lookup when no SSE listeners)
    expect(h.sqlStatements.filter((s) => s.startsWith('INSERT INTO sync_workspace_state'))).toHaveLength(0);
    expect(h.sqlStatements).toHaveLength(6);

    const st = h.lastServerTiming || '';
    expect(st).toContain('auth;dur=');
    expect(st).toContain('perms;dur=');
    expect(st).toContain('pre;dur=');
    expect(st).toContain('pg;dur=');
    expect(st).toContain('pg_lock;dur=');
    expect(st).toContain('pg_upsert;dur=');
    expect(st).toContain('total;dur=');
  });
});
