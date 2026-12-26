import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createApiErrorHandler,
  createApiRequestLogger,
  sanitizePathForAuditLog,
  type ApiRequestLogEntry,
} from './httpSecurityMiddleware';

test('sanitizePathForAuditLog redacts sensitive query parameters and keeps safe ones', () => {
  const safe = sanitizePathForAuditLog(
    '/api/oauth/callback?code=secret-code&state=csrf123&token=abc&workspaceId=ws-1&page=2'
  );
  assert.ok(safe.includes('code=%5BREDACTED%5D'));
  assert.ok(safe.includes('state=%5BREDACTED%5D'));
  assert.ok(safe.includes('token=%5BREDACTED%5D'));
  assert.ok(safe.includes('workspaceId=ws-1'));
  assert.ok(safe.includes('page=2'));
  assert.ok(!safe.includes('secret-code'));
  assert.ok(!safe.includes('csrf123'));
});

test('createApiRequestLogger captures method, path, status, duration, IP, userId, workspaceId, and redacts bodies', () => {
  const entries: ApiRequestLogEntry[] = [];
  const middleware = createApiRequestLogger({
    logRequestBody: true,
    logResponseBody: true,
    sink: (entry) => entries.push(entry),
  });

  const req = {
    method: 'POST',
    path: '/auth/revoke-all-sessions',
    originalUrl: '/api/auth/revoke-all-sessions?token=supersecret',
    url: '/api/auth/revoke-all-sessions?token=supersecret',
    ip: '203.0.113.10',
    socket: { remoteAddress: '203.0.113.10' },
    headers: {
      'x-workspace-id': 'ws-acme',
      'user-agent': 'Mozilla/5.0 TestAgent',
    },
    body: { password: 'MyPassword123!', token: 'tok_abc', note: 'hello' },
  } as any;

  const res = new EventEmitter() as any;
  res.statusCode = 200;
  res.locals = { authUserId: 'uid-42' };
  res.json = (body: unknown) => body;

  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);

  res.json({ ok: true, apiKey: 'sk-1234567890abcdefghij' });
  res.emit('finish');

  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.event, 'http_request');
  assert.equal(e.method, 'POST');
  assert.equal(e.status, 200);
  assert.equal(e.userId, 'uid-42');
  assert.equal(e.workspaceId, 'ws-acme');
  assert.equal(e.ip, '203.0.113.10');
  assert.equal(e.userAgent, 'Mozilla/5.0 TestAgent');
  assert.ok(typeof e.durationMs === 'number' && e.durationMs >= 0);
  assert.ok(!e.path.includes('supersecret'));
  assert.ok(e.requestBody && !e.requestBody.includes('MyPassword123!'));
  assert.ok(e.requestBody && !e.requestBody.includes('tok_abc'));
  assert.ok(e.requestBody && e.requestBody.includes('[REDACTED]'));
  assert.ok(e.responseBody && !e.responseBody.includes('sk-1234567890abcdefghij'));
});

test('createApiErrorHandler hides stack traces and internal details in production', () => {
  const logged: string[] = [];
  const handler = createApiErrorHandler({
    isProduction: true,
    logger: (msg) => logged.push(msg),
  });

  let statusCode = 0;
  let jsonBody: any = null;
  const req = { method: 'GET', path: '/api/boom', originalUrl: '/api/boom?key=secret' } as any;
  const res = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: any) {
      jsonBody = body;
      return this;
    },
    type() {
      return this;
    },
    send() {
      return this;
    },
  } as any;

  handler(new Error('Database password leak: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def'), req, res, () => {});
  assert.equal(statusCode, 500);
  assert.deepEqual(jsonBody, { error: 'Internal server error.' });
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes('eyJhbGciOiJIUzI1NiJ9'));
});

test('createApiErrorHandler includes redacted detail outside production', () => {
  const handler = createApiErrorHandler({
    isProduction: false,
    logger: () => {},
  });

  let statusCode = 0;
  let jsonBody: any = null;
  const req = { method: 'POST', path: '/api/test', originalUrl: '/api/test' } as any;
  const res = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: any) {
      jsonBody = body;
      return this;
    },
    type() {
      return this;
    },
    send() {
      return this;
    },
  } as any;

  handler(new Error('Boom with Bearer secret-token-value'), req, res, () => {});
  assert.equal(statusCode, 500);
  assert.equal(jsonBody.error, 'Internal server error.');
  assert.ok(typeof jsonBody.detail === 'string' && jsonBody.detail.includes('[REDACTED]'));
  assert.ok(!jsonBody.detail.includes('secret-token-value'));
});
