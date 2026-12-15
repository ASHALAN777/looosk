import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server.ts';
import { createFeedbackService } from '../../src/lib/feedbackService.ts';
import type { MasterAdminDirectoryService } from '../../src/lib/masterAdminUsers.ts';

// Minimal valid 1x1 PNG (67 bytes)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BASE64}`;

describe('User Feedback & Bug Bounty Lifecycle API', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function buildTestApp() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-feedback-test-'));
    tempDirs.push(tmpDir);
    const screenshotsDir = path.join(tmpDir, 'screenshots');
    const storeFilePath = path.join(tmpDir, 'reports.json');

    const feedbackService = createFeedbackService({
      useFirestore: false,
      storeFilePath,
      screenshotsDir,
    });

    const executePlanAction = vi.fn(async ({ workspaceId, payload }) => ({
      workspaceId,
      ownerUid: workspaceId,
      action: payload.action,
      planId: 'team' as const,
      licenseStatus: 'active' as const,
      suspended: false,
      authDisabled: false,
      baseSeats: 10,
      extraSeats: 0,
      licenseExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }));

    const masterDirectoryService: MasterAdminDirectoryService = {
      listUsers: vi.fn(async () => ({
        users: [],
        summary: {
          totalUsers: 0,
          activePaidWorkspaces: 0,
          expiringSoonWorkspaces: 0,
          totalSeatsAllocated: 0,
          verifiedTotal: 0,
          verified7d: 0,
          storageBreakdown: {
            notConnected: 0,
            googleDrive: 0,
            oneDrive: 0,
            dropbox: 0,
            localFolder: 0,
          },
        },
      })),
      executePlanAction,
    };

    const app = await createApp({
      enableVite: false,
      masterSessionSecret: 'test-master-secret-32-chars-minimum!!',
      masterTotpSecret: '',
      feedbackService,
      masterDirectoryService,
      verifyMasterToken: async (token) => {
        if (token === 'user-token') {
          return {
            uid: 'user-1',
            email: 'alex@acme.test',
            displayName: 'Alex Rivera',
            emailVerified: true,
            role: 'company_admin',
            companyId: 'ws-user-1',
          };
        }
        if (token === 'other-user-token') {
          return {
            uid: 'user-2',
            email: 'jordan@other.test',
            displayName: 'Jordan Lee',
            emailVerified: true,
            role: 'company_admin',
            companyId: 'ws-user-2',
          };
        }
        if (token === 'master-token') {
          return {
            uid: 'master-1',
            email: 'alan@veylocrm.com',
            displayName: 'Alan',
            emailVerified: true,
            admin: true,
            role: 'master_admin',
          };
        }
        return null;
      },
    });

    return { app, screenshotsDir, executePlanAction };
  }

  it('validates screenshot magic bytes/size, stores isolated screenshots, and enforces ownership', async () => {
    const { app, screenshotsDir } = await buildTestApp();

    // Reject unauthenticated POST
    const unauth = await request(app).post('/api/feedback').send({
      module: 'Deals Pipeline',
      description: 'Button freezes after dragging a deal card.',
    });
    expect(unauth.status).toBe(401);

    // Reject spoofed non-PNG payload claiming image/png MIME
    const badMagic = await request(app)
      .post('/api/feedback')
      .set('Authorization', 'Bearer user-token')
      .send({
        workspaceId: 'ws-user-1',
        module: 'Deals Pipeline',
        description: 'Attempting to upload plain text pretending to be PNG.',
        screenshotDataUrl: `data:image/png;base64,${Buffer.from('not-a-png').toString('base64')}`,
      });
    expect(badMagic.status).toBe(400);

    // Reject cross-workspace submission
    const crossWs = await request(app)
      .post('/api/feedback')
      .set('Authorization', 'Bearer user-token')
      .send({
        workspaceId: 'ws-other-company',
        module: 'Deals Pipeline',
        description: 'Trying to farm a bounty for an unrelated workspace.',
      });
    expect(crossWs.status).toBe(403);

    // Accept valid bug report + PNG screenshot
    const created = await request(app)
      .post('/api/feedback')
      .set('Authorization', 'Bearer user-token')
      .send({
        workspaceId: 'ws-user-1',
        module: 'Deals Pipeline',
        description: 'Moving a deal to Closed Won resets the sidebar scroll offset.',
        screenshotDataUrl: VALID_PNG_DATA_URL,
      });

    expect(created.status).toBe(201);
    expect(created.body.report.userDisplayName).toBe('Alex Rivera');
    expect(created.body.report.status).toBe('under_review');
    expect(created.body.report.hasScreenshot).toBe(true);

    // Verify screenshot file written strictly inside isolated directory
    const storedFiles = await fs.readdir(screenshotsDir);
    expect(storedFiles).toHaveLength(1);
    expect(storedFiles[0]).toMatch(/^fb_.*\.png$/);

    // Unrelated user cannot view the reporter's screenshot
    const otherUserView = await request(app)
      .get(created.body.report.screenshotUrl)
      .set('Authorization', 'Bearer other-user-token');
    expect(otherUserView.status).toBe(403);

    // Reporter can view their own screenshot
    const ownerView = await request(app)
      .get(created.body.report.screenshotUrl)
      .set('Authorization', 'Bearer user-token');
    expect(ownerView.status).toBe(200);
    expect(ownerView.headers['content-type']).toContain('image/png');
  });

  it('gates /api/master/feedback strictly and makes Verify & Gift 30-Day Pass idempotent', async () => {
    const { app, executePlanAction } = await buildTestApp();

    // Non-master callers receive strict 404
    const customerList = await request(app)
      .get('/api/master/feedback')
      .set('Authorization', 'Bearer user-token');
    expect(customerList.status).toBe(404);

    // Submit bug report as customer
    const submitted = await request(app)
      .post('/api/feedback')
      .set('Authorization', 'Bearer user-token')
      .send({
        workspaceId: 'ws-user-1',
        module: 'Quotes & Invoices',
        description: 'Discount decimal rounding fails when switching tax rate to 8.25%.',
      });
    expect(submitted.status).toBe(201);
    const reportId = submitted.body.report.id as string;

    // Verify Master 2FA session
    const twoFa = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-token')
      .send({ fallbackSecret: 'test-master-secret-32-chars-minimum!!' });
    expect(twoFa.status).toBe(200);
    const setCookieHeader = twoFa.headers['set-cookie'];
    const cookie = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
    expect(cookie).toBeTruthy();

    // Master Admin lists unread reports
    const inbox = await request(app)
      .get('/api/master/feedback')
      .set('Authorization', 'Bearer master-token')
      .set('Cookie', cookie);
    expect(inbox.status).toBe(200);
    expect(inbox.body.unreadCount).toBe(1);
    expect(inbox.body.reports).toHaveLength(1);

    // Master Admin 1-click Verify & Gift 30-Day Pass
    const reward = await request(app)
      .post(`/api/master/feedback/${reportId}/action`)
      .set('Authorization', 'Bearer master-token')
      .set('Cookie', cookie)
      .send({
        action: 'verify_and_gift_30d',
        adminReply: 'Thanks Alex! Fixed in this release and gifted 30 extra days.',
      });
    expect(reward.status).toBe(200);
    expect(reward.body.report.status).toBe('verified_gifted');
    expect(reward.body.report.bountyPassDays).toBe(30);
    expect(executePlanAction).toHaveBeenCalledTimes(1);
    expect(executePlanAction).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-user-1',
        payload: expect.objectContaining({
          action: 'add_days',
          durationDays: 30,
          reason: expect.stringContaining('Bug Bounty'),
        }),
      })
    );

    // Second click must return 409 Conflict (never double-gift)
    const duplicateReward = await request(app)
      .post(`/api/master/feedback/${reportId}/action`)
      .set('Authorization', 'Bearer master-token')
      .set('Cookie', cookie)
      .send({ action: 'verify_and_gift_30d' });
    expect(duplicateReward.status).toBe(409);
    expect(executePlanAction).toHaveBeenCalledTimes(1);

    // Customer sees updated status + admin reply
    const userReports = await request(app)
      .get('/api/feedback')
      .set('Authorization', 'Bearer user-token');
    expect(userReports.status).toBe(200);
    expect(userReports.body.reports[0].status).toBe('verified_gifted');
    expect(userReports.body.reports[0].adminReply).toContain('gifted 30 extra days');
  });
});
