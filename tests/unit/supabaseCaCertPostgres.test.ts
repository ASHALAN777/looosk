import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  decodeAndValidateSupabaseCaCert,
  getSanitizedPostgresSummary,
  isSupabasePostgresHost,
  loadPostgresConfigFromEnv,
  PostgresConfigurationError,
  stripSslModeFromConnectionString,
} from '../../src/lib/postgresConfig';
import {
  buildSslOption,
  classifyPostgresError,
  createPgPoolExecutor,
} from '../../src/lib/postgresPool';
import { redactSecretsForLog } from '../../src/lib/sanitization';

function generateSelfSignedCert(dir: string, name: string, cn: string): {
  certPem: string;
  keyPem: string;
  certBase64: string;
} {
  const keyPath = path.join(dir, `${name}.key`);
  const certPath = path.join(dir, `${name}.crt`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-sha256',
      '-days',
      '2',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-subj',
      `/CN=${cn}`,
      '-addext',
      `subjectAltName=DNS:${cn},IP:127.0.0.1`,
      '-addext',
      'basicConstraints=CA:TRUE',
    ],
    { stdio: 'ignore' }
  );
  const certPem = fs.readFileSync(certPath, 'utf8').trim();
  const keyPem = fs.readFileSync(keyPath, 'utf8').trim();
  return {
    certPem,
    keyPem,
    certBase64: Buffer.from(certPem, 'utf8').toString('base64'),
  };
}

describe('SUPABASE_CA_CERT_BASE64 PostgreSQL TLS verification', () => {
  let tmpDir: string;
  let validCa: { certPem: string; keyPem: string; certBase64: string };
  let otherCa: { certPem: string; keyPem: string; certBase64: string };

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veylo-ca-test-'));
    validCa = generateSelfSignedCert(tmpDir, 'valid-ca', 'localhost');
    otherCa = generateSelfSignedCert(tmpDir, 'other-ca', 'localhost');
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recognizes Supabase hostnames accurately', () => {
    expect(isSupabasePostgresHost('aws-0-ap-south-1.pooler.supabase.com')).toBe(true);
    expect(isSupabasePostgresHost('db.abcdefghijklmnop.supabase.co')).toBe(true);
    expect(isSupabasePostgresHost('supabase.com')).toBe(true);
    expect(isSupabasePostgresHost('not-supabase.com.evil.test')).toBe(false);
    expect(isSupabasePostgresHost('localhost')).toBe(false);
    expect(isSupabasePostgresHost('metro.proxy.rlwy.net')).toBe(false);
  });

  it('decodes single and multi-cert Base64 PEM bundles and strips wrapping quotes/whitespace', () => {
    const wrapped = `"${validCa.certBase64.match(/.{1,64}/g)?.join('\n')}"`;
    expect(decodeAndValidateSupabaseCaCert(wrapped)).toBe(validCa.certPem);

    const bundlePem = `${validCa.certPem}\n${otherCa.certPem}`;
    const bundleB64 = Buffer.from(bundlePem, 'utf8').toString('base64');
    expect(decodeAndValidateSupabaseCaCert(bundleB64)).toBe(bundlePem);
  });

  it('enforces ca + rejectUnauthorized: true and prevents DATABASE_URL or PG_SSL_MODE overrides', () => {
    const url =
      'postgresql://postgres.proj:super_secret_pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres' +
      '?sslmode=no-verify&ssl=false&sslrootcert=/tmp/untrusted.pem&sslcert=/tmp/c.pem&sslkey=/tmp/k.pem&sslpassword=leak&uselibpqcompat=true&application_name=veylo';

    const cleaned = stripSslModeFromConnectionString(url);
    expect(cleaned).not.toContain('sslmode=');
    expect(cleaned).not.toContain('uselibpqcompat=');
    expect(cleaned).not.toContain('ssl=');
    expect(cleaned).not.toContain('sslrootcert=');
    expect(cleaned).not.toContain('sslcert=');
    expect(cleaned).not.toContain('sslkey=');
    expect(cleaned).not.toContain('sslpassword=');
    expect(cleaned).toContain('application_name=veylo');

    const cfg = loadPostgresConfigFromEnv({
      DATABASE_URL: url,
      PG_SSL_MODE: 'no-verify',
      SUPABASE_CA_CERT_BASE64: validCa.certBase64,
    });

    expect(cfg.configured).toBe(true);
    expect(cfg.pool.sslMode).toBe('verify-full');
    expect(cfg.sslCaCert).toBe(validCa.certPem);
    expect(buildSslOption(cfg)).toEqual({
      ca: validCa.certPem,
      rejectUnauthorized: true,
    });

    const summary = getSanitizedPostgresSummary(cfg);
    expect(summary.sslCaConfigured).toBe(true);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('BEGIN CERTIFICATE');
    expect(serialized).not.toContain(validCa.certBase64);
    expect(serialized).not.toContain('super_secret_pw');
  });

  it('rejects missing SUPABASE_CA_CERT_BASE64 on Supabase hosts without disabling TLS', () => {
    const supabaseUrl =
      'postgresql://postgres.proj:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=no-verify';

    expect(() =>
      loadPostgresConfigFromEnv({
        DATABASE_URL: supabaseUrl,
        PG_SSL_MODE: 'no-verify',
      })
    ).toThrow(PostgresConfigurationError);

    expect(() =>
      buildSslOption({
        configured: true,
        connectionString: supabaseUrl,
        host: 'aws-0-ap-south-1.pooler.supabase.com',
        port: 5432,
        database: 'postgres',
        user: 'postgres.proj',
        sanitizedUrl: 'postgresql://***@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
        pool: {
          minConnections: 1,
          maxConnections: 5,
          idleTimeoutMs: 30_000,
          connectionTimeoutMs: 5_000,
          statementTimeoutMs: 15_000,
          queryTimeoutMs: 15_000,
          sslMode: 'no-verify',
        },
      })
    ).toThrow(PostgresConfigurationError);
  });

  it('rejects invalid Base64, non-PEM data, and corrupt PEM certificates without leaking inputs', () => {
    const secretMarker = 'TOP_SECRET_INVALID_CERT_MARKER';
    const invalidCases = [
      '',
      '   ',
      `not-base64!!!${secretMarker}`,
      Buffer.from(`plain text ${secretMarker}`, 'utf8').toString('base64'),
      Buffer.from(`-----BEGIN CERTIFICATE-----\ntruncated-${secretMarker}`, 'utf8').toString('base64'),
      Buffer.from(
        `-----BEGIN CERTIFICATE-----\n${Buffer.from(secretMarker).toString('base64')}\n-----END CERTIFICATE-----`,
        'utf8'
      ).toString('base64'),
    ];

    for (const candidate of invalidCases) {
      let caught: unknown = null;
      try {
        decodeAndValidateSupabaseCaCert(candidate);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PostgresConfigurationError);
      const msg = (caught as Error).message;
      expect(msg).not.toContain(secretMarker);
      expect(msg).not.toContain(candidate || '___never___');
      expect(msg).not.toContain('BEGIN CERTIFICATE');
    }
  });

  it('redacts PEM certificates in logs and updates TLS error hints to reference SUPABASE_CA_CERT_BASE64', () => {
    const redacted = redactSecretsForLog(`Loaded cert:\n${validCa.certPem}\ndone`);
    expect(redacted).toContain('[REDACTED_CERTIFICATE]');
    expect(redacted).not.toContain('BEGIN CERTIFICATE');
    expect(redacted).not.toContain(validCa.certPem.split('\n')[1]);

    const classified = classifyPostgresError(
      Object.assign(new Error('self-signed certificate in certificate chain'), {
        code: 'SELF_SIGNED_CERT_IN_CHAIN',
      })
    );
    expect(classified?.code).toBe('POSTGRES_SSL_ERROR');
    expect(classified?.message).toContain('SUPABASE_CA_CERT_BASE64');
    expect(classified?.message).not.toContain('no-verify');
  });

  it('verifies real TLS handshakes through createPgPoolExecutor with matching and mismatched CAs', async () => {
    let handshakeCount = 0;
    const server = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        // PostgreSQL SSLRequest header: length=8, code=80877103 (0x04d2162f)
        if (chunk.length >= 8 && chunk.readInt32BE(0) === 8 && chunk.readInt32BE(4) === 80877103) {
          socket.write('S');
          const tlsSocket = new tls.TLSSocket(socket, {
            isServer: true,
            key: validCa.keyPem,
            cert: validCa.certPem,
          });
          tlsSocket.on('secure', () => {
            handshakeCount += 1;
          });
          // Return a standard PG ErrorResponse so pg finishes cleanly after TLS succeeds
          tlsSocket.on('data', () => {
            const payload = Buffer.concat([
              Buffer.from('SERROR\0', 'utf8'),
              Buffer.from('C28P01\0', 'utf8'),
              Buffer.from('Mauth_reached_over_verified_tls\0', 'utf8'),
              Buffer.from('\0', 'utf8'),
            ]);
            const header = Buffer.alloc(5);
            header.write('E', 0);
            header.writeInt32BE(payload.length + 4, 1);
            tlsSocket.write(Buffer.concat([header, payload]));
            tlsSocket.end();
          });
          tlsSocket.on('error', () => undefined);
        } else {
          socket.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      // 1) Matching CA succeeds TLS handshake even with ?sslmode=no-verify in URL
      const validCfg = loadPostgresConfigFromEnv({
        DATABASE_URL: `postgresql://u:p@localhost:${port}/postgres?sslmode=no-verify&ssl=false`,
        PG_SSL_MODE: 'disable',
        SUPABASE_CA_CERT_BASE64: validCa.certBase64,
      });
      const validExec = createPgPoolExecutor(validCfg);
      try {
        const probe = await validExec.healthCheck(3_000);
        expect(handshakeCount).toBe(1);
        expect(probe.ok).toBe(false);
        expect(probe.error).toContain('auth_reached_over_verified_tls');
      } finally {
        await validExec.drain();
      }

      // 2) Wrong CA is rejected by strict TLS verification (rejectUnauthorized: true)
      const wrongCfg = loadPostgresConfigFromEnv({
        DATABASE_URL: `postgresql://u:p@localhost:${port}/postgres?sslmode=no-verify`,
        PG_SSL_MODE: 'no-verify',
        SUPABASE_CA_CERT_BASE64: otherCa.certBase64,
      });
      const wrongExec = createPgPoolExecutor(wrongCfg);
      try {
        const probe = await wrongExec.healthCheck(3_000);
        expect(probe.ok).toBe(false);
        expect(probe.error?.toLowerCase()).toMatch(/self[- ]signed|unable to verify|certificate/);
      } finally {
        await wrongExec.drain();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps Express alive and returns 503 POSTGRES_CONFIG_ERROR when SUPABASE_CA_CERT_BASE64 is missing or invalid', async () => {
    const prevDbUrl = process.env.DATABASE_URL;
    const prevCa = process.env.SUPABASE_CA_CERT_BASE64;
    const secretPw = 'db_pw_should_never_leak_999';
    try {
      process.env.DATABASE_URL = `postgresql://postgres.proj:${secretPw}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
      delete process.env.SUPABASE_CA_CERT_BASE64;

      const app = await createApp({ enableVite: false, startArchiveScheduler: false });
      const res = await request(app).get('/api/health/database');
      expect(res.status).toBe(503);
      expect(res.body.errorCode).toBe('POSTGRES_CONFIG_ERROR');
      expect(res.body.error).toContain('SUPABASE_CA_CERT_BASE64');
      expect(JSON.stringify(res.body)).not.toContain(secretPw);
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevCa === undefined) delete process.env.SUPABASE_CA_CERT_BASE64;
      else process.env.SUPABASE_CA_CERT_BASE64 = prevCa;
    }
  });
});
