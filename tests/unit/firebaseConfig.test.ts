import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { resolveFirebaseAdminCredentialConfig } from '../../src/lib/firebaseAdmin';
import {
  getFirebaseClientConfig,
  hasRequiredFirebaseClientConfig,
} from '../../src/lib/firebaseClientConfig';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  getFirebaseServerConfig,
} from '../../src/lib/firebaseServerConfig';

describe('Environment-based Firebase configuration', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('loads Firebase server configuration strictly from environment variables and ignores firebase-applet-config.json', () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-fb-env-only-'));
    tempDirs.push(cfgDir);

    fs.writeFileSync(
      path.join(cfgDir, 'firebase-applet-config.json'),
      JSON.stringify({
        projectId: 'ignored-file-project',
        apiKey: 'ignored-file-key',
        firestoreDatabaseId: 'ignored-db',
      }),
      'utf8'
    );

    const cfg = getFirebaseServerConfig({
      FIREBASE_PROJECT_ID: 'prod-kestrel-crm',
      FIREBASE_API_KEY: 'dummy-test-web-key',
      FIREBASE_APP_ID: '1:999:web:abc',
      FIRESTORE_DATABASE_ID: '(default)',
    });

    expect(cfg.projectId).toBe('prod-kestrel-crm');
    expect(cfg.apiKey).toBe('dummy-test-web-key');
    expect(cfg.appId).toBe('1:999:web:abc');
    expect(cfg.authDomain).toBe('prod-kestrel-crm.firebaseapp.com');
    expect(cfg.storageBucket).toBe('prod-kestrel-crm.firebasestorage.app');
    expect(cfg.firestoreDatabaseId).toBe('(default)');

    const emptyCfg = getFirebaseServerConfig({});
    expect(emptyCfg.projectId).toBe('');
    expect(emptyCfg.apiKey).toBe('');
    expect(emptyCfg.firestoreDatabaseId).toBe(DEFAULT_FIRESTORE_DATABASE_ID);
  });

  it('resolves Firebase client config strictly from VITE_FIREBASE_* environment variables', () => {
    const missingCfg = getFirebaseClientConfig({});
    expect(hasRequiredFirebaseClientConfig(missingCfg)).toBe(false);

    const validCfg = getFirebaseClientConfig({
      VITE_FIREBASE_API_KEY: 'dummy-client-key',
      VITE_FIREBASE_AUTH_DOMAIN: 'kestrel-demo.firebaseapp.com',
      VITE_FIREBASE_PROJECT_ID: 'kestrel-demo',
      VITE_FIREBASE_STORAGE_BUCKET: 'kestrel-demo.firebasestorage.app',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '123456789',
      VITE_FIREBASE_APP_ID: '1:123456789:web:abcdef',
      VITE_FIREBASE_MEASUREMENT_ID: 'G-TEST123',
      VITE_FIREBASE_DATABASE_ID: 'crm-db',
    });

    expect(hasRequiredFirebaseClientConfig(validCfg)).toBe(true);
    expect(validCfg.apiKey).toBe('dummy-client-key');
    expect(validCfg.projectId).toBe('kestrel-demo');
    expect(validCfg.measurementId).toBe('G-TEST123');
    expect(validCfg.firestoreDatabaseId).toBe('crm-db');
  });

  it('resolves Firebase Admin service account env vars with \\n unescaping and ADC fallback', () => {
    const withServiceAccount = resolveFirebaseAdminCredentialConfig({
      FIREBASE_PROJECT_ID: 'kestrel-prod',
      FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk@kestrel-prod.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: '"-----BEGIN PRIVATE KEY-----\\nLINE1\\nLINE2\\n-----END PRIVATE KEY-----\\n"',
    });

    expect(withServiceAccount.projectId).toBe('kestrel-prod');
    expect(withServiceAccount.serviceAccount).not.toBeNull();
    expect(withServiceAccount.serviceAccount?.clientEmail).toBe(
      'firebase-adminsdk@kestrel-prod.iam.gserviceaccount.com'
    );
    expect(withServiceAccount.serviceAccount?.privateKey).toContain('\nLINE1\nLINE2\n');
    expect(
      withServiceAccount.serviceAccount?.privateKey?.startsWith('-----BEGIN PRIVATE KEY-----')
    ).toBe(true);

    const withAdc = resolveFirebaseAdminCredentialConfig({
      FIREBASE_PROJECT_ID: 'kestrel-gcp',
    });
    expect(withAdc.serviceAccount).toBeNull();
    expect(withAdc.projectId).toBe('kestrel-gcp');
  });

  it('strips wrapping quotes and rejects literal undefined/null strings in client Firebase env vars', () => {
    const quotedCfg = getFirebaseClientConfig({
      VITE_FIREBASE_API_KEY: '  "AIzaSyQuotedKey"  ',
      VITE_FIREBASE_PROJECT_ID: "'quoted-project'",
      VITE_FIREBASE_APP_ID: '1:555:web:xyz',
      VITE_FIREBASE_DATABASE_ID: 'undefined',
    });

    expect(hasRequiredFirebaseClientConfig(quotedCfg)).toBe(true);
    expect(quotedCfg.apiKey).toBe('AIzaSyQuotedKey');
    expect(quotedCfg.projectId).toBe('quoted-project');
    expect(quotedCfg.firestoreDatabaseId).toBe(DEFAULT_FIRESTORE_DATABASE_ID);

    const invalidCfg = getFirebaseClientConfig({
      VITE_FIREBASE_API_KEY: 'undefined',
      VITE_FIREBASE_PROJECT_ID: 'null',
      VITE_FIREBASE_APP_ID: '',
    });
    expect(hasRequiredFirebaseClientConfig(invalidCfg)).toBe(false);
  });

  it('permits authenticated users/{userId} profile access and Master Admin workspace & auditLogs access in firestore.rules', () => {
    const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rulesSrc).toContain('match /users/{userId}');
    expect(rulesSrc).toContain('userId == request.auth.uid');
    expect(rulesSrc).toContain('isMasterAdmin()');
    expect(rulesSrc).toContain('match /{path=**}/auditLogs/{logId}');
  });

  it('blocks direct HTTP access to config and environment files including ?import queries', async () => {
    const app = await createApp({ enableVite: false });
    await request(app).get('/firebase-applet-config.json').expect(404);
    await request(app).get('/firebase-applet-config.json?import').expect(404);
    await request(app).get('/firebase-applet-config.example.json').expect(404);
    await request(app).get('/.env').expect(404);
    await request(app).get('/.env?import').expect(404);
    await request(app).get('/.env.production').expect(404);
  });
});

