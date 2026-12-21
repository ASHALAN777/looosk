import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import { createTallyConfigStore } from '../../src/lib/tallySupport.ts';
import { generateTotpCode } from '../../src/lib/totp.ts';

describe('Master Admin Tally Runtime Config Override & Env Fallback', () => {
  it('enforces Master Admin + 2FA auth, validates HTTPS URLs, and updates GET /api/runtime-config dynamically without rebuilding', async () => {
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const tallyConfigStore = createTallyConfigStore({ useFirestore: false, storeFilePath: null });

    const app = await createApp({
      enableVite: false,
      masterTotpSecret: totpSecret,
      tallyConfigStore,
      tallyConfig: {
        supportFormUrl: 'https://tally.so/embed/envDefault1?alignLeft=1',
        contactFormUrl: 'https://tally.so/embed/envContact1',
        webhookSecret: 'tally-secret-value-never-leaked',
        appVersion: '3.2.0',
      },
      verifyMasterToken: async (token) => {
        if (token === 'master-token') {
          return {
            uid: 'master_uid',
            email: 'alanricky111@gmail.com',
            emailVerified: true,
            admin: true,
          };
        }
        return {
          uid: 'staff_uid',
          email: 'staff@company.com',
          emailVerified: true,
          admin: false,
          role: 'company_staff',
        };
      },
    });

    // 1. Default env values are served initially
    const initial = await request(app).get('/api/runtime-config').expect(200);
    expect(initial.body.tallySupportFormUrl).toBe('https://tally.so/embed/envDefault1?alignLeft=1');
    expect(initial.body.tallyContactFormUrl).toBe('https://tally.so/embed/envContact1');
    expect(initial.body.nameFieldKey).toBe('customer_name');
    expect(initial.body.emailFieldKey).toBe('customer_email');
    expect(initial.body.configSource).toBe('env');
    expect(JSON.stringify(initial.body)).not.toContain('tally-secret-value-never-leaked');

    // 2. Non-master caller gets 404 on Master Tally endpoint
    await request(app)
      .put('/api/master/tally-config')
      .set('Authorization', 'Bearer staff-token')
      .send({ tallySupportFormUrl: 'https://tally.so/embed/hijacked' })
      .expect(404);

    // 3. Master Admin authenticates with 2FA
    const auth2fa = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-token')
      .send({ totpCode: generateTotpCode(totpSecret) })
      .expect(200);
    const cookie = auth2fa.headers['set-cookie']?.[0] || '';

    // 4. Rejects non-HTTPS or javascript: Tally URLs
    await request(app)
      .put('/api/master/tally-config')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-token')
      .send({ tallySupportFormUrl: 'http://tally.so/embed/insecure' })
      .expect(400);

    // 5. Saves valid Master Admin runtime override -> takes effect immediately
    const saved = await request(app)
      .put('/api/master/tally-config')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-token')
      .send({
        tallySupportFormUrl: 'https://tally.so/r/overrideLive99?hideTitle=1',
        tallyContactFormUrl: 'https://tally.so/r/contactLive99',
        nameFieldKey: 'full_name',
        emailFieldKey: 'work_email',
        embedHeightPx: 620,
      })
      .expect(200);

    expect(saved.body.resolved).toMatchObject({
      tallySupportFormUrl: 'https://tally.so/r/overrideLive99?hideTitle=1',
      tallyContactFormUrl: 'https://tally.so/r/contactLive99',
      nameFieldKey: 'full_name',
      emailFieldKey: 'work_email',
      embedHeightPx: 620,
      configSource: 'admin_override',
    });

    const afterOverride = await request(app).get('/api/runtime-config').expect(200);
    expect(afterOverride.body.tallySupportFormUrl).toBe(
      'https://tally.so/r/overrideLive99?hideTitle=1'
    );
    expect(afterOverride.body.nameFieldKey).toBe('full_name');
    expect(afterOverride.body.emailFieldKey).toBe('work_email');
    expect(afterOverride.body.embedHeightPx).toBe(620);
    expect(afterOverride.body.configSource).toBe('admin_override');

    // 6. Clearing override restores Env defaults
    await request(app)
      .put('/api/master/tally-config')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-token')
      .send({ resetToEnvDefaults: true })
      .expect(200);

    const afterReset = await request(app).get('/api/runtime-config').expect(200);
    expect(afterReset.body.tallySupportFormUrl).toBe('https://tally.so/embed/envDefault1?alignLeft=1');
    expect(afterReset.body.configSource).toBe('env');
  });
});
