import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  ByosExclusiveConflictError,
  createByosWorkspaceCoordinator,
} from '../../src/lib/byosExclusivity';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens';
import {
  createGoogleCalendarBookingStore,
  createGoogleCalendarTokenStore,
} from '../../src/lib/googleCalendarService';
import { createMicrosoftCalendarTokenStore } from '../../src/lib/microsoftCalendarService';
import type { BillingPersistenceStore, BillingWorkspaceRecord } from '../../src/lib/dodoBilling';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-owner': {
    uid: 'ws_byos',
    email: 'owner@acme.test',
    emailVerified: true,
    companyId: 'ws_byos',
    role: 'company_admin',
  },
  'tok-staff': {
    uid: 'staff_1',
    email: 'staff@acme.test',
    emailVerified: true,
    companyId: 'ws_byos',
    role: 'company_staff',
  },
};

function makeBillingHarness() {
  const ws: BillingWorkspaceRecord = {
    id: 'ws_byos',
    ownerId: 'ws_byos',
    name: 'Acme BYOS',
    plan: 'team',
    licenseStatus: 'active',
    baseSeats: 5,
    extraSeats: 0,
    licenseExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    activatedAt: new Date(),
    lastPaymentId: 'pay_1',
    suspended: false,
  };
  const store: BillingPersistenceStore = {
    async verifyWorkspaceAdmin() {
      return { workspace: ws };
    },
    async getWorkspaceSeatUsage() {
      return { workspace: ws, activeStaffCount: 1, pendingInvitesCount: 0 };
    },
    async redeemLicenseKey() {
      throw new Error('unused');
    },
    async createStaffInvite() {
      throw new Error('unused');
    },
    async redeemStaffInvite() {
      throw new Error('unused');
    },
    async refundWorkspacePlan() {
      throw new Error('unused');
    },
    async processDodoWebhook() {
      return { duplicate: false, workspaceId: 'ws_byos', aiHandled: false };
    },
  };
  return store;
}

describe('Exclusive Active BYOS Provider & Independent Microsoft/Google Calendar APIs', () => {
  it('enforces strictly one active BYOS provider, blocks Staff writes, and requires disconnect before switching', async () => {
    const tokenStore = createGoogleByosTokenStore({
      useFirestore: false,
      encryptionSecret: 'test-byos-exclusivity-secret-32-chars!',
    });
    const byosCoordinator = createByosWorkspaceCoordinator({
      tokenStore,
      useFirestore: false,
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (token) => CALLERS[token] ?? null,
      firestoreApi: {
        verifyToken: async (token) => CALLERS[token] ?? null,
        isWorkspacePassActive: async () => true,
      },
      checkWorkspaceMember: async (_ws, uid) =>
        uid === 'ws_byos' ? 'owner' : uid === 'staff_1' ? 'active' : 'none',
      billingStore: makeBillingHarness(),
      googleByosTokenStore: tokenStore,
      byosCoordinator,
      oauthCredentials: {
        googleClientId: 'goog-client-id',
        googleClientSecret: 'goog-client-secret',
        microsoftClientId: 'ms-client-id',
        microsoftClientSecret: 'ms-client-secret',
        dropboxClientId: 'dbx-client-id',
        dropboxClientSecret: 'dbx-client-secret',
      },
    });

    // Staff cannot activate BYOS storage
    const staffConnectRes = await request(app)
      .post('/api/byos/local-folder/connect')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_byos')
      .send({ deviceLabel: 'Laptop' });
    expect(staffConnectRes.status).toBe(403);

    // Owner activates Local Folder
    const localConnectRes = await request(app)
      .post('/api/byos/local-folder/connect')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos')
      .send({ deviceLabel: 'Workstation' });
    expect(localConnectRes.status).toBe(200);
    expect(localConnectRes.body.activeProvider).toBe('local-folder');

    // Attempting to start Google Drive OAuth while Local Folder is active must return 409 conflict
    const blockedGoogleRes = await request(app)
      .get('/api/byos/google/auth-url?workspaceId=ws_byos')
      .set('Authorization', 'Bearer tok-owner');
    expect(blockedGoogleRes.status).toBe(409);
    expect(blockedGoogleRes.body.code).toBe('BYOS_PROVIDER_ALREADY_ACTIVE');
    expect(blockedGoogleRes.body.activeProvider).toBe('local-folder');

    // Attempting to connect discontinued OneDrive must return 410 ByosProviderDiscontinuedError
    await expect(
      byosCoordinator.commitConnection('ws_byos', 'onedrive', { email: 'user@ms.test' })
    ).rejects.toMatchObject({ status: 410, code: 'BYOS_PROVIDER_DISCONTINUED' });

    // Coordinator also prevents concurrent overwrite from another supported provider
    await expect(
      byosCoordinator.commitConnection('ws_byos', 'dropbox', { email: 'user@dbx.test' })
    ).rejects.toBeInstanceOf(ByosExclusiveConflictError);

    // Status endpoint reports strictly one active provider
    const statusBefore = await request(app)
      .get('/api/byos/ws_byos/status')
      .set('Authorization', 'Bearer tok-owner');
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.activeProvider).toBe('local-folder');

    // Explicit disconnect frees the active slot
    const disconnectRes = await request(app)
      .post('/api/byos/local-folder/disconnect')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos')
      .send({});
    expect(disconnectRes.status).toBe(200);
    expect(disconnectRes.body.activeProvider).toBe('none');

    // Now Google Drive OAuth auth-url succeeds cleanly
    const allowedGoogleRes = await request(app)
      .get('/api/byos/google/auth-url?workspaceId=ws_byos')
      .set('Authorization', 'Bearer tok-owner');
    expect(allowedGoogleRes.status).toBe(200);
    expect(String(allowedGoogleRes.body.url)).toContain('accounts.google.com');
  });

  it('keeps Microsoft Calendar isolated from email/OneDrive and gates Google Meet by calendar hangoutsMeet capability', async () => {
    const tokenStore = createGoogleByosTokenStore({
      useFirestore: false,
      encryptionSecret: 'test-byos-exclusivity-secret-32-chars!',
    });
    const byosCoordinator = createByosWorkspaceCoordinator({ tokenStore, useFirestore: false });
    const gcalTokens = createGoogleCalendarTokenStore({
      useFirestore: false,
      encryptionSecret: 'test-gcal-token-32-chars-minimum-secret!',
    });
    const gcalBookings = createGoogleCalendarBookingStore({ useFirestore: false });
    const msCalTokens = createMicrosoftCalendarTokenStore({
      useFirestore: false,
    });

    const createdEvents: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const calendarFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = init?.body ? String(init.body) : '';
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        return new Response(
          JSON.stringify({
            access_token: 'ms-cal-access-1',
            refresh_token: 'ms-cal-refresh-1',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://graph.microsoft.com/v1.0/me') {
        return new Response(JSON.stringify({ mail: 'owner@contoso.test', userPrincipalName: 'owner@contoso.test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/calendars')) {
        return new Response(
          JSON.stringify({
            value: [
              { id: 'ms_primary', name: 'Work Calendar', isDefaultCalendar: true, canEdit: true },
              { id: 'ms_team', name: 'Sales Reviews', isDefaultCalendar: false, canEdit: true },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('calendarList')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'primary',
                summary: 'Primary Meet Calendar',
                primary: true,
                accessRole: 'owner',
                conferenceProperties: { allowedConferenceSolutionTypes: ['hangoutsMeet'] },
              },
              {
                id: 'no_meet_cal',
                summary: 'External Consumer Calendar',
                primary: false,
                accessRole: 'writer',
                conferenceProperties: { allowedConferenceSolutionTypes: [] },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/freeBusy')) {
        return new Response(
          JSON.stringify({
            calendars: {
              primary: { busy: [] },
              no_meet_cal: { busy: [] },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events')) {
        const parsed = bodyStr.startsWith('{') ? (JSON.parse(bodyStr) as Record<string, unknown>) : undefined;
        createdEvents.push({ url, body: parsed });
        return new Response(
          JSON.stringify({
            id: `evt_${createdEvents.length}`,
            status: 'confirmed',
            htmlLink: 'https://calendar.google.com/event?eid=test',
            conferenceData: parsed?.conferenceData
              ? {
                  createRequest: { status: { statusCode: 'success' } },
                  entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }],
                }
              : undefined,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (token) => CALLERS[token] ?? null,
      firestoreApi: {
        verifyToken: async (token) => CALLERS[token] ?? null,
        isWorkspacePassActive: async () => true,
      },
      checkWorkspaceMember: async (_ws, uid) => (uid === 'ws_byos' ? 'owner' : 'none'),
      billingStore: makeBillingHarness(),
      googleByosTokenStore: tokenStore,
      byosCoordinator,
      googleCalendarTokenStore: gcalTokens,
      googleCalendarBookingStore: gcalBookings,
      microsoftCalendarTokenStore: msCalTokens,
      calendarFetch,
      oauthCredentials: {
        googleClientId: 'goog-id',
        googleClientSecret: 'goog-sec',
        microsoftClientId: 'ms-id',
        microsoftClientSecret: 'ms-sec',
      },
    });

    // 1. Microsoft Calendar Auth URL contains Calendars scopes ONLY (no Mail.Send or Files.ReadWrite)
    const msAuthRes = await request(app)
      .get('/api/calendar/microsoft/auth-url')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos');
    expect(msAuthRes.status).toBe(200);
    const msAuthUrl = String(msAuthRes.body.url);
    expect(msAuthUrl).toContain('Calendars.ReadWrite');
    expect(msAuthUrl).not.toContain('Mail.Send');
    expect(msAuthUrl).not.toContain('Files.ReadWrite');

    const msState = new URL(msAuthUrl).searchParams.get('state')!;
    const msCookies = msAuthRes.headers['set-cookie'];
    const cbRes = await request(app)
      .get(`/api/calendar/microsoft/callback?code=ms_code_1&state=${encodeURIComponent(msState)}`)
      .set('Cookie', msCookies);
    expect(cbRes.status).toBe(200);

    // Selecting Microsoft Calendar does not activate OneDrive BYOS
    const msListRes = await request(app)
      .get('/api/calendar/microsoft/calendars')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos');
    expect(msListRes.status).toBe(200);
    expect(msListRes.body.calendars).toHaveLength(2);

    const byosAfterMsCal = await request(app)
      .get('/api/byos/ws_byos/status')
      .set('Authorization', 'Bearer tok-owner');
    expect(byosAfterMsCal.body.activeProvider).toBeNull();

    // 2. Google Calendar capability gating for Meet vs No-Meet calendars
    await gcalTokens.saveToken({
      workspaceId: 'ws_byos',
      uid: 'ws_byos',
      email: 'owner@acme.test',
      refreshToken: 'gcal-refresh-test',
      accessToken: 'gcal-access-test',
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      selectedCalendarId: 'no_meet_cal',
      selectedCalendarSummary: 'External Consumer Calendar',
    });

    const gcalListRes = await request(app)
      .get('/api/calendar/google/calendars')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos');
    expect(gcalListRes.status).toBe(200);
    expect(gcalListRes.body.calendars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'primary', supportsMeet: true }),
        expect.objectContaining({ id: 'no_meet_cal', supportsMeet: false }),
      ])
    );

    // Pick a future weekday date deterministically
    const futureWeekday = (() => {
      for (let i = 3; i < 12; i += 1) {
        const d = new Date(Date.now() + i * 86_400_000);
        const day = d.getUTCDay();
        if (day >= 1 && day <= 5) return d.toISOString().slice(0, 10);
      }
      return new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    })();

    // Booking on a calendar WITHOUT hangoutsMeet strips conferenceData cleanly
    const noMeetLinkRes = await request(app)
      .post('/api/calendar/links')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos')
      .send({
        title: 'Intro Sync',
        durationMinutes: 30,
        timezone: 'UTC',
        availableDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        startHour: 9,
        endHour: 12,
        enableMeet: true,
        calendarId: 'no_meet_cal',
      })
      .expect(201);

    const noMeetSlotsRes = await request(app)
      .get(`/api/public/scheduler/${encodeURIComponent(noMeetLinkRes.body.link.publicToken)}/slots`)
      .query({ date: futureWeekday, timezone: 'UTC' })
      .expect(200);
    const noMeetSlot = noMeetSlotsRes.body.slots[0];

    const noMeetBookRes = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(noMeetLinkRes.body.link.publicToken)}/book`)
      .send({
        startIso: noMeetSlot.startIso,
        endIso: noMeetSlot.endIso,
        timezone: 'UTC',
        guestName: 'Alex Client',
        guestEmail: 'guest@client.test',
      })
      .expect(201);
    expect(createdEvents[0].body?.conferenceData).toBeUndefined();
    expect(noMeetBookRes.body.booking.meetUri).toBeNull();

    // Switching to hangoutsMeet-capable calendar enables conferenceData with deterministic requestId
    await gcalTokens.updateMetadata({
      workspaceId: 'ws_byos',
      uid: 'ws_byos',
      selectedCalendarId: 'primary',
      selectedCalendarSummary: 'Primary Meet Calendar',
    });

    const meetLinkRes = await request(app)
      .post('/api/calendar/links')
      .set('Authorization', 'Bearer tok-owner')
      .set('x-workspace-id', 'ws_byos')
      .send({
        title: 'Demo Call',
        durationMinutes: 30,
        timezone: 'UTC',
        availableDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        startHour: 9,
        endHour: 12,
        enableMeet: true,
        calendarId: 'primary',
      })
      .expect(201);

    const meetSlotsRes = await request(app)
      .get(`/api/public/scheduler/${encodeURIComponent(meetLinkRes.body.link.publicToken)}/slots`)
      .query({ date: futureWeekday, timezone: 'UTC' })
      .expect(200);
    const meetSlot = meetSlotsRes.body.slots[0];

    const meetBookRes = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(meetLinkRes.body.link.publicToken)}/book`)
      .send({
        startIso: meetSlot.startIso,
        endIso: meetSlot.endIso,
        timezone: 'UTC',
        guestName: 'Sam Client',
        guestEmail: 'sam@client.test',
      })
      .expect(201);
    expect(createdEvents[1].body?.conferenceData).toBeTruthy();
    expect(meetBookRes.body.booking.meetUri).toBe('https://meet.google.com/abc-defg-hij');
  });
});
