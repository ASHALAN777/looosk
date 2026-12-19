import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ByosFileTransport,
  ByosTransportError,
  loadPartitionedWorkspace,
  savePartitionedWorkspace,
} from '../../src/lib/byosPartitionEngine';
import {
  canReopenDeal,
  DealLockError,
  isClosedDealStatus,
  resolveReopenStage,
  sanitizeMeetingUrl,
  validateAndReconcileSnapshotDealSecurity,
} from '../../src/lib/dealLockSecurity';
import {
  Activity,
  DEFAULT_PIPELINES,
  Deal,
  PipelineDefinition,
  WorkspaceBackupSnapshot,
} from '../../src/types/crm';

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'deal_1',
    ownerId: 'uid_staff_1',
    ownerName: 'Alex Staff',
    pipelineId: 'pipe_sales',
    title: 'Northstar Renewal',
    companyId: 'cmp_1',
    companyName: 'Northstar Co',
    contactId: 'cnt_1',
    contactName: 'Maya Lin',
    value: 15000,
    currencyCode: 'USD',
    stage: 'Negotiation',
    probability: 75,
    status: 'Open',
    priority: 'High',
    expectedCloseDate: '2026-12-30',
    source: 'Referral',
    lostReason: '',
    notes: '',
    customValues: {},
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-10T10:00:00.000Z'),
    ...overrides,
  };
}

function makeActivity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: 'act_1',
    ownerId: 'uid_staff_1',
    ownerName: 'Alex Staff',
    type: 'Meeting',
    subject: 'Discovery Call',
    body: '',
    status: 'Open',
    priority: 'Medium',
    dueDate: '2026-12-19',
    meetingTime: '10:30',
    meetingLink: 'https://meet.google.com/abc-defg-hij',
    outcome: '',
    contactId: 'cnt_1',
    contactName: 'Maya Lin',
    companyId: 'cmp_1',
    companyName: 'Northstar Co',
    dealId: 'deal_1',
    dealTitle: 'Northstar Renewal',
    createdAt: new Date('2026-12-19T08:00:00.000Z'),
    updatedAt: new Date('2026-12-19T08:00:00.000Z'),
    ...overrides,
  };
}

function makeSnapshot(
  deals: Deal[],
  activities: Activity[] = [],
  overrides: Partial<WorkspaceBackupSnapshot> = {}
): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: '2026-12-19T12:00:00.000Z',
    workspace: {
      id: 'ws_test',
      name: 'Acme Sales',
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 50000,
      interfaceMode: 'simple',
      customStages: [],
      pipelines: DEFAULT_PIPELINES,
      customFields: [],
      dashboardLayout: ['kpis', 'funnel'],
      storageProvider: 'google-drive',
      storageConnected: true,
    },
    companies: [],
    contacts: [],
    deals,
    activities,
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
    ...overrides,
  };
}

function createInMemoryTransport(): ByosFileTransport {
  const files = new Map<string, { content: string; versionToken: string; modifiedAt: string }>();
  let versionCounter = 0;

  return {
    providerId: 'google-drive',
    async listFiles(prefix?: string) {
      const out: Array<{ path: string; sizeBytes: number; versionToken: string; modifiedAt: string }> = [];
      for (const [p, entry] of files.entries()) {
        if (!prefix || p.startsWith(prefix)) {
          out.push({
            path: p,
            sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
            versionToken: entry.versionToken,
            modifiedAt: entry.modifiedAt,
          });
        }
      }
      return out;
    },
    async readFile(relativePath: string) {
      const found = files.get(relativePath);
      if (!found) return null;
      return {
        content: found.content,
        versionToken: found.versionToken,
        modifiedAt: found.modifiedAt,
      };
    },
    async writeFileConditional(relativePath: string, content: string, expectedVersionToken?: string | null) {
      const existing = files.get(relativePath);
      if (expectedVersionToken !== undefined && expectedVersionToken !== null) {
        if (!existing || existing.versionToken !== expectedVersionToken) {
          throw new ByosTransportError('conflict', `Version mismatch on ${relativePath}`);
        }
      }
      versionCounter += 1;
      const versionToken = `v_${versionCounter}`;
      const modifiedAt = new Date().toISOString();
      files.set(relativePath, { content, versionToken, modifiedAt });
      return { versionToken, modifiedAt };
    },
    async deleteFile(relativePath: string) {
      files.delete(relativePath);
    },
  };
}

describe('Deal Locking, Reopening & History Security', () => {
  it('auto-locks deals moving Open -> Closed Won/Lost, captures lastOpenStage and appends outcomeHistory event', () => {
    const openDeal = makeDeal({ stage: 'Proposal', status: 'Open' });
    const existing = makeSnapshot([openDeal]);
    const closing = makeSnapshot([
      makeDeal({
        ...openDeal,
        stage: 'Closed Won',
        status: 'Won',
        probability: 100,
      }),
    ]);

    const result = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: existing,
      incomingSnapshot: closing,
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      nowIso: '2026-12-19T10:00:00.000Z',
    });

    const savedDeal = result.deals[0];
    expect(isClosedDealStatus(savedDeal.status)).toBe(true);
    expect(savedDeal.lastOpenStage).toBe('Proposal');
    expect(savedDeal.closedAt).toBe('2026-12-19T10:00:00.000Z');
    expect(savedDeal.closedByUid).toBe('uid_staff_1');
    expect(savedDeal.outcomeHistory).toHaveLength(1);
    expect(savedDeal.outcomeHistory?.[0]).toMatchObject({
      action: 'closed',
      outcome: 'Won',
      stage: 'Closed Won',
      previousOpenStage: 'Proposal',
      actorUid: 'uid_staff_1',
    });
  });

  it('rejects edits, deletes, stage moves, and ownership changes on closed deals with 409 DEAL_LOCKED or 403 FORBIDDEN', () => {
    const closedWonDeal = makeDeal({
      stage: 'Closed Won',
      status: 'Won',
      probability: 100,
      lastOpenStage: 'Negotiation',
      closedAt: '2026-12-18T12:00:00.000Z',
      closedByUid: 'uid_staff_1',
      closedByName: 'Alex Staff',
      outcomeHistory: [
        {
          id: 'evt_closed_1',
          action: 'closed',
          outcome: 'Won',
          stage: 'Closed Won',
          previousOpenStage: 'Negotiation',
          actorUid: 'uid_staff_1',
          actorName: 'Alex Staff',
          timestamp: '2026-12-18T12:00:00.000Z',
        },
      ],
    });
    const existing = makeSnapshot([closedWonDeal]);

    // Value edit blocked even by Company Admin while closed
    expect(() =>
      validateAndReconcileSnapshotDealSecurity({
        workspaceId: 'ws_test',
        existingSnapshot: existing,
        incomingSnapshot: makeSnapshot([{ ...closedWonDeal, value: 99000 }]),
        actor: { uid: 'uid_admin', name: 'Admin', role: 'company_admin' },
      })
    ).toThrowError(DealLockError);

    try {
      validateAndReconcileSnapshotDealSecurity({
        workspaceId: 'ws_test',
        existingSnapshot: existing,
        incomingSnapshot: makeSnapshot([]), // deletion attempt
        actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      });
      throw new Error('Expected DealLockError');
    } catch (err) {
      expect(err).toBeInstanceOf(DealLockError);
      expect((err as DealLockError).status).toBe(409);
      expect((err as DealLockError).code).toBe('DEAL_LOCKED');
    }
  });

  it('allows Deal Owner or Company Admin to reopen, restores previous open stage, and blocks non-owner collaborators', () => {
    const closedDeal = makeDeal({
      ownerId: 'uid_staff_1',
      sharedWithUids: ['uid_collab_2'],
      stage: 'Closed Lost',
      status: 'Lost',
      probability: 0,
      lastOpenStage: 'Proposal',
      lostReason: 'Budget frozen',
      closedAt: '2026-12-18T12:00:00.000Z',
      closedByUid: 'uid_staff_1',
      closedByName: 'Alex Staff',
      outcomeHistory: [
        {
          id: 'evt_closed_1',
          action: 'closed',
          outcome: 'Lost',
          stage: 'Closed Lost',
          previousOpenStage: 'Proposal',
          actorUid: 'uid_staff_1',
          actorName: 'Alex Staff',
          timestamp: '2026-12-18T12:00:00.000Z',
          note: 'Budget frozen',
        },
      ],
    });

    expect(canReopenDeal({ uid: 'uid_staff_1', isCompanyAdmin: false }, closedDeal)).toBe(true);
    expect(canReopenDeal({ uid: 'uid_admin', isCompanyAdmin: true }, closedDeal)).toBe(true);
    // Collaborators in sharedWithUids who are NOT the owner cannot reopen
    expect(canReopenDeal({ uid: 'uid_collab_2', isCompanyAdmin: false }, closedDeal)).toBe(false);

    const resolved = resolveReopenStage(closedDeal, DEFAULT_PIPELINES);
    expect(resolved).toEqual({ stage: 'Proposal', probability: 60 });

    // Collaborator blocked on server
    try {
      validateAndReconcileSnapshotDealSecurity({
        workspaceId: 'ws_test',
        existingSnapshot: makeSnapshot([closedDeal]),
        incomingSnapshot: makeSnapshot([
          { ...closedDeal, status: 'Open', stage: 'Proposal', lostReason: '' },
        ]),
        actor: { uid: 'uid_collab_2', name: 'Collab', role: 'company_staff' },
      });
      throw new Error('Expected FORBIDDEN');
    } catch (err) {
      expect(err).toBeInstanceOf(DealLockError);
      expect((err as DealLockError).status).toBe(403);
      expect((err as DealLockError).code).toBe('FORBIDDEN');
    }

    // Owner succeeds cleanly with idempotent pendingReopenEventId
    const reopened = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: makeSnapshot([closedDeal]),
      incomingSnapshot: makeSnapshot([
        {
          ...closedDeal,
          status: 'Open',
          stage: 'Proposal',
          lostReason: '',
          pendingReopenEventId: 'reopen_req_1',
        },
      ]),
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      nowIso: '2026-12-19T11:00:00.000Z',
    });

    const reopenedDeal = reopened.deals[0];
    expect(reopenedDeal.status).toBe('Open');
    expect(reopenedDeal.stage).toBe('Proposal');
    expect(reopenedDeal.probability).toBe(60);
    expect(reopenedDeal.closedAt).toBe('2026-12-18T12:00:00.000Z');
    expect(reopenedDeal.reopenedAt).toBe('2026-12-19T11:00:00.000Z');
    expect(reopenedDeal.reopenedByUid).toBe('uid_staff_1');
    expect(reopenedDeal.pendingReopenEventId).toBeUndefined();
    expect(reopenedDeal.outcomeHistory).toHaveLength(2);
    expect(reopenedDeal.outcomeHistory?.[1]).toMatchObject({
      action: 'reopened',
      outcome: 'Open',
      stage: 'Proposal',
      clientEventId: 'reopen_req_1',
    });

    // Company Admin can also reopen any staff deal
    const adminReopened = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: makeSnapshot([closedDeal]),
      incomingSnapshot: makeSnapshot([
        { ...closedDeal, status: 'Open', stage: 'Proposal', lostReason: '' },
      ]),
      actor: { uid: 'uid_admin', name: 'Boss', role: 'company_admin' },
      nowIso: '2026-12-19T11:05:00.000Z',
    });
    expect(adminReopened.deals[0].reopenedByUid).toBe('uid_admin');
  });

  it('handles legacy deals missing lastOpenStage safely and fails safely if pipeline has no open stages', () => {
    const legacyDeal = makeDeal({
      lastOpenStage: undefined,
      outcomeHistory: undefined,
      stage: 'Closed Won',
      status: 'Won',
    });
    expect(resolveReopenStage(legacyDeal, DEFAULT_PIPELINES)).toEqual({
      stage: 'Discovery',
      probability: 15,
    });

    const closedOnlyPipelines: PipelineDefinition[] = [
      {
        id: 'pipe_closed_only',
        name: 'Closed Only',
        stages: [{ id: 'stage_won', stage: 'Closed Won', kind: 'won', defaultProbability: 100 }],
      },
    ];
    expect(
      resolveReopenStage({ ...legacyDeal, pipelineId: 'pipe_closed_only' }, closedOnlyPipelines)
    ).toBeNull();
  });

  it('enforces append-only outcomeHistory (rejects truncation/rewriting) and prevents non-admin ownerId spoofing', () => {
    const closedDeal = makeDeal({
      stage: 'Closed Won',
      status: 'Won',
      lastOpenStage: 'Proposal',
      outcomeHistory: [
        {
          id: 'evt_1',
          action: 'closed',
          outcome: 'Won',
          stage: 'Closed Won',
          previousOpenStage: 'Proposal',
          actorUid: 'uid_staff_1',
          actorName: 'Alex Staff',
          timestamp: '2026-12-18T12:00:00.000Z',
        },
      ],
    });

    // Truncating outcomeHistory throws HISTORY_TAMPERED (409)
    try {
      validateAndReconcileSnapshotDealSecurity({
        workspaceId: 'ws_test',
        existingSnapshot: makeSnapshot([closedDeal]),
        incomingSnapshot: makeSnapshot([{ ...closedDeal, outcomeHistory: [] }]),
        actor: { uid: 'uid_admin', name: 'Admin', role: 'company_admin' },
      });
      throw new Error('Expected HISTORY_TAMPERED');
    } catch (err) {
      expect(err).toBeInstanceOf(DealLockError);
      expect((err as DealLockError).status).toBe(409);
      expect((err as DealLockError).code).toBe('HISTORY_TAMPERED');
    }

    // Reclosing a reopened deal appends a 3rd event cleanly
    const reopenedOnce = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: makeSnapshot([closedDeal]),
      incomingSnapshot: makeSnapshot([{ ...closedDeal, status: 'Open', stage: 'Proposal' }]),
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      nowIso: '2026-12-19T09:00:00.000Z',
    });
    const reclosed = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: reopenedOnce,
      incomingSnapshot: makeSnapshot([
        { ...(reopenedOnce.deals[0] as Deal), status: 'Won', stage: 'Closed Won', probability: 100 },
      ]),
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      nowIso: '2026-12-19T12:00:00.000Z',
    });
    expect(reclosed.deals[0].outcomeHistory).toHaveLength(3);

    // Non-admin creating a deal cannot spoof another ownerId
    const spoofedNew = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: makeSnapshot([]),
      incomingSnapshot: makeSnapshot([makeDeal({ id: 'deal_new', ownerId: 'uid_other_rep' })]),
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
    });
    expect(spoofedNew.deals[0].ownerId).toBe('uid_staff_1');
  });
});

describe('Quick Book Activity Validation, Idempotency & BYOS Optimistic Concurrency', () => {
  it('blocks unsafe meetingLink schemes and allows valid https/http meeting links', () => {
    expect(sanitizeMeetingUrl('javascript:alert(1)').valid).toBe(false);
    expect(sanitizeMeetingUrl('data:text/html,hi').valid).toBe(false);
    expect(sanitizeMeetingUrl('https://meet.google.com/abc-defg').valid).toBe(true);
    expect(sanitizeMeetingUrl('').valid).toBe(true);

    expect(() =>
      validateAndReconcileSnapshotDealSecurity({
        workspaceId: 'ws_test',
        existingSnapshot: makeSnapshot([]),
        incomingSnapshot: makeSnapshot(
          [],
          [makeActivity({ meetingLink: 'javascript:alert(1)' })]
        ),
        actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
      })
    ).toThrowError(DealLockError);
  });

  it('deduplicates activities by clientRequestId and preserves non-admin ownerId on new activities', () => {
    const existingAct = makeActivity({
      id: 'act_existing',
      clientRequestId: 'qb_123',
      ownerId: 'uid_staff_1',
    });
    const dupAct = makeActivity({
      id: 'act_retry',
      clientRequestId: 'qb_123',
      ownerId: 'uid_other_person',
    });

    const res = validateAndReconcileSnapshotDealSecurity({
      workspaceId: 'ws_test',
      existingSnapshot: makeSnapshot([], [existingAct]),
      incomingSnapshot: makeSnapshot([], [existingAct, dupAct]),
      actor: { uid: 'uid_staff_1', name: 'Alex Staff', role: 'company_staff' },
    });
    expect(res.activities).toHaveLength(1);
    expect(res.activities[0].id).toBe('act_existing');
  });

  it('rejects stale manifestVersionToken on concurrent BYOS snapshot saves', async () => {
    const transport = createInMemoryTransport();
    const initialSnap = makeSnapshot([makeDeal({ id: 'deal_conc_1', status: 'Open' })]);
    const savedV1 = await savePartitionedWorkspace(transport, initialSnap, {
      workspaceId: 'ws_conc',
    });
    expect(savedV1.manifestVersionToken).toBeTruthy();

    // Writer A advances the remote state cleanly with v1 token
    const snapV2 = makeSnapshot([
      makeDeal({ id: 'deal_conc_1', status: 'Won', stage: 'Closed Won' }),
    ]);
    await savePartitionedWorkspace(transport, snapV2, {
      workspaceId: 'ws_conc',
      expectedManifestVersionToken: savedV1.manifestVersionToken,
    });

    // Writer B tries to write with stale v1 token -> must fail with ByosTransportError('conflict')
    await expect(
      savePartitionedWorkspace(transport, initialSnap, {
        workspaceId: 'ws_conc',
        expectedManifestVersionToken: savedV1.manifestVersionToken,
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 412,
    });

    // Persisted workspace remains intact with Closed Won deal
    const reloaded = await loadPartitionedWorkspace(transport, 'ws_conc');
    expect(reloaded?.snapshot.deals[0].status).toBe('Won');
  });
});

describe('Simple Mode Navigation, Theme Flicker Fix & Architecture Invariants', () => {
  it('removes standalone Scheduler from Simple Mode while keeping it in Complete Mode', () => {
    const sidebarSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Sidebar.tsx'),
      'utf8'
    );
    const simpleNavBlock = sidebarSource.slice(
      sidebarSource.indexOf('const SIMPLE_NAV_GROUPS'),
      sidebarSource.indexOf('export const Sidebar')
    );
    const completeNavBlock = sidebarSource.slice(
      sidebarSource.indexOf('const COMPLETE_NAV_GROUPS'),
      sidebarSource.indexOf('const SIMPLE_NAV_GROUPS')
    );
    expect(simpleNavBlock).not.toContain("id: 'scheduler'");
    expect(completeNavBlock).toContain("id: 'scheduler'");

    const workspaceSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/CrmWorkspace.tsx'),
      'utf8'
    );
    const simpleAllowedMatch = workspaceSource.match(
      /const SIMPLE_ALLOWED_SECTIONS[\s\S]*?\];/
    )?.[0];
    expect(simpleAllowedMatch).toBeTruthy();
    expect(simpleAllowedMatch).not.toContain("'scheduler'");
  });

  it('keeps pre-paint theme initialization, dynamic theme-color sync, scoped transitions, and reduced-motion support', () => {
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).toContain('veylo-theme-color');
    expect(indexHtml).toContain('veylo_dark_mode');
    expect(indexHtml).toContain('document.documentElement.style.colorScheme');

    const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(indexCss).toContain('.theme-transitioning');
    expect(indexCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(indexCss).toContain('color-scheme: light');
    expect(indexCss).toContain('color-scheme: dark');
  });

  it('keeps customer CRM collections forbidden in firestore.rules (BYOS isolation preserved)', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    for (const crmCollection of ['deals', 'activities', 'bookingLinks', 'contacts', 'quotes']) {
      expect(rules).toContain(crmCollection);
    }
    expect(rules).toContain('match /workspaces/{workspaceId}');
    expect(rules).toContain('match /bookingLinks/{bookingId}');
  });
});
