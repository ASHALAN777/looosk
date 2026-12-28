import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  isLocalOrPrivatePostgresHost,
  parseDatabaseUrl,
  stripSslModeFromConnectionString,
} from '../../src/lib/postgresConfig';
import {
  classifyPostgresError,
  PostgresUnavailableError,
} from '../../src/lib/postgresPool';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import { normalizeDateInputValue } from '../../src/utils/formatters';

describe('PostgreSQL SSL auto-detection & connection-string normalization', () => {
  it('defaults local/private hosts to sslMode=disable and external cloud hosts to require', () => {
    expect(isLocalOrPrivatePostgresHost('localhost')).toBe(true);
    expect(isLocalOrPrivatePostgresHost('127.0.0.1')).toBe(true);
    expect(isLocalOrPrivatePostgresHost('pg-eu.example.internal')).toBe(true);
    expect(isLocalOrPrivatePostgresHost('aws-0-ap-south-1.pooler.supabase.com')).toBe(false);
    expect(isLocalOrPrivatePostgresHost('db.abcdef.supabase.co')).toBe(false);
    expect(isLocalOrPrivatePostgresHost('metro.proxy.rlwy.net')).toBe(false);

    expect(parseDatabaseUrl('postgresql://u:p@localhost:5432/veylo').pool.sslMode).toBe('disable');
    expect(
      parseDatabaseUrl('postgresql://postgres.abc:secret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres').pool
        .sslMode
    ).toBe('require');
    expect(
      parseDatabaseUrl('postgresql://postgres:secret@metro.proxy.rlwy.net:12345/railway').pool.sslMode
    ).toBe('require');
  });

  it('honors explicit sslmode query params and PG_SSL_MODE overrides', () => {
    expect(
      parseDatabaseUrl('postgresql://u:p@db.example.com:5432/veylo?sslmode=disable').pool.sslMode
    ).toBe('disable');
    expect(
      parseDatabaseUrl('postgresql://u:p@db.example.com:5432/veylo?sslmode=no-verify').pool.sslMode
    ).toBe('no-verify');
    expect(
      parseDatabaseUrl('postgresql://u:p@db.example.com:5432/veylo', {}, 'no-verify').pool.sslMode
    ).toBe('no-verify');
    expect(
      parseDatabaseUrl('postgresql://u:p@localhost:5432/veylo', {}, 'verify-full').pool.sslMode
    ).toBe('verify-full');
  });

  it('strips conflicting sslmode and uselibpqcompat params before passing URL to pg Pool', () => {
    const cleaned = stripSslModeFromConnectionString(
      'postgresql://u:p@db.example.com:5432/veylo?sslmode=require&uselibpqcompat=true&application_name=veylo'
    );
    expect(cleaned).not.toContain('sslmode=');
    expect(cleaned).not.toContain('uselibpqcompat=');
    expect(cleaned).toContain('application_name=veylo');
  });
});

describe('PostgreSQL error classification & sync API 503 handling', () => {
  it('classifies SSL, schema, auth/db, and transient network errors with actionable codes', () => {
    expect(
      classifyPostgresError(Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))?.code
    ).toBe('POSTGRES_SSL_ERROR');
    expect(
      classifyPostgresError(Object.assign(new Error('relation "sync_workspace_state" does not exist'), { code: '42P01' }))?.code
    ).toBe('POSTGRES_SCHEMA_MISSING');
    expect(
      classifyPostgresError(Object.assign(new Error('password authentication failed for user "postgres"'), { code: '28P01' }))?.code
    ).toBe('POSTGRES_AUTH_OR_DB_ERROR');
    expect(
      classifyPostgresError(Object.assign(new Error('getaddrinfo EAI_AGAIN db.internal'), { code: 'EAI_AGAIN' }))?.code
    ).toBe('POSTGRES_UNAVAILABLE');
  });

  it('returns structured HTTP 503 instead of unexplained HTTP 500 across all 4 sync endpoints', async () => {
    const sslErr = new PostgresUnavailableError('TLS handshake failed.', 'POSTGRES_SSL_ERROR');
    const failingSyncHub = {
      getWorkspaceStatusSummary: async () => {
        throw sslErr;
      },
      listOpenConflicts: async () => {
        throw sslErr;
      },
      listRecordsSince: async () => {
        throw sslErr;
      },
      getRecordByKey: async () => {
        throw sslErr;
      },
      getRecordsByKeys: async () => {
        throw sslErr;
      },
      getLatestWorkspaceSettingsRecord: async () => {
        throw sslErr;
      },
      commitOperation: async () => {
        throw sslErr;
      },
      issueSseTicket: async () => {
        throw sslErr;
      },
    } as unknown as Parameters<typeof createSyncApiRouter>[0]['syncHub'];

    const failingArchive = {
      restoreWorkspaceForCaller: async () => {
        throw Object.assign(new Error('relation "sync_workspace_state" does not exist'), {
          code: '42P01',
        });
      },
    } as unknown as Parameters<typeof createSyncApiRouter>[0]['archiveEngine'];

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub: failingSyncHub,
        sseBroker: {} as Parameters<typeof createSyncApiRouter>[0]['sseBroker'],
        archiveEngine: failingArchive,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async () => ({
          caller: { uid: 'u1', email: 'u1@veylo.test', displayName: 'User 1' },
          idToken: 'tok',
          teamCaller: { uid: 'u1', email: 'u1@veylo.test', role: 'company_admin' },
        }),
        getEffectivePermissions: async () => ({} as never),
      })
    );

    const statusRes = await request(app).get('/api/workspaces/ws_1/sync/status');
    expect(statusRes.status).toBe(503);
    expect(statusRes.body.code).toBe('POSTGRES_SSL_ERROR');

    const restoreRes = await request(app).get('/api/workspaces/ws_1/sync/restore');
    expect(restoreRes.status).toBe(503);
    expect(restoreRes.body.code).toBe('POSTGRES_SCHEMA_MISSING');

    const opRes = await request(app)
      .post('/api/workspaces/ws_1/sync/operations')
      .send({
        operationId: 'op_test_1',
        module: 'contacts',
        recordId: 'c1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'c1', firstName: 'Ada' },
      });
    expect(opRes.status).toBe(503);
    expect(opRes.body.code).toBe('POSTGRES_SSL_ERROR');

    const ticketRes = await request(app).post('/api/workspaces/ws_1/sync/sse-ticket');
    expect(ticketRes.status).toBe(503);
    expect(ticketRes.body.code).toBe('POSTGRES_SSL_ERROR');
  });
});

describe('normalizeDateInputValue', () => {
  it('returns empty string for undefined, null, empty, and invalid values without fabricating dates', () => {
    expect(normalizeDateInputValue(undefined)).toBe('');
    expect(normalizeDateInputValue(null)).toBe('');
    expect(normalizeDateInputValue('')).toBe('');
    expect(normalizeDateInputValue('   ')).toBe('');
    expect(normalizeDateInputValue('undefined')).toBe('');
    expect(normalizeDateInputValue('null')).toBe('');
    expect(normalizeDateInputValue('not-a-date')).toBe('');
    expect(normalizeDateInputValue('2026-02-30')).toBe('');
    expect(normalizeDateInputValue('2026-13-01')).toBe('');
    expect(normalizeDateInputValue(new Date('invalid'))).toBe('');
  });

  it('preserves valid YYYY-MM-DD dates and normalizes valid ISO timestamps', () => {
    expect(normalizeDateInputValue('2026-12-26')).toBe('2026-12-26');
    expect(normalizeDateInputValue('2024-02-29')).toBe('2024-02-29');
    expect(normalizeDateInputValue('2026-12-26T10:30:00.000Z')).toBe('2026-12-26');
    expect(normalizeDateInputValue(new Date('2026-07-04T15:00:00Z'))).toBe('2026-07-04');
  });
});
