import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import {
  isValidCsvEmail,
  isValidCsvPhone,
  normalizeCompanyNameKey,
  parseRawCsvMatrix,
  validateContactCsvImport,
} from '../../src/utils/csvImportSchema';

function buildPerms(overrides: {
  isAdmin?: boolean;
  createLeads?: boolean;
  createContacts?: boolean;
  createCompanies?: boolean;
} = {}) {
  const isAdmin = overrides.isAdmin ?? true;
  const permissions: string[] = ['view_leads', 'view_contacts', 'view_companies'];
  if (overrides.createLeads ?? isAdmin) permissions.push('create_leads');
  if (overrides.createContacts ?? isAdmin) permissions.push('create_contacts');
  if (overrides.createCompanies ?? isAdmin) permissions.push('create_companies');
  if (isAdmin) {
    permissions.push(
      'edit_leads',
      'delete_leads',
      'edit_contacts',
      'delete_contacts',
      'edit_companies',
      'delete_companies'
    );
  }
  return {
    role: isAdmin ? 'company_admin' : 'company_staff',
    isCompanyAdmin: isAdmin,
    hasCustomRole: !isAdmin,
    customRoleId: isAdmin ? null : 'role_restricted',
    customRoleName: isAdmin ? null : 'Restricted Staff',
    permissions,
  };
}

function makeContactRow(idx: number, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    rowNumber: idx + 1,
    idempotencyKey: `imp_test_r_${idx + 1}_${Math.random().toString(36).slice(2, 8)}`,
    firstName: `First${idx}`,
    lastName: `Last${idx}`,
    email: `contact${idx}@company${idx}.example.com`,
    phone: `+1 415 555 ${String(1000 + (idx % 9000)).padStart(4, '0')}`,
    jobTitle: 'Operations Manager',
    companyName: `Company ${idx} Inc`,
    lifecycleStage: 'Lead',
    leadStatus: 'New',
    leadScore: 35,
    source: 'Inbound Form',
    tags: ['CSV Import'],
    notes: '',
    customValues: {},
    ...overrides,
  };
}

function createHarness(pglite: PGlite) {
  const executor = createPgliteExecutor(pglite);
  const syncHub = createPostgresSyncHub(executor);
  const publishedOps: Array<{ module: string; recordId: string }> = [];
  const publishedConflicts: Array<{ module: string; recordId: string }> = [];

  let callerState = {
    uid: 'admin_1',
    email: 'admin@veylo.test',
    displayName: 'Admin User',
    role: 'company_admin' as 'company_admin' | 'company_staff',
    isMaster: false,
    perms: buildPerms({ isAdmin: true }),
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(
    createSyncApiRouter({
      syncHub,
      sseBroker: {
        attachStream: () => {},
        getConnectedCount: () => 0,
        publishOperation: (op: { module: string; recordId: string }) => {
          publishedOps.push({ module: op.module, recordId: op.recordId });
        },
        publishConflict: (c: { module: string; recordId: string }) => {
          publishedConflicts.push({ module: c.module, recordId: c.recordId });
        },
        publishConflictResolved: () => {},
        refreshWorkspaceClientVisibility: () => {},
      } as never,
      archiveEngine: createCloudArchiveEngine({
        executor,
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
          uid: callerState.uid,
          email: callerState.email,
          displayName: callerState.displayName,
        },
        idToken: 'tok',
        teamCaller: {
          uid: callerState.uid,
          email: callerState.email,
          displayName: callerState.displayName,
          role: callerState.role,
          isMaster: callerState.isMaster,
        },
      }),
      getEffectivePermissions: async () => callerState.perms as never,
    })
  );

  return {
    executor,
    syncHub,
    app,
    publishedOps,
    publishedConflicts,
    setCaller: (next: typeof callerState) => {
      callerState = next;
    },
  };
}

describe('CSV schema helpers: normalization, email/phone validation, and quoted multiline parsing', () => {
  it('normalizes company names consistently without fuzzy merging distinct names', () => {
    expect(normalizeCompanyNameKey('  Acme   Corp  ')).toBe('acme corp');
    expect(normalizeCompanyNameKey('ACME corp')).toBe('acme corp');
    expect(normalizeCompanyNameKey('Acme')).not.toBe(normalizeCompanyNameKey('Acme Corp'));
    expect(normalizeCompanyNameKey('Acme Labs')).not.toBe(normalizeCompanyNameKey('Acme Corp'));
  });

  it('validates emails and phones strictly and parses quoted multiline CSV rows', () => {
    expect(isValidCsvEmail('valid.user@example.com')).toBe(true);
    expect(isValidCsvEmail('not-an-email')).toBe(false);
    expect(isValidCsvEmail('missing@tld')).toBe(false);
    expect(isValidCsvPhone('+1 (415) 555-0199')).toBe(true);
    expect(isValidCsvPhone('abc-phone')).toBe(false);
    expect(isValidCsvPhone('123')).toBe(false);

    const raw = `Full Name,Email,Notes\n"Maya Lin","maya@example.com","Line 1\nLine 2"\n"Jordan","jordan@example.com","Single line"`;
    const parsed = parseRawCsvMatrix(raw);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]?.[2]).toBe('Line 1\nLine 2');

    const val = validateContactCsvImport(
      ['Full Name', 'Email', 'Phone'],
      [
        ['Good User', 'good@example.com', '+1 415 555 0100'],
        ['Bad Email', 'bad@@email', '+1 415 555 0101'],
        ['Bad Phone', 'phone@example.com', 'not-a-phone'],
      ],
      ['fullName', 'email', 'phone']
    );
    expect(val.hasSchemaErrors).toBe(false);
    expect(val.isValid).toBe(false);
    expect(val.parsedRows[0]?.rowErrors).toHaveLength(0);
    expect(val.parsedRows[1]?.rowErrors.length).toBeGreaterThan(0);
    expect(val.parsedRows[2]?.rowErrors.length).toBeGreaterThan(0);
  });
});

describe('High-performance PostgreSQL CSV Contact Import Pipeline (Real PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('imports 30 contacts with 30 distinct companies in 1 HTTP request, creates 1 audit log, emits SSE, and handles shared/existing/blank/case-variant companies', async () => {
    const pglite = new PGlite();
    const h = createHarness(pglite);
    cleanups.push(() => h.executor.drain());
    await runPostgresSyncMigrations(h.executor);

    // 1. 30 contacts with 30 distinct companies in ONE HTTP request
    const rows30 = Array.from({ length: 30 }, (_, i) => makeContactRow(i));
    const res30 = await request(h.app)
      .post('/api/workspaces/ws_csv/sync/imports/contacts')
      .send({
        importId: 'csv_30_distinct',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: rows30,
      })
      .expect(200);

    expect(res30.body.ok).toBe(true);
    expect(res30.body.counts.imported).toBe(30);
    expect(res30.body.counts.companiesCreated).toBe(30);
    expect(res30.body.counts.companiesReused).toBe(0);
    expect(res30.body.queryCount).toBeLessThanOrEqual(25);
    expect(res30.body.createdCompanies).toHaveLength(30);
    expect(res30.body.importedContacts).toHaveLength(30);

    // Single audit log + SSE published for all 30 companies + 30 contacts + 1 audit
    const auditOps = h.publishedOps.filter((o) => o.module === 'auditLogs');
    expect(auditOps).toHaveLength(1);
    expect(h.publishedOps.filter((o) => o.module === 'companies')).toHaveLength(30);
    expect(h.publishedOps.filter((o) => o.module === 'contacts')).toHaveLength(30);

    // 2. Repeated import of exact same CSV with new idempotency keys skips all 30 as duplicates and reuses all 30 companies!
    const repeatRows = rows30.map((r, i) => ({
      ...r,
      idempotencyKey: `imp_repeat_r_${i}`,
      companyName: `  ${r.companyName.toUpperCase()}  `, // case + whitespace variation
    }));
    const repeatRes = await request(h.app)
      .post('/api/workspaces/ws_csv/sync/imports/contacts')
      .send({
        importId: 'csv_30_repeat',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: repeatRows,
      })
      .expect(200);
    expect(repeatRes.body.counts.imported).toBe(0);
    expect(repeatRes.body.counts.duplicateSkipped).toBe(30);
    expect(repeatRes.body.counts.companiesCreated).toBe(0);
    expect(repeatRes.body.counts.companiesReused).toBe(30);

    // 3. 30 contacts sharing ONE company + blank org + similar-but-distinct names
    const sharedRows = Array.from({ length: 30 }, (_, i) =>
      makeContactRow(100 + i, {
        companyName: i < 25 ? (i % 2 === 0 ? 'Shared Global Corp' : '  shared   global corp ') : i < 28 ? '' : i === 28 ? 'Shared Global' : 'Shared Global Labs',
      })
    );
    const sharedRes = await request(h.app)
      .post('/api/workspaces/ws_csv/sync/imports/contacts')
      .send({
        importId: 'csv_shared_co',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: sharedRows,
      })
      .expect(200);
    expect(sharedRes.body.counts.imported).toBe(30);
    // Exactly 3 new companies: "Shared Global Corp", "Shared Global", "Shared Global Labs" (blank org creates none)
    expect(sharedRes.body.counts.companiesCreated).toBe(3);
    const sharedCoId = sharedRes.body.companyMapping['shared global corp'];
    expect(sharedCoId).toBeTruthy();
    expect(sharedRes.body.companyMapping['shared global']).not.toBe(sharedCoId);
    expect(sharedRes.body.companyMapping['shared global labs']).not.toBe(sharedCoId);
    const blankRow = sharedRes.body.results.find((r: { rowNumber: number }) => r.rowNumber === 126);
    expect(blankRow?.companyId).toBeUndefined();
  }, 30_000);

  it('handles duplicate CSV rows, invalid emails/phones, mixed valid/invalid rows, Staff RBAC, workspace isolation, and idempotent retry / concurrency', async () => {
    const pglite = new PGlite();
    const h = createHarness(pglite);
    cleanups.push(() => h.executor.drain());
    await runPostgresSyncMigrations(h.executor);

    // 1. Mixed valid + invalid + duplicate CSV rows
    const mixedRows = [
      makeContactRow(0, { rowNumber: 1, email: 'valid1@acme.test', phone: '+1 415 555 0101', companyName: 'Acme Corp' }),
      makeContactRow(1, { rowNumber: 2, email: 'bad@@email', phone: '+1 415 555 0102', companyName: 'Acme Corp' }),
      makeContactRow(2, { rowNumber: 3, email: 'valid2@acme.test', phone: 'not-a-phone', companyName: 'Acme Corp' }),
      makeContactRow(3, { rowNumber: 4, email: 'VALID1@ACME.TEST', phone: '+1 415 555 0199', companyName: 'Acme Corp' }),
      makeContactRow(4, { rowNumber: 5, firstName: '', lastName: '', email: '', phone: '', companyName: 'Acme Corp' }),
    ];
    const mixedRes = await request(h.app)
      .post('/api/workspaces/ws_mix/sync/imports/contacts')
      .send({
        importId: 'csv_mixed',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: mixedRows,
      })
      .expect(200);
    expect(mixedRes.body.counts.imported).toBe(1);
    expect(mixedRes.body.counts.validationRejected).toBe(3);
    expect(mixedRes.body.counts.duplicateSkipped).toBe(1);
    expect(mixedRes.body.counts.companiesCreated).toBe(1);

    // 2. Retry same row with exact original idempotencyKey -> idempotentReplay, zero duplicates
    const replayRes = await request(h.app)
      .post('/api/workspaces/ws_mix/sync/imports/contacts')
      .send({
        importId: 'csv_mixed',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: [mixedRows[0]!],
      })
      .expect(200);
    expect(replayRes.body.counts.imported).toBe(1);
    expect(replayRes.body.results[0].idempotentReplay).toBe(true);
    expect(replayRes.body.counts.companiesCreated).toBe(0);

    // 3. Concurrent identical imports produce zero duplicate companies & zero duplicate contacts
    const concRows = Array.from({ length: 10 }, (_, i) =>
      makeContactRow(50 + i, { idempotencyKey: `conc_idem_${i}`, companyName: `Concurrent Co ${i}` })
    );
    const [c1, c2] = await Promise.all([
      request(h.app).post('/api/workspaces/ws_conc/sync/imports/contacts').send({
        importId: 'csv_conc_1',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: concRows,
      }),
      request(h.app).post('/api/workspaces/ws_conc/sync/imports/contacts').send({
        importId: 'csv_conc_1',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: concRows,
      }),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    const concAll = await h.syncHub.listRecordsSince('ws_conc', 0);
    expect(concAll.filter((r) => r.module === 'contacts')).toHaveLength(10);
    expect(concAll.filter((r) => r.module === 'companies')).toHaveLength(10);

    // 4. Workspace isolation: ws_other does NOT reuse ws_mix's company
    const isoRes = await request(h.app)
      .post('/api/workspaces/ws_other/sync/imports/contacts')
      .send({
        importId: 'csv_iso',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: [makeContactRow(0, { email: 'valid1@acme.test', companyName: 'Acme Corp' })],
      })
      .expect(200);
    expect(isoRes.body.counts.imported).toBe(1);
    expect(isoRes.body.counts.companiesCreated).toBe(1);
    expect(isoRes.body.companyMapping['acme corp']).not.toBe(mixedRes.body.companyMapping['acme corp']);

    // 5. Staff RBAC: Staff with createLeads=false, createContacts=true, createCompanies=false
    h.setCaller({
      uid: 'staff_1',
      email: 'staff@veylo.test',
      displayName: 'Staff User',
      role: 'company_staff',
      isMaster: false,
      perms: buildPerms({ isAdmin: false, createLeads: false, createContacts: true, createCompanies: false }),
    });
    const staffRes = await request(h.app)
      .post('/api/workspaces/ws_staff/sync/imports/contacts')
      .send({
        importId: 'csv_staff',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: [
          makeContactRow(0, { rowNumber: 1, lifecycleStage: 'Lead', companyName: 'Denied Co' }),
          makeContactRow(1, { rowNumber: 2, lifecycleStage: 'MQL', companyName: 'Denied Co' }),
        ],
      })
      .expect(200);
    expect(staffRes.body.counts.permissionDenied).toBe(1);
    expect(staffRes.body.counts.imported).toBe(1);
    expect(staffRes.body.companyPermissionDenied).toBe(true);
    expect(staffRes.body.counts.companiesCreated).toBe(0);

    // 6. Transaction failure rolls back cleanly without partial writes
    h.setCaller({
      uid: 'admin_1',
      email: 'admin@veylo.test',
      displayName: 'Admin User',
      role: 'company_admin',
      isMaster: false,
      perms: buildPerms({ isAdmin: true }),
    });
    const failSpy = vi
      .spyOn(h.syncHub, 'commitOperationsBatch')
      .mockRejectedValueOnce(new Error('Simulated PG transaction failure'));
    const txFailRes = await request(h.app)
      .post('/api/workspaces/ws_txfail/sync/imports/contacts')
      .send({
        importId: 'csv_txfail',
        batchIndex: 0,
        autoCreateCompanies: false,
        skipExistingDuplicates: true,
        rows: [makeContactRow(0, { companyName: '' })],
      });
    expect(failSpy).toHaveBeenCalledTimes(1);
    failSpy.mockRestore();
    expect(txFailRes.status).toBe(500);
    const afterFail = await h.syncHub.listRecordsSince('ws_txfail', 0);
    expect(afterFail).toHaveLength(0);
  }, 30_000);

  it('benchmarks legacy sequential vs optimized bulk pipeline for 30, 100, 500, and 1,000 rows (Real PGlite)', async () => {
    const pglite = new PGlite();
    const h = createHarness(pglite);
    cleanups.push(() => h.executor.drain());
    await runPostgresSyncMigrations(h.executor);

    // Baseline: legacy sequential 30 companies + 30 contacts via individual commitOperation
    const tLegacy0 = performance.now();
    for (let i = 0; i < 30; i++) {
      await h.syncHub.commitOperation({
        workspaceId: 'ws_legacy_30',
        operationId: `leg_co_${i}`,
        actorUid: 'admin_1',
        actorName: 'Admin',
        module: 'companies',
        recordId: `leg_cmp_${i}`,
        opType: 'create',
        baseRevision: 0,
        payload: { id: `leg_cmp_${i}`, name: `Legacy Co ${i}`, ownerId: 'admin_1' },
      });
    }
    for (let i = 0; i < 30; i++) {
      await h.syncHub.commitOperation({
        workspaceId: 'ws_legacy_30',
        operationId: `leg_ct_${i}`,
        actorUid: 'admin_1',
        actorName: 'Admin',
        module: 'contacts',
        recordId: `leg_cnt_${i}`,
        opType: 'create',
        baseRevision: 0,
        payload: { id: `leg_cnt_${i}`, firstName: `L${i}`, email: `l${i}@legacy.test`, companyId: `leg_cmp_${i}`, ownerId: 'admin_1' },
      });
    }
    const legacy30Ms = performance.now() - tLegacy0;

    // Also test POST /sync/operations/batch single-tx optimization
    const batchOps = Array.from({ length: 30 }, (_, i) => ({
      operationId: `bat_opt_op_${i}`,
      module: 'contacts',
      recordId: `bat_opt_cnt_${i}`,
      opType: 'create',
      baseRevision: 0,
      payload: { id: `bat_opt_cnt_${i}`, firstName: `B${i}`, email: `b${i}@batch.test`, ownerId: 'admin_1' },
    }));
    const tBat0 = performance.now();
    const batRes = await request(h.app)
      .post('/api/workspaces/ws_bat_30/sync/operations/batch')
      .send({ operations: batchOps })
      .expect(200);
    const batch30Ms = performance.now() - tBat0;
    expect(batRes.body.acceptedCount).toBe(30);
    expect(batRes.body.queryCount).toBeLessThanOrEqual(10);

    const benchResults: Array<{
      rows: number;
      httpRequests: number;
      pgQueries: number;
      totalMs: number;
      avgBatchMs: number;
      p95BatchMs: number;
    }> = [];

    for (const size of [30, 100, 500, 1000]) {
      const ws = `ws_bench_${size}`;
      const allRows = Array.from({ length: size }, (_, i) => makeContactRow(i, {
        companyName: `Bench Co ${i % Math.min(size, 150)}`,
      }));
      const batchTimes: number[] = [];
      let totalQueries = 0;
      let httpRequests = 0;
      const tStart = performance.now();
      for (let i = 0; i < allRows.length; i += 100) {
        const chunk = allRows.slice(i, i + 100);
        const tb = performance.now();
        const r = await request(h.app)
          .post(`/api/workspaces/${ws}/sync/imports/contacts`)
          .send({
            importId: `bench_${size}`,
            batchIndex: Math.floor(i / 100),
            autoCreateCompanies: true,
            skipExistingDuplicates: true,
            rows: chunk,
          })
          .expect(200);
        batchTimes.push(performance.now() - tb);
        totalQueries += Number(r.body.queryCount || 0);
        httpRequests += 1;
        expect(r.body.counts.imported).toBe(chunk.length);
      }
      const totalMs = performance.now() - tStart;
      const sorted = [...batchTimes].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
      benchResults.push({
        rows: size,
        httpRequests,
        pgQueries: totalQueries,
        totalMs: Number(totalMs.toFixed(1)),
        avgBatchMs: Number((totalMs / httpRequests).toFixed(1)),
        p95BatchMs: Number(p95.toFixed(1)),
      });
    }

    console.info(
      JSON.stringify({
        benchmark: 'csv_import_pglite',
        legacySequential30Ms: Number(legacy30Ms.toFixed(1)),
        optimizedBatch30Ms: Number(batch30Ms.toFixed(1)),
        optimizedBatch30Queries: batRes.body.queryCount,
        sizes: benchResults,
      })
    );
  }, 60_000);
});
