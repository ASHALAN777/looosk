import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server.ts';
import { createFeedbackService } from '../../src/lib/feedbackService.ts';
import {
  createGoogleCalendarBookingStore,
  createGoogleCalendarTokenStore,
} from '../../src/lib/googleCalendarService.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor } from '../../src/lib/postgresPool.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
import {
  createTallyConfigStore,
  createTallySupportReceiptStore,
  parseTallyWebhookReceipt,
  verifyTallyWebhookSignature,
} from '../../src/lib/tallySupport.ts';
import { generateTotpCode } from '../../src/lib/totp.ts';

const ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Strict Firebase Restriction & Unnecessary Read Elimination', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
  });

  it('1. Policy audit: zero permanent onSnapshot listeners, zero unauthorized Firestore collections in services/UI, and strict firestore.rules deny gates', () => {
    // 1a. Zero onSnapshot anywhere in src/
    const srcDir = path.join(ROOT, 'src');
    const walk = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      return entries.flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) return [full];
        return [];
      });
    };
    const srcFiles = walk(srcDir);
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Unexpected onSnapshot in ${path.relative(ROOT, file)}`).not.toMatch(
        /\bonSnapshot\s*\(/
      );
    }

    // 1b. Migrated backend services contain zero Firestore imports or API calls
    for (const serviceFile of [
      'src/lib/feedbackService.ts',
      'src/lib/tallySupport.ts',
      'src/lib/googleCalendarService.ts',
    ]) {
      const code = readRepoFile(serviceFile);
      expect(code, `${serviceFile} must not reference Firestore`).not.toMatch(
        /firebase-admin\/firestore|firestore\.googleapis\.com|\bcollection\s*\(/i
      );
    }

    // 1c. AdminConsole uses Express/PostgreSQL /api/master/announcements and never writes CRM configs to Firestore
    const adminConsole = readRepoFile('src/components/AdminConsole.tsx');
    expect(adminConsole).not.toMatch(/collection\s*\(\s*db\s*,\s*['"]system_announcements['"]/);
    expect(adminConsole).toContain('/api/master/announcements');
    expect(adminConsole).not.toContain('syncedAnnouncementKeysRef');
    expect(adminConsole).not.toMatch(/fileLinks:\s*cleanedLinks/);

    // 1d. useCrmData removed mount subcollection bursts, focus polling, and CRM config fields on Firestore workspace docs
    const hookCode = readRepoFile('src/hooks/useCrmData.ts');
    expect(hookCode).toContain('ensureBillingLoaded');
    expect(hookCode).toContain('ensureInviteCodesLoaded');
    expect(hookCode).toContain('ensureWorkspaceMembersLoaded');
    expect(hookCode).toContain('ensureTeamHubLoaded');
    expect(hookCode).not.toMatch(/addEventListener\s*\(\s*['"]focus['"]\s*,\s*onFocus\s*\)/);
    expect(hookCode).toContain('veylo_op_role_');
    expect(hookCode).toContain('veylo_user_profile_synced_');
    expect(hookCode).toContain('veylo_owner_member_ok_');

    // 1e. PricingBillingView and CrmWorkspace use lazy loading instead of eager mounts
    const billingView = readRepoFile('src/components/PricingBillingView.tsx');
    expect(billingView).toContain('onEnsureBillingLoaded');
    expect(billingView).not.toMatch(/useEffect\s*\(\s*\(\)\s*=>\s*\{[^}]*onSyncEntitlements\(\)/s);

    const workspaceShell = readRepoFile('src/components/CrmWorkspace.tsx');
    expect(workspaceShell).toContain('actions.ensureBillingLoaded()');
    expect(workspaceShell).toContain('actions.ensureWorkspaceMembersLoaded()');
    expect(workspaceShell).toContain('actions.ensureInviteCodesLoaded()');
    expect(workspaceShell).toContain('actions.ensureTeamHubLoaded(scope)');
    expect(workspaceShell).toContain('onEnsureBillingLoaded={actions.ensureBillingLoaded}');

    // 1f. firestore.rules locks down all migrated & CRM collections and excludes CRM fields on workspaces
    const rules = readRepoFile('firestore.rules');
    const deniedCollections = [
      'system_announcements',
      'feedback_reports',
      'tally_support_receipts',
      'tally_runtime_config',
      'calendar_oauth_tokens',
      'platform_config',
      'scheduler_links',
      'scheduler_public_tokens',
      'scheduler_bookings',
      'scheduler_manage_tokens',
      'scheduler_idempotency',
      'scheduler_sync_spool',
      'public_forms',
      'companies',
      'contacts',
      'deals',
      'activities',
      'campaigns',
      'quotes',
      'automations',
      'bookingLinks',
      'teamMembers',
      'savedViews',
      'fileLinks',
      'customFields',
      'pipelines',
      'customStages',
      'teamActivity',
      'teamShares',
      'ownershipTransfers',
      'leadAssignments',
      'teamSeats',
      'teamSettings',
      'teamNotifications',
      'customRoles',
      'auditLogs',
    ];
    for (const col of deniedCollections) {
      const pattern = new RegExp(
        `match\\s+/${col}/\\{[^}]+\\}\\s*\\{\\s*allow\\s+read,\\s*write:\\s*if\\s+false;`,
        's'
      );
      expect(rules, `firestore.rules must deny ${col}`).toMatch(pattern);
    }

    // Forbidden CRM keys must NOT appear in isValidWorkspace hasOnly(...)
    const wsValidatorMatch = rules.match(
      /function\s+isValidWorkspace\s*\([^)]*\)\s*\{[\s\S]*?hasOnly\(\[([^\]]+)\]\)/
    );
    expect(wsValidatorMatch).not.toBeNull();
    const allowedWsKeys = wsValidatorMatch![1];
    for (const forbiddenKey of [
      'pipelines',
      'customStages',
      'customFields',
      'savedViews',
      'fileLinks',
      'dashboardLayout',
      'industry',
      'currency',
      'baseCurrency',
      'monthlyGoal',
      'interfaceMode',
      'defaultCountryCode',
      'staffVisibilityMode',
      'seeded',
    ]) {
      expect(allowedWsKeys).not.toContain(`'${forbiddenKey}'`);
    }

    // 1g. firebase-blueprint.json omits SystemAnnouncement and FeedbackReport
    const blueprint = JSON.parse(readRepoFile('firebase-blueprint.json')) as {
      entities: Record<string, unknown>;
      firestore: Record<string, unknown>;
    };
    expect(blueprint.entities.SystemAnnouncement).toBeUndefined();
    expect(blueprint.entities.FeedbackReport).toBeUndefined();
    expect(blueprint.firestore['/system_announcements/{announcementId}']).toBeUndefined();
    expect(blueprint.firestore['/feedback_reports/{reportId}']).toBeUndefined();
  });

  it('2. PostgreSQL persistence (0 Firestore ops): Feedback, Tally Support/Config, Announcements, and Google Calendar OAuth/Scheduler', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(async () => {
      await executor.drain();
    });

    await runPostgresSyncMigrations(executor);

    // Track any accidental outgoing Firestore HTTP calls
    let firestoreHttpCalls = 0;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('firestore.googleapis.com')) {
        firestoreHttpCalls += 1;
        throw new Error(`Unexpected Firestore HTTP call: ${url}`);
      }
      return origFetch(input, init);
    });

    // 2a. Feedback service in PostgreSQL
    const feedbackService = createFeedbackService({ postgresExecutor: executor });
    const submitted = await feedbackService.submitReport({
      userId: 'u_fb_1',
      userEmail: 'u@acme.test',
      userDisplayName: 'Alex',
      workspaceId: 'ws_fb_1',
      module: 'Deals Pipeline',
      description: 'Stage column tooltip clips near right edge.',
    });
    expect(submitted.id).toBeTruthy();
    const ownReports = await feedbackService.listUserReports('u_fb_1');
    expect(ownReports).toHaveLength(1);
    expect(ownReports[0].id).toBe(submitted.id);
    const updatedReport = await feedbackService.actOnReport({
      reportId: submitted.id,
      action: 'close',
      adminReply: 'Fixed in build 4.1.',
      actorUid: 'master_1',
      actorEmail: 'alan@veylocrm.com',
      actorName: 'Alan',
      executePlanAction: async () => ({
        workspaceId: 'ws_fb_1',
        ownerUid: 'u_fb_1',
        action: 'add_days',
        planId: 'team',
        licenseStatus: 'active',
        suspended: false,
        authDisabled: false,
        baseSeats: 10,
        extraSeats: 0,
        licenseExpiresAt: null,
      }),
    });
    expect(updatedReport.report.status).toBe('closed');
    const fbRowCheck = await executor.query<{ id: string }>(
      'SELECT id FROM feedback_reports WHERE id = $1',
      [submitted.id]
    );
    expect(fbRowCheck.rows).toHaveLength(1);

    // 2b. Tally runtime config & webhook receipt deduplication in PostgreSQL
    const tallyConfigStore = createTallyConfigStore({ postgresExecutor: executor });
    await tallyConfigStore.saveOverride({
      tallySupportFormUrl: 'https://tally.so/r/pgTest123',
      tallyContactFormUrl: 'https://tally.so/r/contactPg123',
      nameFieldKey: 'customer_name',
      emailFieldKey: 'customer_email',
      embedHeightPx: 540,
      updatedAt: new Date().toISOString(),
      updatedByEmail: 'alan@veylocrm.com',
    });
    const savedOverride = await tallyConfigStore.getOverride();
    expect(savedOverride?.tallySupportFormUrl).toBe('https://tally.so/r/pgTest123');

    const tallyReceipts = createTallySupportReceiptStore({ postgresExecutor: executor });
    const rawPayloadObj = {
      eventId: 'evt_pg_1',
      data: {
        submissionId: 'sub_pg_1',
        fields: [
          { label: 'Name', value: 'Jordan' },
          { label: 'Email', value: 'jordan@acme.test' },
          { label: 'Message', value: 'Billing question' },
        ],
      },
    };
    const rawBuf = Buffer.from(JSON.stringify(rawPayloadObj), 'utf8');
    const crypto = await import('node:crypto');
    const sig = crypto
      .createHmac('sha256', 'tally-secret-key-pg')
      .update(rawBuf)
      .digest('base64');
    expect(verifyTallyWebhookSignature(rawBuf, sig, 'tally-secret-key-pg')).toBe(true);
    const parsedReceipt = parseTallyWebhookReceipt(rawBuf, rawPayloadObj);
    const firstReceipt = await tallyReceipts.recordReceipt(parsedReceipt);
    expect(firstReceipt.duplicate).toBe(false);
    const dupReceipt = await tallyReceipts.recordReceipt(parsedReceipt);
    expect(dupReceipt.duplicate).toBe(true);
    const storedReceipts = await tallyReceipts.listReceipts?.();
    expect(storedReceipts).toHaveLength(1);

    // 2c. Google Calendar OAuth tokens & Scheduler in PostgreSQL
    const tokenStore = createGoogleCalendarTokenStore({
      postgresExecutor: executor,
      encryptionSecret: 'gcal-pg-encryption-secret-32chars!!',
    });
    await tokenStore.saveToken({
      workspaceId: 'ws_cal_1',
      uid: 'u_cal_1',
      email: 'host@acme.test',
      accessToken: 'acc_tok_secret',
      refreshToken: 'ref_tok_secret',
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      grantedScopes: ['https://www.googleapis.com/auth/calendar.events'],
      selectedCalendarId: 'primary',
    });
    const loadedToken = await tokenStore.getToken({ workspaceId: 'ws_cal_1', uid: 'u_cal_1' });
    expect(loadedToken?.refreshToken).toBe('ref_tok_secret');

    const bookingStore = createGoogleCalendarBookingStore({ postgresExecutor: executor });
    await bookingStore.upsertBookingLink({
      id: 'lnk_1',
      workspaceId: 'ws_cal_1',
      hostUid: 'u_cal_1',
      hostName: 'Host User',
      hostEmail: 'host@acme.test',
      title: 'Intro Call',
      description: 'Quick intro call',
      slug: 'intro-call',
      publicToken: 'pub_tok_1',
      durationMinutes: 30,
      availableDays: ['mon'],
      startHour: 9,
      endHour: 17,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 60,
      bookingWindowDays: 14,
      enableMeet: true,
      createLeadDeal: true,
      timezone: 'UTC',
      locationOrUrl: 'Google Meet',
      calendarId: 'primary',
      active: true,
      bookingsCount: 0,
      customFieldIds: [],
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });
    const byToken = await bookingStore.getBookingLinkByPublicToken('pub_tok_1');
    expect(byToken?.id).toBe('lnk_1');

    // 2d. Announcements REST API backed strictly by PostgreSQL (0 Firestore ops)
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const app = await createApp({
      enableVite: false,
      postgresExecutor: executor,
      masterTotpSecret: totpSecret,
      verifyMasterToken: async (tok) => {
        if (tok === 'master-tok') {
          return {
            uid: 'master_uid',
            email: 'alan@veylocrm.com',
            emailVerified: true,
            admin: true,
            role: 'master_admin',
          };
        }
        return null;
      },
    });

    const authRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-tok')
      .send({ totpCode: generateTotpCode(totpSecret) })
      .expect(200);
    const cookie = authRes.headers['set-cookie']?.[0] || '';

    const pubAnn = await request(app)
      .post('/api/master/announcements')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-tok')
      .send({
        title: 'PostgreSQL Notice',
        message: 'Stored strictly in PostgreSQL.',
        severity: 'info',
        active: true,
      })
      .expect(201);
    const annId = pubAnn.body.announcement.id as string;

    const listMaster = await request(app)
      .get('/api/master/announcements')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-tok')
      .expect(200);
    expect(listMaster.body.announcements.some((a: { id: string }) => a.id === annId)).toBe(true);

    const listPublic = await request(app).get('/api/system/announcements').expect(200);
    expect(listPublic.body.announcements.some((a: { id: string }) => a.id === annId)).toBe(true);

    await request(app)
      .delete(`/api/master/announcements/${annId}`)
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-tok')
      .expect(200);

    const listAfterDel = await request(app).get('/api/system/announcements').expect(200);
    expect(listAfterDel.body.announcements.some((a: { id: string }) => a.id === annId)).toBe(false);

    expect(firestoreHttpCalls).toBe(0);
  });

  it('3. Server cache + single-flight dedupe eliminates N-request Firestore read multiplication & invalidates immediately on member update', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    await runPostgresSyncMigrations(executor);

    const prevProjectId = process.env.FIREBASE_PROJECT_ID;
    process.env.FIREBASE_PROJECT_ID = 'veylo-bench-proj';
    cleanups.push(async () => {
      if (prevProjectId === undefined) delete process.env.FIREBASE_PROJECT_ID;
      else process.env.FIREBASE_PROJECT_ID = prevProjectId;
      await executor.drain();
    });

    const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
    let firestoreReads = 0;
    let firestoreWorkspaceReads = 0;
    let firestoreMemberReads = 0;

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://firestore.googleapis.com/')) {
        firestoreReads += 1;
        if (url.includes('/members/uid_staff_1')) {
          firestoreMemberReads += 1;
          return new Response(
            JSON.stringify({
              name: 'projects/veylo-bench-proj/databases/(default)/documents/workspaces/ws_owner_1/members/uid_staff_1',
              fields: {
                role: { stringValue: 'company_staff' },
                status: { stringValue: 'active' },
                email: { stringValue: 'staff1@acme.test' },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/documents/workspaces/ws_owner_1')) {
          firestoreWorkspaceReads += 1;
          return new Response(
            JSON.stringify({
              name: 'projects/veylo-bench-proj/databases/(default)/documents/workspaces/ws_owner_1',
              fields: {
                ownerId: { stringValue: 'uid_owner_1' },
                plan: { stringValue: 'team' },
                licenseStatus: { stringValue: 'active' },
                baseSeats: { integerValue: '10' },
                extraSeats: { integerValue: '0' },
                suspended: { booleanValue: false },
                licenseExpiresAt: { timestampValue: futureIso },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    });

    const app = await createApp({
      enableVite: false,
      postgresExecutor: executor,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: async (tok) => {
        if (tok === 'tok-owner') {
          return {
            uid: 'ws_owner_1',
            email: 'owner@acme.test',
            displayName: 'Owner',
            emailVerified: true,
            role: 'company_admin',
            companyId: 'ws_owner_1',
          };
        }
        if (tok === 'tok-staff') {
          return {
            uid: 'uid_staff_1',
            email: 'staff1@acme.test',
            displayName: 'Staff One',
            emailVerified: true,
            role: 'company_staff',
            companyId: 'ws_owner_1',
          };
        }
        return null;
      },
    });

    // Invite & accept staff member in TeamHub so PATCH /team/members/:uid works on real member record
    const inviteRes = await request(app)
      .post('/api/workspaces/ws_owner_1/team/invites')
      .set('Authorization', 'Bearer tok-owner')
      .send({ email: 'staff1@acme.test' })
      .expect(201);
    const inviteCode = inviteRes.body.invite.code as string;

    await request(app)
      .post('/api/workspaces/ws_owner_1/team/invites/redeem')
      .set('Authorization', 'Bearer tok-staff')
      .send({ code: inviteCode, displayName: 'Staff One' })
      .expect(200);

    // Reset counters after setup so benchmark reflects steady-state session bursts
    firestoreReads = 0;
    firestoreWorkspaceReads = 0;
    firestoreMemberReads = 0;

    // Fire 12 concurrent requests (6 CRM sync/restore + 6 team/my-permissions) by staff user
    const burst = await Promise.all([
      ...Array.from({ length: 6 }, () =>
        request(app)
          .get('/api/workspaces/ws_owner_1/sync/restore')
          .set('Authorization', 'Bearer tok-staff')
      ),
      ...Array.from({ length: 6 }, () =>
        request(app)
          .get('/api/workspaces/ws_owner_1/team/my-permissions')
          .set('Authorization', 'Bearer tok-staff')
      ),
    ]);
    for (const resp of burst) {
      expect(resp.status).toBe(200);
    }

    // Without caching/single-flight, 12 requests would have triggered 12+ member reads & 12+ workspace reads (>= 24).
    // With single-flight + 45s TTL cache, it triggers at most 1 member read + 1 workspace read!
    expect(firestoreMemberReads).toBe(1);
    expect(firestoreWorkspaceReads).toBeLessThanOrEqual(2);
    expect(firestoreReads).toBeLessThanOrEqual(3);

    // Additional sequential calls within 45s TTL add 0 Firestore reads
    const readsBeforeSeq = firestoreReads;
    for (let i = 0; i < 10; i += 1) {
      await request(app)
        .get('/api/workspaces/ws_owner_1/team/my-permissions')
        .set('Authorization', 'Bearer tok-staff')
        .expect(200);
    }
    expect(firestoreReads).toBe(readsBeforeSeq);

    // Instant cache invalidation when Admin suspends the staff member
    await request(app)
      .patch('/api/workspaces/ws_owner_1/team/members/uid_staff_1')
      .set('Authorization', 'Bearer tok-owner')
      .send({ status: 'suspended' })
      .expect(200);

    // Next staff request immediately fails closed (403) using invalidated cache / live status
    await request(app)
      .get('/api/workspaces/ws_owner_1/sync/restore')
      .set('Authorization', 'Bearer tok-staff')
      .expect(403);
  });

  it('4. 30-minute idle benchmark produces 0 Firebase reads after initial hydration & SSE session invalidation wakes up on demand', async () => {
    vi.useFakeTimers();
    let readsAfterHydration = 0;
    let onSessionInvalidatedCalls = 0;

    // Simulate fake EventSource that stays open and idle for 30 minutes
    class FakeEventSource {
      static listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        const list = FakeEventSource.listeners.get(type) || [];
        list.push(cb);
        FakeEventSource.listeners.set(type, list);
      }
      close() {
        FakeEventSource.listeners.clear();
      }
      static emit(type: string, payload: unknown) {
        const list = FakeEventSource.listeners.get(type) || [];
        const ev = { data: JSON.stringify(payload) } as MessageEvent;
        for (const cb of list) cb(ev);
      }
    }

    const prevEs = (globalThis as { EventSource?: unknown }).EventSource;
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    cleanups.push(() => {
      (globalThis as { EventSource?: unknown }).EventSource = prevEs;
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('firestore.googleapis.com')) {
        readsAfterHydration += 1;
      }
      if (url.includes('/sync/sse-ticket')) {
        return new Response(JSON.stringify({ ticket: 'sse_tok_idle_test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, operations: [], conflicts: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_idle_1',
      workspaceKey: 'ws_idle_1',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-idle' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
      onSessionInvalidated: (reason) => {
        if (reason === 'permissions_changed') {
          onSessionInvalidatedCalls += 1;
        }
      },
      fetchImpl: mockFetch,
    });

    await controller.connectSseStream();

    // Advance 30 minutes of complete user inactivity (1,800,000 ms)
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(readsAfterHydration).toBe(0);

    // Trigger SSE session invalidation -> fires immediate targeted callback without polling
    FakeEventSource.emit('sync.session_invalidated', {
      workspaceId: 'ws_idle_1',
      reason: 'permissions_changed',
    });
    expect(onSessionInvalidatedCalls).toBe(1);
    controller.destroy();
  });
});
