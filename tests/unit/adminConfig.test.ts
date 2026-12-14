import type { User } from 'firebase/auth';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MASTER_ADMIN_HOST,
  SUPER_ADMIN_EMAIL,
  canOperateMasterConsole,
  getMasterAdminHost,
  hasMasterAdminClaim,
  hasMasterAdminQueryOverride,
  isLocalOrPreviewHostname,
  isMasterAdminHostRequest,
  isMasterAdminSession,
} from '../../src/lib/adminConfig';

describe('adminConfig subdomain routing & cryptographic master admin gate', () => {
  it('activates master admin host strictly on configured subdomain or local/preview ?masteradmin=1 override', () => {
    expect(DEFAULT_MASTER_ADMIN_HOST).toBe('masteradmin.veylocrm.com');
    expect(getMasterAdminHost('masteradmin.custom.test:8443')).toBe('masteradmin.custom.test');

    expect(isLocalOrPreviewHostname('localhost')).toBe(true);
    expect(isLocalOrPreviewHostname('127.0.0.1')).toBe(true);
    expect(isLocalOrPreviewHostname('ais-dev-abc.asia-east1.run.app')).toBe(true);
    expect(isLocalOrPreviewHostname('app.veylocrm.com')).toBe(false);

    expect(hasMasterAdminQueryOverride('?masteradmin=1')).toBe(true);
    expect(hasMasterAdminQueryOverride('?foo=bar&masteradmin=1')).toBe(true);
    expect(hasMasterAdminQueryOverride('?masteradmin=0')).toBe(false);

    // Production Master Admin subdomain
    expect(
      isMasterAdminHostRequest({
        hostname: 'masteradmin.veylocrm.com',
        search: '',
      })
    ).toBe(true);

    // Production customer app host NEVER enables master admin even with ?masteradmin=1
    expect(
      isMasterAdminHostRequest({
        hostname: 'app.veylocrm.com',
        search: '?masteradmin=1',
      })
    ).toBe(false);

    // Localhost / Cloud Run preview require ?masteradmin=1 query override
    expect(isMasterAdminHostRequest({ hostname: 'localhost', search: '' })).toBe(false);
    expect(isMasterAdminHostRequest({ hostname: 'localhost', search: '?masteradmin=1' })).toBe(true);
    expect(
      isMasterAdminHostRequest({
        hostname: 'ais-pre-xyz.asia-east1.run.app',
        search: '?masteradmin=1',
      })
    ).toBe(true);
  });

  it('requires verified Firebase Auth custom claim admin === true and rejects admin_staff on Master Console', () => {
    expect(hasMasterAdminClaim(null)).toBe(false);
    expect(hasMasterAdminClaim({})).toBe(false);
    expect(hasMasterAdminClaim({ admin: 'true' })).toBe(false);
    expect(hasMasterAdminClaim({ admin: true })).toBe(true);

    expect(isMasterAdminSession(null, { claims: { admin: true } })).toBe(false);

    // Matching email WITHOUT admin === true claim must fail
    expect(
      isMasterAdminSession(
        { email: SUPER_ADMIN_EMAIL, emailVerified: true } as User,
        { claims: {} }
      )
    ).toBe(false);

    // Unverified user WITH admin === true claim must fail
    expect(
      isMasterAdminSession(
        { email: SUPER_ADMIN_EMAIL, emailVerified: false } as User,
        { claims: { admin: true } }
      )
    ).toBe(false);

    // Verified user WITH admin === true claim succeeds
    expect(
      isMasterAdminSession(
        { email: SUPER_ADMIN_EMAIL, emailVerified: true } as User,
        { claims: { admin: true } }
      )
    ).toBe(true);

    expect(canOperateMasterConsole('master_admin')).toBe(true);
    expect(canOperateMasterConsole('admin_staff')).toBe(false);
    expect(canOperateMasterConsole(null)).toBe(false);
  });
});
