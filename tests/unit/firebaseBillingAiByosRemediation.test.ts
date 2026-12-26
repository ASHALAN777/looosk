import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TERMINAL_AI_RESERVATION_TTL_MS,
  createInMemoryAiCreditStoreForTests,
} from '../../src/lib/aiCredits';
import { validateAttachmentFileMeta } from '../../src/lib/byosAttachmentPolicy';
import {
  addEntityReferenceToLink,
  csvMatrixToFile,
  getAllFileReferences,
  inferAudioExtensionFromMime,
  persistFileToByosBeforeSuccess,
  reconcilePendingByosUpload,
  removeEntityReferenceFromLink,
} from '../../src/lib/byosUniversalPersistence';
import { verifyFirebaseIdTokenWithAdmin } from '../../src/lib/firestoreApi';
import type { CrmFileLink } from '../../src/types/crm';

describe('Firebase Auth dual-mode verification (fast JWT vs revocation check)', () => {
  it('passes checkRevoked=false for routine routes and checkRevoked=true for critical actions', async () => {
    const verifyIdToken = vi.fn(async (token: string, checkRevoked?: boolean) => ({
      uid: 'u_123',
      email: 'owner@example.com',
      email_verified: true,
      role: 'company_admin',
      companyId: 'ws_1',
      name: 'Owner',
      token,
      checkRevoked,
    }));

    const fastCaller = await verifyFirebaseIdTokenWithAdmin('tok_fast', {
      checkRevoked: false,
      adminAuthOverride: { verifyIdToken },
      allowIdentityToolkitFallbackWhenUnconfigured: false,
    });
    expect(fastCaller?.uid).toBe('u_123');
    expect(fastCaller?.role).toBe('company_admin');
    expect(verifyIdToken).toHaveBeenCalledWith('tok_fast', false);

    const critCaller = await verifyFirebaseIdTokenWithAdmin('tok_crit', {
      checkRevoked: true,
      adminAuthOverride: { verifyIdToken },
      allowIdentityToolkitFallbackWhenUnconfigured: false,
    });
    expect(critCaller?.uid).toBe('u_123');
    expect(verifyIdToken).toHaveBeenCalledWith('tok_crit', true);
  });

  it('fails closed on revoked, expired, disabled, or malformed tokens', async () => {
    for (const code of [
      'auth/id-token-revoked',
      'auth/id-token-expired',
      'auth/user-disabled',
      'auth/argument-error',
      'auth/invalid-id-token',
    ]) {
      const verifyIdToken = vi.fn(async () => {
        const err = Object.assign(new Error(`Error ${code}`), { code });
        throw err;
      });
      const result = await verifyFirebaseIdTokenWithAdmin('bad_tok', {
        checkRevoked: true,
        adminAuthOverride: { verifyIdToken },
        allowIdentityToolkitFallbackWhenUnconfigured: true,
      });
      expect(result).toBeNull();
    }
  });

  it('fails closed on credential initialization error when checkRevoked=true or fallback disabled', async () => {
    const verifyIdToken = vi.fn(async () => {
      const err = Object.assign(new Error('no creds'), { code: 'app/no-app' });
      throw err;
    });
    const critResult = await verifyFirebaseIdTokenWithAdmin('tok_crit', {
      checkRevoked: true,
      adminAuthOverride: { verifyIdToken },
      allowIdentityToolkitFallbackWhenUnconfigured: true,
    });
    expect(critResult).toBeNull();

    const noFallbackResult = await verifyFirebaseIdTokenWithAdmin('tok_fast', {
      checkRevoked: false,
      adminAuthOverride: { verifyIdToken },
      allowIdentityToolkitFallbackWhenUnconfigured: false,
    });
    expect(noFallbackResult).toBeNull();
  });
});

describe('Individual AI wallet legacy migration audit, quarantine & terminal TTL', () => {
  it('runs non-mutating dry-run audit and cleanly completes idempotent migration for valid per-user wallets', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_mig', 3, true, 'admin_u');
    store.seedLegacyUserWallet('ws_mig', 'admin_u', {
      purchasedRemaining: 200,
      totalPurchased: 220,
      totalUsed: 20,
    });
    store.seedLegacyUserWallet('ws_mig', 'staff_u', {
      purchasedRemaining: 100,
      totalPurchased: 110,
      totalUsed: 10,
    });

    const dryRun = await store.auditLegacyMigrationDryRun('ws_mig');
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.items[0]?.action).toBe('clean');

    const mig1 = await store.executeLegacyMigrationWithQuarantine({
      workspaceId: 'ws_mig',
      actorUid: 'admin_u',
    });
    expect(mig1.status).toBe('completed');
    expect(mig1.migratedCount).toBe(2);

    const after1 = await store.getPersonalWallet('admin_u', 'ws_mig');
    expect(after1.purchasedRemaining).toBe(200);
    expect(after1.freeRemaining).toBe(3); // never double-grants free starter
    expect((await store.getPersonalWallet('staff_u', 'ws_mig')).purchasedRemaining).toBe(100);

    // Re-running migration is completely idempotent (0 double-grants)
    const mig2 = await store.executeLegacyMigrationWithQuarantine({
      workspaceId: 'ws_mig',
      actorUid: 'admin_u',
    });
    expect(mig2.deduplicated).toBe(true);
    expect(mig2.addedPurchasedCredits).toBe(0);
    expect((await store.getPersonalWallet('admin_u', 'ws_mig')).purchasedRemaining).toBe(200);
  });

  it('quarantines corrupted/negative legacy balances instead of silently normalizing them', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_bad', 5, true, 'admin_u');
    store.seedLegacyUserWallet('ws_bad', 'staff_bad', {
      purchasedRemaining: -12,
    });

    const dryRun = await store.auditLegacyMigrationDryRun('ws_bad');
    expect(dryRun.items[0]?.action).toBe('quarantine_ambiguous');

    const mig = await store.executeLegacyMigrationWithQuarantine({
      workspaceId: 'ws_bad',
      actorUid: 'admin_u',
    });
    expect(mig.status).toBe('quarantined');

    // Subsequent reservations fail closed with 409 AI_WALLET_QUARANTINED
    await expect(
      store.reserveCredit({
        reservationId: 'res_q_1',
        jobId: 'job_q_1',
        workspaceId: 'ws_bad',
        uid: 'admin_u',
        role: 'company_admin',
        taskType: 'chat',
      })
    ).rejects.toMatchObject({ status: 409, code: 'AI_WALLET_QUARANTINED' });
  });

  it('sets expireAt (+90d) on completed/refunded/cancelled reservations and NEVER on outcome_unknown', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_ttl', 5, true, 'u1');
    const now = Date.now();

    await store.reserveCredit({
      reservationId: 'res_done',
      jobId: 'job_done',
      workspaceId: 'ws_ttl',
      uid: 'u1',
      role: 'company_admin',
      taskType: 'chat',
      nowMs: now,
    });
    const completed = await store.markResultPersistedAndComplete({
      workspaceId: 'ws_ttl',
      reservationId: 'res_done',
      attemptId: 'att_1',
      resultSpoolId: 'spool_ok',
      resultSha256: 'sha_ok',
      nowMs: now,
    });
    expect(completed.reservation.expireAt).toBeTruthy();
    const rawExp = completed.reservation.expireAt;
    const expMs =
      rawExp instanceof Date
        ? rawExp.getTime()
        : typeof rawExp === 'string'
          ? new Date(rawExp).getTime()
          : (rawExp as { toMillis: () => number }).toMillis();
    const diffMs = expMs - now;
    expect(Math.abs(diffMs - TERMINAL_AI_RESERVATION_TTL_MS)).toBeLessThan(1000);

    await store.reserveCredit({
      reservationId: 'res_ref',
      jobId: 'job_ref',
      workspaceId: 'ws_ttl',
      uid: 'u1',
      role: 'company_admin',
      taskType: 'chat',
      nowMs: now,
    });
    const refunded = await store.refundIdempotent({
      workspaceId: 'ws_ttl',
      reservationId: 'res_ref',
      reason: 'upstream_error',
      nowMs: now,
    });
    expect(refunded.reservation.expireAt).toBeTruthy();

    await store.reserveCredit({
      reservationId: 'res_unk',
      jobId: 'job_unk',
      workspaceId: 'ws_ttl',
      uid: 'u1',
      role: 'company_admin',
      taskType: 'chat',
      nowMs: now,
    });
    await store.markProcessingAttempt({
      workspaceId: 'ws_ttl',
      reservationId: 'res_unk',
      attemptId: 'att_unk',
      leaseDurationMs: 1_000,
      providerDispatchStarted: true,
      nowMs: now,
    });
    const reconciled = await store.reconcileStaleReservation({
      workspaceId: 'ws_ttl',
      reservationId: 'res_unk',
      nowMs: now + 5_000,
    });
    expect(reconciled.action).toBe('marked_outcome_unknown');
    expect(reconciled.reservation.expireAt).toBeUndefined();
  });
});

describe('Universal BYOS persistence, audio validation, reconciliation & references', () => {
  it('accepts voice recording and uploaded audio extensions in BYOS attachment policy', () => {
    expect(inferAudioExtensionFromMime('audio/webm;codecs=opus')).toBe('webm');
    expect(inferAudioExtensionFromMime('audio/mpeg')).toBe('mp3');
    const validated = validateAttachmentFileMeta({
      name: 'voice-note-2026-12-19.webm',
      mimeType: 'audio/webm',
      sizeBytes: 12_345,
    });
    expect(validated.extension).toBe('webm');
    expect(validated.canonicalMimeType).toBe('audio/webm');
  });

  it('sanitizes formula injection in generated CSV export files', async () => {
    const file = csvMatrixToFile('export-test', ['Name', 'Formula'], [
      ['Alice', '=CMD|"calc"!A0'],
    ]);
    const text = await file.text();
    expect(text).toContain("'=CMD");
    expect(file.name).toBe('export-test.csv');
    expect(file.type).toBe('text/csv');
  });

  it('reconciles pending BYOS uploads by operation ID without re-uploading duplicates', async () => {
    const existing: CrmFileLink = {
      id: 'att_existing',
      name: 'contacts.csv',
      mimeType: 'text/csv',
      sizeBytes: 400,
      provider: 'google-drive',
      externalId: 'gd_file_1',
      uploadedAt: new Date().toISOString(),
      sourceCategory: 'csv_import',
      uploadOperationId: 'op_stable_123',
    };

    const reconciled = reconcilePendingByosUpload({
      operationId: 'op_stable_123',
      fileName: 'contacts.csv',
      sizeBytes: 400,
      existingLinks: [existing],
    });
    expect(reconciled.action).toBe('already_saved');
    expect(reconciled.existingLink?.id).toBe('att_existing');

    const uploadMock = vi.fn();
    const persistRes = await persistFileToByosBeforeSuccess({
      file: new File(['a,b\n1,2'], 'contacts.csv', { type: 'text/csv' }),
      sourceCategory: 'csv_import',
      operationId: 'op_stable_123',
      existingLinks: [existing],
      uploadAttachment: uploadMock,
    });
    expect(persistRes.persisted).toBe(true);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('tracks multiple CRM record references per single BYOS file without deleting on unlink', () => {
    const base: CrmFileLink = {
      id: 'att_shared',
      name: 'msa.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 50_000,
      provider: 'google-drive',
      externalId: 'gd_1',
      uploadedAt: new Date().toISOString(),
      linkedEntityType: 'deal',
      linkedEntityId: 'deal_1',
      linkedEntityName: 'Deal One',
    };
    const linkedBoth = addEntityReferenceToLink(base, {
      entityType: 'company',
      entityId: 'comp_1',
      entityName: 'Acme Corp',
    });
    expect(getAllFileReferences(linkedBoth)).toHaveLength(2);

    const afterUnlinkDeal = removeEntityReferenceFromLink(linkedBoth, 'deal', 'deal_1');
    expect(afterUnlinkDeal.remainingReferenceCount).toBe(1);
    expect(afterUnlinkDeal.updated.linkedEntityType).toBe('company');
    expect(afterUnlinkDeal.updated.linkedEntityId).toBe('comp_1');
  });
});

describe('Firebase operational configuration & TTL policies', () => {
  it('defines firebase.json and firestore.indexes.json with TTL fieldOverrides for processed_webhooks and ai_reservations', () => {
    const fbJson = JSON.parse(fs.readFileSync(path.resolve('firebase.json'), 'utf8'));
    expect(fbJson.firestore?.rules).toBe('firestore.rules');
    expect(fbJson.firestore?.indexes).toBe('firestore.indexes.json');

    const idxJson = JSON.parse(fs.readFileSync(path.resolve('firestore.indexes.json'), 'utf8'));
    const ttlOverrides = (idxJson.fieldOverrides || []).filter(
      (f: { ttl?: boolean }) => f.ttl === true
    );
    const groups = ttlOverrides.map((f: { collectionGroup: string; fieldPath: string }) => `${f.collectionGroup}.${f.fieldPath}`);
    expect(groups).toContain('processed_webhooks.expireAt');
    expect(groups).toContain('ai_reservations.expireAt');
    // Financial collections must NEVER have TTL deletion enabled
    expect(groups.some((g: string) => g.startsWith('payments.'))).toBe(false);
    expect(groups.some((g: string) => g.startsWith('ai_credit_ledger.'))).toBe(false);
    expect(groups.some((g: string) => g.startsWith('master_audit_logs.'))).toBe(false);
  });
});
