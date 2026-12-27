import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  DriveFolderRepairError,
  type DriveProvisioningCheckpoint,
} from '../../src/lib/driveFolderRegistry';
import { resolveAuthoritativeOnboardingState } from '../../src/lib/onboardingState';

describe('Authoritative Onboarding State & Staff Drive Provisioning Gate', () => {
  it('routes unverified, invited Staff, active Admin, suspended, invalid invite, and repair_required strictly by server state', () => {
    expect(
      resolveAuthoritativeOnboardingState({
        uid: 'u1',
        email: 'a@test.com',
        emailVerified: false,
        role: 'none',
        workspaceId: null,
        workspaceName: null,
      }).routeTarget
    ).toBe('verify_email');

    // Invited Staff NEVER routes to admin_onboarding, byos_setup, or crm_dashboard before provisioning completes
    const pendingStaff = resolveAuthoritativeOnboardingState({
      uid: 'staff_1',
      email: 'staff@test.com',
      emailVerified: true,
      role: 'company_staff',
      workspaceId: 'ws_1',
      workspaceName: 'Acme Corp',
      pendingInvite: {
        workspaceId: 'ws_1',
        workspaceName: 'Acme Corp',
        code: 'INV12345',
        status: 'pending',
        expiresAtIso: null,
      },
      staffProvisioningStatus: 'not_started',
      hasActiveMemberAccess: false,
    });
    expect(pendingStaff.state).toBe('invited_staff_pending');
    expect(pendingStaff.routeTarget).toBe('staff_onboarding');

    const failedStaff = resolveAuthoritativeOnboardingState({
      uid: 'staff_1',
      email: 'staff@test.com',
      emailVerified: true,
      role: 'company_staff',
      workspaceId: 'ws_1',
      workspaceName: 'Acme Corp',
      staffProvisioningStatus: 'failed',
      staffLastCheckpoint: 'resolve_member_folder',
      staffLastError: 'Transient Drive 503',
      hasActiveMemberAccess: false,
    });
    expect(failedStaff.state).toBe('staff_provisioning_failed');
    expect(failedStaff.routeTarget).toBe('staff_onboarding');
    expect(failedStaff.staffProvisioning.canRetry).toBe(true);

    // Active Staff requires completed provisioning + verified Drive folder ID
    const activeStaff = resolveAuthoritativeOnboardingState({
      uid: 'staff_1',
      email: 'staff@test.com',
      emailVerified: true,
      role: 'company_staff',
      workspaceId: 'ws_1',
      workspaceName: 'Acme Corp',
      byosStatus: 'connected',
      byosVerificationStatus: 'verified',
      rootFolderId: 'drv_root',
      memberFolderId: 'drv_staff_1',
      staffProvisioningStatus: 'completed',
      hasActiveMemberAccess: true,
    });
    expect(activeStaff.state).toBe('staff_active');
    expect(activeStaff.routeTarget).toBe('crm_dashboard');

    // Suspended blocks access immediately
    expect(
      resolveAuthoritativeOnboardingState({
        uid: 'u2',
        email: 'b@test.com',
        emailVerified: true,
        suspended: true,
        role: 'company_admin',
        workspaceId: 'ws_2',
        workspaceName: 'Suspended Co',
      }).routeTarget
    ).toBe('blocked_suspended');

    // Expired invite blocks access
    expect(
      resolveAuthoritativeOnboardingState({
        uid: 'u3',
        email: 'c@test.com',
        emailVerified: true,
        role: 'company_staff',
        workspaceId: 'ws_2',
        workspaceName: 'Acme',
        pendingInvite: {
          workspaceId: 'ws_2',
          workspaceName: 'Acme',
          code: 'OLDINV',
          status: 'expired',
          expiresAtIso: '2025-01-01T00:00:00Z',
        },
        hasActiveMemberAccess: false,
      }).routeTarget
    ).toBe('blocked_invite');

    // repair_required blocks silent recreation
    expect(
      resolveAuthoritativeOnboardingState({
        uid: 'u4',
        email: 'd@test.com',
        emailVerified: true,
        role: 'company_admin',
        workspaceId: 'ws_2',
        workspaceName: 'Acme',
        adminOnboardingCompleted: true,
        byosStatus: 'connected',
        byosVerificationStatus: 'repair_required',
        repairReason: 'Folder trashed',
      }).routeTarget
    ).toBe('byos_repair');
  });

  it('serves GET /api/auth/onboarding-state requiring verified Bearer token and returning authoritative state', async () => {
    const app = await createApp({
      enableVite: false,
      startArchiveScheduler: false,
      verifyMasterToken: async (tok) =>
        tok === 'tok_staff'
          ? {
              uid: 'uid_staff_real',
              email: 'staff@acme.test',
              emailVerified: true,
              status: 'active',
              admin: false,
            }
          : null,
      resolveOnboardingState: async (caller) =>
        resolveAuthoritativeOnboardingState({
          uid: caller.uid,
          email: caller.email,
          emailVerified: caller.emailVerified,
          role: 'company_staff',
          workspaceId: 'ws_acme',
          workspaceName: 'Acme Corp',
          staffProvisioningStatus: 'not_started',
          hasActiveMemberAccess: false,
        }),
    });

    const unauth = await request(app).get('/api/auth/onboarding-state');
    expect(unauth.status).toBe(401);

    const okRes = await request(app)
      .get('/api/auth/onboarding-state')
      .set('Authorization', 'Bearer tok_staff');
    expect(okRes.status).toBe(200);
    // Server always returns verified caller.uid, ignoring any client hints
    expect(okRes.body.uid).toBe('uid_staff_real');
    expect(okRes.body.state).toBe('invited_staff_pending');
    expect(okRes.body.routeTarget).toBe('staff_onboarding');
  });

  it('POST /api/invites/redeem refuses to activate Staff membership when Drive folder provisioning fails, and succeeds safely on retry', async () => {
    let attempts = 0;
    let redeemActivatedCount = 0;

    const fakeBillingStore = {
      redeemStaffInvite: async (params: { workspaceId: string; code: string; callerUid: string }) => {
        redeemActivatedCount += 1;
        return {
          ok: true as const,
          workspaceId: params.workspaceId,
          workspaceName: 'Acme Corp',
          code: params.code,
          role: 'company_staff' as const,
          redeemedByUid: params.callerUid,
        };
      },
    };

    const app = await createApp({
      enableVite: false,
      startArchiveScheduler: false,
      verifyMasterToken: async (tok) =>
        tok === 'tok_staff'
          ? {
              uid: 'uid_staff_new',
              email: 'newstaff@acme.test',
              emailVerified: true,
              status: 'active',
              admin: false,
            }
          : null,
      billingStore: fakeBillingStore as unknown as NonNullable<Parameters<typeof createApp>[0]>['billingStore'],
      provisionStaffDriveFolder: async ({ onCheckpoint }) => {
        attempts += 1;
        const steps: DriveProvisioningCheckpoint[] = [
          'verify_root',
          'resolve_member_folder',
          'persist_mapping',
          'verify_mapping',
          'completed',
        ];
        if (attempts === 1) {
          await onCheckpoint?.('verify_root');
          await onCheckpoint?.('resolve_member_folder');
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            'Admin Veylo CRM root folder is temporarily unreachable.'
          );
        }
        for (const s of steps) await onCheckpoint?.(s);
        return { rootFolderId: 'drv_root_1', folderId: 'drv_staff_new', verified: true };
      },
    });

    // Attempt 1: fails during folder provisioning → membership NOT activated
    const failRes = await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer tok_staff')
      .send({ workspaceId: 'ws_acme', code: 'INV12345', displayName: 'Alex' });
    expect(failRes.status).toBe(409);
    expect(failRes.body.provisioningStatus).toBe('failed');
    expect(failRes.body.lastCheckpoint).toBe('resolve_member_folder');
    expect(failRes.body.canRetry).toBe(true);
    expect(failRes.body.crmAccessActive).toBe(false);
    expect(redeemActivatedCount).toBe(0);

    // Attempt 2: retry succeeds → all checkpoints complete & membership activates
    const okRes = await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer tok_staff')
      .send({ workspaceId: 'ws_acme', code: 'INV12345', displayName: 'Alex' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.provisioningStatus).toBe('completed');
    expect(okRes.body.verificationStatus).toBe('verified');
    expect(okRes.body.rootFolderId).toBe('drv_root_1');
    expect(okRes.body.folderId).toBe('drv_staff_new');
    expect(okRes.body.checkpoints).toEqual([
      'verify_root',
      'resolve_member_folder',
      'persist_mapping',
      'verify_mapping',
      'completed',
    ]);
    expect(redeemActivatedCount).toBe(1);
    // Admin OAuth refresh token never leaks to Staff responses
    expect(JSON.stringify(okRes.body)).not.toContain('refresh_token');
    expect(JSON.stringify(okRes.body)).not.toContain('refreshToken');
  });
});
