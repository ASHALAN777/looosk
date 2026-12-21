import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import { createEmailSenderStore } from '../../src/lib/emailSenderStore.ts';
import {
  GOOGLE_CALENDAR_OAUTH_SCOPES,
  createGoogleCalendarBookingStore,
  createGoogleCalendarTokenStore,
  zonedWallClockToUtcMs,
} from '../../src/lib/googleCalendarService.ts';
import type { CreateAppOptions } from '../../server.ts';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm.ts';

function futureIsoDate(daysAhead: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysAhead);
  return d.toISOString().slice(0, 10);
}

function futureWeekdayIsoDate(minDaysAhead = 3): string {
  for (let offset = minDaysAhead; offset < minDaysAhead + 10; offset += 1) {
    const iso = futureIsoDate(offset);
    const day = new Date(`${iso}T12:00:00Z`).getUTCDay();
    if (day >= 1 && day <= 5) return iso;
  }
  return futureIsoDate(minDaysAhead);
}

function makeEmptySnapshot(): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    workspace: {
      name: 'Test Workspace',
      industry: 'Technology',
      currency: 'USD',
      monthlyGoal: 10000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: [],
    },
    contacts: [],
    companies: [],
    deals: [],
    activities: [],
    quotes: [],
    campaigns: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };
}

describe('Phase 5: Native Google Calendar OAuth, FreeBusy, Meet Booking, BYOS Spool Sync & Self-Service Manage', () => {
  it('computes DST-safe zoned wall-clock UTC timestamps across spring-forward and half-hour offsets', () => {
    // 2026-03-08 is US Spring Forward (EST -5 -> EDT -4 at 02:00 local)
    const beforeDst = zonedWallClockToUtcMs('2026-03-07', 10, 0, 'America/New_York')!;
    const afterDst = zonedWallClockToUtcMs('2026-03-09', 10, 0, 'America/New_York')!;
    expect(new Date(beforeDst).toISOString()).toBe('2026-03-07T15:00:00.000Z');
    expect(new Date(afterDst).toISOString()).toBe('2026-03-09T14:00:00.000Z');

    // Asia/Kolkata (+05:30 fixed offset)
    const istMs = zonedWallClockToUtcMs('2026-06-15', 10, 0, 'Asia/Kolkata')!;
    expect(new Date(istMs).toISOString()).toBe('2026-06-15T04:30:00.000Z');
  });

  it('completes OAuth, FreeBusy, Meet polling, email confirmation, BYOS spool recovery, Lead Deal toggle, and self-service reschedule/cancel', async () => {
    const tokenStore = createGoogleCalendarTokenStore({
      useFirestore: false,
      encryptionSecret: 'test-gcal-token-32-chars-minimum-secret!',
    });
    const bookingStore = createGoogleCalendarBookingStore({
      useFirestore: false,
    });
    const emailSenderStore = createEmailSenderStore({
      useFirestore: false,
      encryptionSecret: 'test-email-sender-32-chars-secret-key!!',
    });

    // Configure an SMTP sender in Email Sender Pool and track outbound confirmation emails
    await emailSenderStore.saveSmtpSender({
      workspaceId: 'ws_gcal',
      ownerUid: 'host_uid',
      preset: 'custom',
      host: 'smtp.acme.test',
      port: 587,
      username: 'team@acme.test',
      fromEmail: 'team@acme.test',
      fromName: 'Acme Team',
      label: 'Team SMTP',
      appPassword: 'smtp-app-pass',
      scope: 'workspace',
      isDefault: true,
    });
    const sentEmails: Array<{ to: string; subject: string; text: string }> = [];
    const smtpTransportFactory = () => ({
      verify: async () => true,
      sendMail: async (mail: { to: string; subject: string; text: string }) => {
        sentEmails.push(mail);
        return { messageId: `<msg_${sentEmails.length}@acme.test>` };
      },
      close: () => undefined,
    });

    // Controllable ServerByosBroker (start offline to force pending_spool, then go online!)
    let cloudByosOnline = false;
    let currentSnapshot = makeEmptySnapshot();
    const fakeByosBroker = {
      teamHubAdapter: {
        getPersistenceMode: async () => ({
          mode: cloudByosOnline ? 'cloud_byos_server_brokered' : 'byos_disconnected',
          provider: cloudByosOnline ? 'google-drive' : 'none',
        }),
      },
      mutateBrokeredWorkspaceWithRetry: async (params: {
        workspaceId: string;
        mutate: (snapshot: WorkspaceBackupSnapshot) => { nextSnapshot: WorkspaceBackupSnapshot; result: unknown };
      }) => {
        if (!cloudByosOnline) {
          throw new Error('BYOS storage disconnected');
        }
        const out = params.mutate(structuredClone(currentSnapshot));
        currentSnapshot = out.nextSnapshot;
        return { snapshot: currentSnapshot, result: out.result };
      },
    } as unknown as CreateAppOptions['byosBroker'];

    // Mock Google OAuth + Calendar FreeBusy + Events + Meet polling APIs
    const targetDay = futureWeekdayIsoDate(4);
    const secondDay = futureWeekdayIsoDate(6);
    const busyStartUtc = new Date(zonedWallClockToUtcMs(targetDay, 10, 0, 'UTC')!).toISOString();
    const busyEndUtc = new Date(zonedWallClockToUtcMs(targetDay, 11, 0, 'UTC')!).toISOString();

    let createdEventCounter = 0;
    let meetPollAttempts = 0;
    let simulateImmediateNullMeet = false;
    const calendarApiCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

    const calendarFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      const bodyStr = init?.body ? String(init.body) : '';
      let parsedBody: Record<string, unknown> | undefined;
      if (bodyStr.startsWith('{')) {
        parsedBody = JSON.parse(bodyStr) as Record<string, unknown>;
      }
      calendarApiCalls.push({ url, method, body: parsedBody });

      if (url === 'https://oauth2.googleapis.com/token' && bodyStr.includes('authorization_code')) {
        return new Response(
          JSON.stringify({
            access_token: 'gcal-access-initial',
            refresh_token: 'gcal-refresh-secret',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return new Response(JSON.stringify({ email: 'host@acme.test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/users/me/calendarList')) {
        return new Response(
          JSON.stringify({
            items: [
              { id: 'host@acme.test', summary: 'Alex Host', primary: true, timeZone: 'UTC', accessRole: 'owner' },
              { id: 'sales-demo@group.calendar.google.com', summary: 'Sales Demos', primary: false, timeZone: 'UTC', accessRole: 'writer' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://www.googleapis.com/calendar/v3/freeBusy') {
        return new Response(
          JSON.stringify({
            calendars: {
              'sales-demo@group.calendar.google.com': {
                busy: [{ start: busyStartUtc, end: busyEndUtc }],
              },
              primary: {
                busy: [{ start: busyStartUtc, end: busyEndUtc }],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events?') && method === 'POST') {
        createdEventCounter += 1;
        meetPollAttempts = 0;
        const eventId = `gevt_${createdEventCounter}`;
        return new Response(
          JSON.stringify({
            id: eventId,
            htmlLink: `https://calendar.google.com/calendar/event?eid=${eventId}`,
            conferenceData: simulateImmediateNullMeet
              ? {
                  createRequest: { status: { statusCode: 'pending' } },
                }
              : {
                  entryPoints: [
                    { entryPointType: 'video', uri: `https://meet.google.com/abc-defg-${createdEventCounter}` },
                  ],
                  createRequest: { status: { statusCode: 'success' } },
                },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events/gevt_') && method === 'GET') {
        meetPollAttempts += 1;
        return new Response(
          JSON.stringify({
            id: 'gevt_2',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=gevt_2',
            conferenceData: {
              createRequest: { status: { statusCode: 'pending' } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events/gevt_') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            id: 'gevt_1',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=gevt_1',
            conferenceData: {
              entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-1' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events/gevt_') && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
        return new Response('', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://app.veylocrm.test',
      verifyMasterToken: async (token) =>
        token === 'host-token'
          ? {
              uid: 'host_uid',
              email: 'host@acme.test',
              displayName: 'Alex Host',
              emailVerified: true,
              companyId: 'ws_gcal',
              role: 'company_admin',
            }
          : null,
      checkWorkspaceMember: async (wsId, uid) =>
        wsId === 'ws_gcal' && uid === 'host_uid' ? 'owner' : 'none',
      oauthCredentials: {
        googleClientId: 'gcal-client-id',
        googleClientSecret: 'gcal-client-secret',
      },
      googleCalendarTokenStore: tokenStore,
      googleCalendarBookingStore: bookingStore,
      calendarFetch,
      calendarMeetPollMs: 1,
      emailSenderStore,
      smtpTransportFactory: smtpTransportFactory as unknown as CreateAppOptions['smtpTransportFactory'],
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      byosBroker: fakeByosBroker,
    });

    // 1. Verify Google Calendar OAuth URL & callback flow
    const authRes = await request(app)
      .get('/api/calendar/google/auth-url')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .query({ origin: 'https://app.veylocrm.test' })
      .expect(200);
    const authUrl = new URL(authRes.body.url);
    expect(authUrl.searchParams.get('scope')).toBe(GOOGLE_CALENDAR_OAUTH_SCOPES.join(' '));
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const cookieHeader = authRes.headers['set-cookie']?.[0] || '';
    const state = authUrl.searchParams.get('state') || '';

    const cbRes = await request(app)
      .get('/api/calendar/google/callback')
      .set('Cookie', cookieHeader)
      .query({ code: 'auth-code-gcal', state })
      .expect(200);
    expect(cbRes.text).toContain('VEYLO_OAUTH_SUCCESS');
    expect(cbRes.text).toContain('google-calendar');
    expect(cbRes.text).toContain('host@acme.test');

    // Verify encrypted refresh token persisted with keyVersion and zero plaintext token leakage
    const statusRes = await request(app)
      .get('/api/calendar/google/status')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .expect(200);
    expect(statusRes.body.connection).toMatchObject({
      connected: true,
      status: 'connected',
      email: 'host@acme.test',
    });
    expect(JSON.stringify(statusRes.body)).not.toContain('gcal-refresh-secret');

    // 2. List & switch active calendar
    const listCalRes = await request(app)
      .get('/api/calendar/google/calendars')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .expect(200);
    expect(listCalRes.body.calendars).toHaveLength(2);

    await request(app)
      .post('/api/calendar/google/select')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .send({
        calendarId: 'sales-demo@group.calendar.google.com',
        calendarSummary: 'Sales Demos',
      })
      .expect(200);

    // 3. Create Native Booking Link with Google Meet + Optional Lead Deal Toggle enabled
    const linkRes = await request(app)
      .post('/api/calendar/links')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .send({
        title: 'Discovery Call',
        durationMinutes: 30,
        timezone: 'UTC',
        availableDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        startHour: 9,
        endHour: 12,
        bufferBeforeMinutes: 15,
        bufferAfterMinutes: 15,
        minNoticeMinutes: 30,
        enableMeet: true,
        createLeadDeal: true,
      })
      .expect(201);
    const publicToken = linkRes.body.link.publicToken as string;
    expect(publicToken).toBeTruthy();

    // 4. Query FreeBusy slots -> 10:00..11:00 busy + 15m buffers must exclude 09:45..11:15
    const slotsRes = await request(app)
      .get(`/api/public/scheduler/${encodeURIComponent(publicToken)}/slots`)
      .query({ date: targetDay, timezone: 'UTC' })
      .expect(200);
    const slotLabels = (slotsRes.body.slots as Array<{ startIso: string; endIso: string; label: string }>).map(
      (s) => s.startIso.slice(11, 16)
    );
    expect(slotLabels).toContain('09:00');
    expect(slotLabels).not.toContain('09:30'); // 09:30-10:00 + 15m bufferAfter overlaps 10:00 busy
    expect(slotLabels).not.toContain('10:00');
    expect(slotLabels).not.toContain('10:30');
    expect(slotLabels).not.toContain('11:00'); // 11:00 - 15m bufferBefore overlaps 11:00 busy
    expect(slotLabels).toContain('11:30');

    const chosenSlot = (slotsRes.body.slots as Array<{ startIso: string; endIso: string }>).find((s) =>
      s.startIso.includes('T09:00')
    )!;

    // 5. Book slot while Cloud BYOS is OFFLINE -> calendar succeeds + email sent + crmSyncState is pending_spool
    const bookRes = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(publicToken)}/book`)
      .set('Idempotency-Key', 'idem_booking_001')
      .send({
        startIso: chosenSlot.startIso,
        endIso: chosenSlot.endIso,
        timezone: 'UTC',
        guestName: 'Priya Menon',
        guestEmail: 'priya@buyer.io',
        guestCompany: 'Buyer Labs',
        guestNotes: 'Interested in annual team rollout',
      })
      .expect(201);

    const booking1 = bookRes.body.booking;
    const manageUrl = bookRes.body.manageUrl as string;
    const manageToken = manageUrl.split('/booking/manage/')[1];
    expect(booking1.meetStatus).toBe('verified');
    expect(booking1.meetUri).toBe('https://meet.google.com/abc-defg-1');
    expect(booking1.emailStatus).toBe('sent');
    expect(booking1.crmSyncState).toBe('pending_spool');
    expect(sentEmails.length).toBeGreaterThanOrEqual(1);
    expect(sentEmails[0].text).toContain('https://meet.google.com/abc-defg-1');
    expect(sentEmails[0].text).toContain(manageUrl);

    // Same Idempotency-Key returns same booking cleanly without creating a second Calendar event
    const replayBook = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(publicToken)}/book`)
      .set('Idempotency-Key', 'idem_booking_001')
      .send({
        startIso: chosenSlot.startIso,
        endIso: chosenSlot.endIso,
        timezone: 'UTC',
        guestName: 'Priya Menon',
        guestEmail: 'priya@buyer.io',
      })
      .expect(200);
    expect(replayBook.body.booking.id).toBe(booking1.id);
    expect(createdEventCounter).toBe(1);

    // Double-book same slot with different guest & key -> 409 CONFLICT
    await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(publicToken)}/book`)
      .set('Idempotency-Key', 'idem_booking_conflict')
      .send({
        startIso: chosenSlot.startIso,
        endIso: chosenSlot.endIso,
        timezone: 'UTC',
        guestName: 'Other Guest',
        guestEmail: 'other@buyer.io',
      })
      .expect(409);

    // 6. Bring Cloud BYOS online -> retry-sync promotes booking to verified_byos & saves Contact + Activity + Lead Deal
    cloudByosOnline = true;
    const syncedRes = await request(app)
      .post(`/api/calendar/bookings/${encodeURIComponent(booking1.id)}/retry-sync`)
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .send({})
      .expect(200);
    expect(syncedRes.body.booking.crmSyncState).toBe('verified_byos');
    expect(syncedRes.body.booking.linkedContactId).toBeTruthy();
    expect(syncedRes.body.booking.linkedActivityId).toBeTruthy();
    expect(syncedRes.body.booking.linkedDealId).toBeTruthy();
    expect(currentSnapshot.contacts).toHaveLength(1);
    expect(currentSnapshot.activities).toHaveLength(1);
    expect(currentSnapshot.deals).toHaveLength(1);

    // 7. Signed guest self-service reschedule -> updates Google Event & CRM Activity
    const slotsDay2 = await request(app)
      .get(`/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/slots`)
      .query({ date: secondDay, timezone: 'UTC' })
      .expect(200);
    const newSlot = slotsDay2.body.slots[0];

    const reschedRes = await request(app)
      .post(`/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/reschedule`)
      .send({
        startIso: newSlot.startIso,
        endIso: newSlot.endIso,
        timezone: 'UTC',
      })
      .expect(200);
    expect(reschedRes.body.booking.status).toBe('rescheduled');
    expect(currentSnapshot.activities[0].dueDate).toBe(secondDay);

    // 8. When Google Meet provisioning stays pending across polls, NEVER invent a fake Meet URI
    simulateImmediateNullMeet = true;
    const slotNext = slotsDay2.body.slots[slotsDay2.body.slots.length - 1];
    const pendingMeetRes = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(publicToken)}/book`)
      .set('Idempotency-Key', 'idem_pending_meet')
      .send({
        startIso: slotNext.startIso,
        endIso: slotNext.endIso,
        timezone: 'UTC',
        guestName: 'Rohan Das',
        guestEmail: 'rohan@buyer.io',
      })
      .expect(201);
    expect(meetPollAttempts).toBe(3);
    expect(pendingMeetRes.body.booking.meetStatus).toBe('pending');
    expect(pendingMeetRes.body.booking.meetUri).toBeNull();
    expect(pendingMeetRes.body.booking.crmSyncState).toBe('verified_byos');

    // 9. Signed guest self-service cancel -> deletes Google event & marks CRM activity Completed/Cancelled
    const cancelRes = await request(app)
      .post(`/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/cancel`)
      .send({ reason: 'Schedule shifted to next week' })
      .expect(200);
    expect(cancelRes.body.status).toBe('cancelled');
    expect(
      currentSnapshot.activities.find(
        (a) => a.id === booking1.linkedActivityId || a.clientRequestId === `booking_${booking1.id}`
      )?.outcome
    ).toBe('Cancelled');

    // 10. Disconnect revokes token & clears stored credentials
    await request(app)
      .post('/api/calendar/google/disconnect')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .send({})
      .expect(200);
    const afterDisconnect = await request(app)
      .get('/api/calendar/google/status')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_gcal')
      .expect(200);
    expect(afterDisconnect.body.connection.connected).toBe(false);
    expect(calendarApiCalls.some((c) => c.url.includes('oauth2.googleapis.com/revoke'))).toBe(true);
  });

  it('saves Contact + Activity without creating a Deal when createLeadDeal is false and reports skipped_no_sender honestly', async () => {
    const tokenStore = createGoogleCalendarTokenStore({
      useFirestore: false,
      encryptionSecret: 'test-gcal-token-32-chars-minimum-secret!',
    });
    const bookingStore = createGoogleCalendarBookingStore({
      useFirestore: false,
    });
    const emailSenderStore = createEmailSenderStore({
      useFirestore: false,
      encryptionSecret: 'test-email-sender-32-chars-secret-key!!',
    });

    // Seed stored token directly
    await tokenStore.saveToken({
      workspaceId: 'ws_nodeal',
      uid: 'host_uid',
      email: 'host@nodeal.test',
      refreshToken: 'refresh-tok-nodeal',
      selectedCalendarId: 'primary',
      selectedCalendarSummary: 'Primary',
      grantedScopes: [...GOOGLE_CALENDAR_OAUTH_SCOPES],
    });

    let currentSnapshot = makeEmptySnapshot();
    const fakeByosBroker = {
      teamHubAdapter: {
        getPersistenceMode: async () => ({
          mode: 'cloud_byos_server_brokered',
          provider: 'google-drive',
        }),
      },
      mutateBrokeredWorkspaceWithRetry: async (params: {
        workspaceId: string;
        mutate: (snapshot: WorkspaceBackupSnapshot) => { nextSnapshot: WorkspaceBackupSnapshot; result: unknown };
      }) => {
        const out = params.mutate(structuredClone(currentSnapshot));
        currentSnapshot = out.nextSnapshot;
        return { snapshot: currentSnapshot, result: out.result };
      },
    } as unknown as CreateAppOptions['byosBroker'];

    const targetDay = futureWeekdayIsoDate(5);
    const calendarFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(
          JSON.stringify({ access_token: 'gcal-access-2', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://www.googleapis.com/calendar/v3/freeBusy') {
        return new Response(
          JSON.stringify({ calendars: { primary: { busy: [] } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/events?') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'gevt_nodeal_1',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=gevt_nodeal_1',
            conferenceData: {
              entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/xyz-uvwx-123' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://app.veylocrm.test',
      verifyMasterToken: async (token) =>
        token === 'host-token'
          ? {
              uid: 'host_uid',
              email: 'host@nodeal.test',
              displayName: 'Host NoDeal',
              emailVerified: true,
              companyId: 'ws_nodeal',
              role: 'company_admin',
            }
          : null,
      checkWorkspaceMember: async (wsId, uid) =>
        wsId === 'ws_nodeal' && uid === 'host_uid' ? 'owner' : 'none',
      oauthCredentials: {
        googleClientId: 'gcal-client-id',
        googleClientSecret: 'gcal-client-secret',
      },
      googleCalendarTokenStore: tokenStore,
      googleCalendarBookingStore: bookingStore,
      calendarFetch,
      calendarMeetPollMs: 1,
      emailSenderStore,
      byosBroker: fakeByosBroker,
    });

    const linkRes = await request(app)
      .post('/api/calendar/links')
      .set('Authorization', 'Bearer host-token')
      .set('X-Workspace-Id', 'ws_nodeal')
      .send({
        title: 'Support Check-In',
        durationMinutes: 30,
        timezone: 'UTC',
        availableDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        startHour: 9,
        endHour: 12,
        enableMeet: true,
        createLeadDeal: false,
      })
      .expect(201);

    const publicToken = linkRes.body.link.publicToken as string;
    const slotsRes = await request(app)
      .get(`/api/public/scheduler/${encodeURIComponent(publicToken)}/slots`)
      .query({ date: targetDay, timezone: 'UTC' })
      .expect(200);
    const chosenSlot = slotsRes.body.slots[0];

    const bookRes = await request(app)
      .post(`/api/public/scheduler/${encodeURIComponent(publicToken)}/book`)
      .set('Idempotency-Key', 'idem_nodeal_001')
      .send({
        startIso: chosenSlot.startIso,
        endIso: chosenSlot.endIso,
        timezone: 'UTC',
        guestName: 'Meera Nair',
        guestEmail: 'meera@customer.io',
      })
      .expect(201);

    expect(bookRes.body.booking.crmSyncState).toBe('verified_byos');
    expect(bookRes.body.booking.linkedContactId).toBeTruthy();
    expect(bookRes.body.booking.linkedActivityId).toBeTruthy();
    expect(bookRes.body.booking.linkedDealId).toBeNull();
    expect(bookRes.body.booking.emailStatus).toBe('skipped_no_sender');
    expect(currentSnapshot.contacts).toHaveLength(1);
    expect(currentSnapshot.activities).toHaveLength(1);
    expect(currentSnapshot.deals).toHaveLength(0);
  });
});

