import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TeamHubService,
  type TeamCallerContext,
} from '../../src/lib/teamHubService';
import {
  EncryptedTtlSpool,
  computeSha256Hex,
} from '../../src/lib/encryptedTtlSpool';
import {
  getRecordAccessLevel,
  canEditSharedRecord,
  canDeleteSharedRecord,
  type UserAccessContext,
} from '../../src/lib/rbac';
import type {
  TeamHubByosBundle,
  TeamHubByosPersistenceAdapter,
} from '../../src/lib/serverByosBroker';
import type { Contact } from '../../src/types/crm';

function makeInMemoryPersistenceAdapter() {
  const bundles = new Map<string, TeamHubByosBundle>();
  const adapter: TeamHubByosPersistenceAdapter = {
    async getPersistenceMode() {
      return { mode: 'cloud_byos_server_brokered', provider: 'google-drive' };
    },
    async loadTeamHubBundle(workspaceId: string) {
      const b = bundles.get(workspaceId);
      return {
        mode: 'cloud_byos_server_brokered',
        provider: 'google-drive',
        bundle: b ? structuredClone(b) : null,
        teamSettings: null,
      };
    },
    async saveTeamHubBundle(workspaceId: string, bundle: TeamHubByosBundle) {
      bundles.set(workspaceId, structuredClone(bundle));
      return { saved: true, mode: 'cloud_byos_server_brokered', provider: 'google-drive' };
    },
  };
  return { adapter, bundles };
}

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'cnt_lead_1',
    firstName: 'Asha',
    lastName: 'Rao',
    email: 'asha@acme.test',
    phone: '+1 555 0100',
    jobTitle: 'VP Ops',
    companyId: 'cmp_acme_1',
    companyName: 'Acme Corp',
    lifecycleStage: 'Lead',
    leadStatus: 'New',
    leadScore: 72,
    source: 'Inbound Form',
    tags: ['enterprise'],
    notes: 'High intent prospect',
    ownerId: 'uid_staff_a',
    ownerName: 'Staff A',
    lastContactedAt: '2026-01-01',
    customValues: {},
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('Staff Access, Ownership Transfer & BYOS-Gated Acceptance', () => {
  let tmpDir: string;
  let spool: EncryptedTtlSpool;
  let svc: TeamHubService;
  let persistence: ReturnType<typeof makeInMemoryPersistenceAdapter>;

  const wsId = 'ws_acme_1';
  const adminCtx: TeamCallerContext = {
    uid: wsId,
    email: 'admin@acme.test',
    displayName: 'Admin Boss',
    role: 'company_admin',
    companyId: wsId,
  };
  const staffACtx: TeamCallerContext = {
    uid: 'uid_staff_a',
    email: 'staffa@acme.test',
    displayName: 'Staff A',
    role: 'company_staff',
    companyId: wsId,
  };
  const staffBCtx: TeamCallerContext = {
    uid: 'uid_staff_b',
    email: 'staffb@acme.test',
    displayName: 'Staff B',
    role: 'company_staff',
    companyId: wsId,
  };
  const outsiderCtx: TeamCallerContext = {
    uid: 'uid_outsider',
    email: 'eve@other.test',
    displayName: 'Eve',
    role: 'company_staff',
    companyId: 'ws_other_99',
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-staff-access-'));
    spool = new EncryptedTtlSpool({
      spoolDir: tmpDir,
      encryptionKeySecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      persistToDisk: false,
    });
    persistence = makeInMemoryPersistenceAdapter();
    svc = new TeamHubService({ spool, byosPersistence: persistence.adapter });

    const invA = svc.createInvite(wsId, adminCtx, { email: staffACtx.email });
    svc.acceptInvite(wsId, invA.code, {
      uid: staffACtx.uid,
      email: staffACtx.email,
      displayName: staffACtx.displayName,
    });
    const invB = svc.createInvite(wsId, adminCtx, { email: staffBCtx.email });
    svc.acceptInvite(wsId, invB.code, {
      uid: staffBCtx.uid,
      email: staffBCtx.email,
      displayName: staffBCtx.displayName,
    });
    svc.updateTeamSettings(wsId, adminCtx, {
      allowMemberShares: true,
      allowMemberTransfers: true,
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('1. Admin and authorized Staff can grant View only and Can edit access without changing ownership', async () => {
    const contact = makeContact();
    const adminCreated = await svc.createScopedShares(wsId, adminCtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'view',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    expect(adminCreated).toHaveLength(1);
    expect(adminCreated[0].permission).toBe('view');
    expect(adminCreated[0].previewSummary).toContain('View only');

    const staffCreated = await svc.createScopedShares(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'edit',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    expect(staffCreated).toHaveLength(1);
    expect(staffCreated[0].permission).toBe('edit');
    expect(staffCreated[0].previewSummary).toContain('Can edit');

    const preview = await svc.actOnScopedShare(wsId, staffBCtx, staffCreated[0].id, 'preview');
    expect(preview.record?.ownerId).toBe(staffACtx.uid);
    expect(preview.record?.ownerName).toBe(staffACtx.displayName);
  });

  it('2. Enforces getRecordAccessLevel, canEditSharedRecord, and canDeleteSharedRecord accurately', () => {
    const adminAccess: UserAccessContext = {
      uid: adminCtx.uid,
      email: adminCtx.email,
      emailVerified: true,
      systemRole: 'company_admin',
      companyId: wsId,
      isMasterAdmin: false,
      isAdminStaff: false,
      isCompanyAdmin: true,
      isCompanyStaff: false,
    };
    const staffBAccess: UserAccessContext = {
      uid: staffBCtx.uid,
      email: staffBCtx.email,
      emailVerified: true,
      systemRole: 'company_staff',
      companyId: wsId,
      isMasterAdmin: false,
      isAdminStaff: false,
      isCompanyAdmin: false,
      isCompanyStaff: true,
    };

    const viewOnlyRecord = makeContact({
      sharedWithUids: [staffBCtx.uid],
      collaborators: [
        {
          uid: staffBCtx.uid,
          email: staffBCtx.email,
          displayName: staffBCtx.displayName || 'Staff B',
          permission: 'view',
          grantedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    expect(getRecordAccessLevel(staffBAccess, viewOnlyRecord, 'assigned')).toBe('view');
    expect(canEditSharedRecord(staffBAccess, viewOnlyRecord, 'assigned')).toBe(false);
    expect(canDeleteSharedRecord(staffBAccess, viewOnlyRecord, 'assigned')).toBe(false);

    const canEditRecord = makeContact({
      sharedWithUids: [staffBCtx.uid],
      collaborators: [
        {
          uid: staffBCtx.uid,
          email: staffBCtx.email,
          displayName: staffBCtx.displayName || 'Staff B',
          permission: 'edit',
          grantedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    expect(getRecordAccessLevel(staffBAccess, canEditRecord, 'assigned')).toBe('edit');
    expect(canEditSharedRecord(staffBAccess, canEditRecord, 'assigned')).toBe(true);
    expect(canDeleteSharedRecord(staffBAccess, canEditRecord, 'assigned')).toBe(false);

    expect(getRecordAccessLevel(adminAccess, viewOnlyRecord, 'assigned')).toBe('admin');
    expect(canEditSharedRecord(adminAccess, viewOnlyRecord, 'assigned')).toBe(true);
    expect(canDeleteSharedRecord(adminAccess, viewOnlyRecord, 'assigned')).toBe(true);
  });

  it('3. Updates share permission between View only and Can edit without altering ownership', async () => {
    const contact = makeContact();
    const [share] = await svc.createScopedShares(wsId, adminCtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'view',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    const updated = await svc.actOnScopedShare(
      wsId,
      adminCtx,
      share.id,
      'update_permission',
      new Date(),
      'edit'
    );
    expect(updated.coordination.permission).toBe('edit');
    expect(updated.coordination.previewSummary).toContain('Can edit');

    const downgraded = await svc.actOnScopedShare(
      wsId,
      adminCtx,
      share.id,
      'update_permission',
      new Date(),
      'view'
    );
    expect(downgraded.coordination.permission).toBe('view');
    const preview = await svc.actOnScopedShare(wsId, staffBCtx, share.id, 'preview');
    expect(preview.record?.ownerId).toBe(staffACtx.uid);
  });

  it('4 & 5 & 6 & 7. Revokes BOTH pending and accepted shares (by sender or Admin) without changing ownership', async () => {
    const contact = makeContact();
    const [pendingShare] = await svc.createScopedShares(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'edit',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    // Pending revoke by sender
    const revPending = await svc.actOnScopedShare(wsId, staffACtx, pendingShare.id, 'revoke');
    expect(revPending.coordination.status).toBe('revoked');

    // Staged spool payload should be gone after revoke
    await expect(
      spool.readStagedTransfer(wsId, pendingShare.id, staffBCtx.uid)
    ).rejects.toThrow();

    // Create and accept another share, then revoke as Company Admin
    const [acceptedShare] = await svc.createScopedShares(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'edit',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    const accepted = await svc.actOnScopedShare(wsId, staffBCtx, acceptedShare.id, 'accept');
    expect(accepted.coordination.status).toBe('accepted');
    expect(accepted.record?.ownerId).toBe(staffACtx.uid);

    const revAccepted = await svc.actOnScopedShare(wsId, adminCtx, acceptedShare.id, 'revoke');
    expect(revAccepted.coordination.status).toBe('revoked');
  });

  it('8. Persists pendingShares and pendingTransfers across simulated service restart via BYOS bundle', async () => {
    const contact = makeContact();
    const [share] = await svc.createScopedShares(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'view',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    const transfer = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      operationId: 'op_persist_1',
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    await svc.persistWorkspace(wsId);

    // Fresh service instance hydrates from adapter bundle (simulates restart/device switch)
    const freshSvc = new TeamHubService({ spool, byosPersistence: persistence.adapter });
    await freshSvc.hydrateWorkspace(wsId);

    const sharesAfter = freshSvc.listScopedShares(wsId, staffBCtx);
    expect(sharesAfter.some((s) => s.id === share.id && s.permission === 'view')).toBe(true);

    const transfersAfter = freshSvc.listTransfers(wsId, staffBCtx);
    expect(transfersAfter.some((t) => t.id === transfer.id && t.operationId === 'op_persist_1')).toBe(true);
  });

  it('9. Share payload includes ownerId/ownerName and entity fields so recipient can hydrate missing records', async () => {
    const contact = makeContact();
    const [share] = await svc.createScopedShares(wsId, adminCtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'edit',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    const accepted = await svc.actOnScopedShare(wsId, staffBCtx, share.id, 'accept');
    expect(accepted.record?.id).toBe(contact.id);
    expect(accepted.record?.ownerId).toBe(staffACtx.uid);
    expect(accepted.record?.ownerName).toBe(staffACtx.displayName);
    expect(accepted.record?.firstName).toBe('Asha');
    expect(accepted.record?.email).toBe('asha@acme.test');
  });

  it('10. Rejects unauthorized Staff who is neither owner nor admin nor transfer_records holder', async () => {
    const contact = makeContact({ ownerId: staffACtx.uid, ownerName: staffACtx.displayName });
    await expect(
      svc.initiateOwnershipTransfer(wsId, staffBCtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        newOwnerUid: adminCtx.uid,
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/Only the record owner/i);
  });

  it('11 & 12. Ownership transfer preserves identity/history and ALWAYS retains Staff A with View only access', async () => {
    const contact = makeContact({
      ownershipHistory: [
        {
          id: 'own_init',
          previousOwnerUid: wsId,
          previousOwnerName: 'Admin Boss',
          newOwnerUid: staffACtx.uid,
          newOwnerName: staffACtx.displayName || 'Staff A',
          actorUid: adminCtx.uid,
          actorName: adminCtx.displayName || 'Admin Boss',
          operationId: 'op_init',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const coord = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      operationId: 'op_tx_retain',
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    expect(coord.previousOwnerRetainedPermission).toBe('view');
    expect(coord.originalOwnerUid).toBe(staffACtx.uid);
    expect(coord.status).toBe('awaiting_destination_ack');

    const pulled = await svc.pullStagedTransferForDestination(wsId, staffBCtx, coord.id);
    expect(pulled.record.id).toBe(contact.id);
    expect(pulled.record.ownerId).toBe(staffBCtx.uid);
    expect(pulled.record.originalOwnerId).toBe(staffACtx.uid);
    expect(pulled.record.sourceWorkspaceId).toBe(wsId);

    const history = pulled.record.ownershipHistory as Array<Record<string, unknown>>;
    expect(history).toHaveLength(2);
    expect(history[1].previousOwnerUid).toBe(staffACtx.uid);
    expect(history[1].newOwnerUid).toBe(staffBCtx.uid);

    const collaborators = pulled.record.collaborators as Array<Record<string, unknown>>;
    const staffACollab = collaborators.find((c) => c.uid === staffACtx.uid);
    expect(staffACollab).toBeDefined();
    expect(staffACollab?.permission).toBe('view');
    expect(pulled.record.sharedWithUids).toContain(staffACtx.uid);
  });

  it('13. Rejects commit when readBackVerified is false and keeps transfer pending', async () => {
    const contact = makeContact();
    const coord = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    await expect(
      svc.verifyAndCommitTransfer(wsId, staffBCtx, coord.id, {
        destinationChecksumSha256: coord.stagedSha256,
        readBackVerified: false,
      })
    ).rejects.toThrow(/read-back verification/i);

    const stillPending = svc.listTransfers(wsId, staffBCtx).find((t) => t.id === coord.id);
    expect(stillPending?.status).toBe('awaiting_destination_ack');
  });

  it('14. Rejects commit when destination SHA-256 checksum mismatches', async () => {
    const contact = makeContact();
    const coord = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    const wrongHash = computeSha256Hex('corrupted payload');
    await expect(
      svc.verifyAndCommitTransfer(wsId, staffBCtx, coord.id, {
        destinationChecksumSha256: wrongHash,
        readBackVerified: true,
      })
    ).rejects.toThrow(/SHA-256 verification failed/i);
  });

  it('15. Rejects commit when destination member is revoked mid-transfer', async () => {
    const contact = makeContact();
    const coord = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    svc.updateMember(wsId, adminCtx, staffBCtx.uid, { status: 'revoked' });

    await expect(
      svc.verifyAndCommitTransfer(wsId, staffBCtx, coord.id, {
        destinationChecksumSha256: coord.stagedSha256,
        readBackVerified: true,
      })
    ).rejects.toThrow(/revoked|Forbidden|access/i);
  });

  it('16. verifyAndCommitTransfer is idempotent on duplicate/retry commit after completion', async () => {
    const contact = makeContact();
    const coord = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      operationId: 'op_idem_commit',
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    const firstCommit = await svc.verifyAndCommitTransfer(wsId, staffBCtx, coord.id, {
      destinationChecksumSha256: coord.stagedSha256,
      operationId: 'op_idem_commit',
      readBackVerified: true,
    });
    expect(firstCommit.status).toBe('completed');
    expect(firstCommit.destinationReadBackVerified).toBe(true);
    expect(firstCommit.previousOwnerRetainedPermission).toBe('view');

    await expect(
      spool.readStagedTransfer(wsId, coord.id, staffBCtx.uid)
    ).rejects.toThrow();

    const secondCommit = await svc.verifyAndCommitTransfer(wsId, staffBCtx, coord.id, {
      destinationChecksumSha256: coord.stagedSha256,
      operationId: 'op_idem_commit',
      readBackVerified: true,
    });
    expect(secondCommit.status).toBe('completed');
    expect(secondCommit.id).toBe(firstCommit.id);
  });

  it('17. initiateOwnershipTransfer is idempotent by operationId and blocks duplicate active transfers', async () => {
    const contact = makeContact();
    const first = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      operationId: 'op_unique_123',
      recordPayload: contact as unknown as Record<string, unknown>,
    });

    const retrySameOp = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      newOwnerUid: staffBCtx.uid,
      operationId: 'op_unique_123',
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    expect(retrySameOp.id).toBe(first.id);

    await expect(
      svc.initiateOwnershipTransfer(wsId, staffACtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        newOwnerUid: staffBCtx.uid,
        operationId: 'op_different_456',
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/already in progress/i);
  });

  it('18. Blocks cross-workspace callers from shares and transfers', async () => {
    const contact = makeContact();
    await expect(
      svc.createScopedShares(wsId, outsiderCtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        scope: 'single',
        recipientUids: [staffBCtx.uid],
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/Forbidden|workspace|member/i);

    await expect(
      svc.initiateOwnershipTransfer(wsId, outsiderCtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        newOwnerUid: staffBCtx.uid,
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/Forbidden|workspace|member/i);
  });

  it('19. Blocks share and transfer creation for Staff when disabled by workspace settings', async () => {
    svc.updateTeamSettings(wsId, adminCtx, {
      allowMemberShares: false,
      allowMemberTransfers: false,
    });
    const contact = makeContact();
    await expect(
      svc.createScopedShares(wsId, staffACtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        scope: 'single',
        recipientUids: [staffBCtx.uid],
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/disabled/i);

    await expect(
      svc.initiateOwnershipTransfer(wsId, staffACtx, {
        entityType: 'contact',
        entityId: contact.id,
        entityLabel: 'Asha Rao',
        newOwnerUid: staffBCtx.uid,
        recordPayload: contact as unknown as Record<string, unknown>,
      })
    ).rejects.toThrow(/disabled/i);
  });

  it('20. Coordination bundle stores only minimal metadata, zero permanent CRM payloads', async () => {
    const contact = makeContact({ notes: 'SECRET PRIVATE DEAL NOTE' });
    await svc.createScopedShares(wsId, staffACtx, {
      entityType: 'contact',
      entityId: contact.id,
      entityLabel: 'Asha Rao',
      scope: 'single',
      permission: 'view',
      recipientUids: [staffBCtx.uid],
      recordPayload: contact as unknown as Record<string, unknown>,
    });
    await svc.persistWorkspace(wsId);

    const savedBundle = persistence.bundles.get(wsId);
    expect(savedBundle).toBeDefined();
    expect(savedBundle?.pendingShares).toHaveLength(1);
    const serialized = JSON.stringify(savedBundle);
    expect(serialized).not.toContain('SECRET PRIVATE DEAL NOTE');
    expect(serialized).not.toContain('asha@acme.test');
  });
});
