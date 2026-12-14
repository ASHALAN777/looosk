import { describe, expect, it } from 'vitest';
import {
  parseBackupCliArgs,
  redactErrorString,
  sanitizeBackupValue,
} from '../../scripts/backup-firestore';

describe('backup-firestore CLI helpers and secret scrubbing', () => {
  it('parses --dry-run, --out, and --retention-days flags cleanly', () => {
    const opts = parseBackupCliArgs([
      '--dry-run',
      '--out=/tmp/kestrel-backups',
      '--retention-days=14',
    ]);
    expect(opts.dryRun).toBe(true);
    expect(opts.outputDir).toContain('kestrel-backups');
    expect(opts.retentionDays).toBe(14);
    expect(opts.help).toBe(false);
  });

  it('redacts passwords, API keys, and OAuth tokens while preserving companyId and structure', () => {
    const cleaned = sanitizeBackupValue({
      companyId: 'ws_acme_01',
      name: 'Acme Sales',
      apiKey: 'AIzaSySecretApiKey12345',
      nested: {
        appPassword: 'smtp-app-password-999',
        oauthToken: 'ya29.super-secret-token',
        webhookSecret: 'whsec_test_123',
        region: 'us-east1',
      },
    }) as Record<string, unknown>;

    expect(cleaned.companyId).toBe('ws_acme_01');
    expect(cleaned.name).toBe('Acme Sales');
    expect(cleaned.apiKey).toBe('[REDACTED]');
    expect(cleaned.nested).toEqual({
      appPassword: '[REDACTED]',
      oauthToken: '[REDACTED]',
      webhookSecret: '[REDACTED]',
      region: 'us-east1',
    });

    const errText = redactErrorString(
      new Error('Failed with Bearer abc.def.ghi and AIzaSyDummyKey123456789012345')
    );
    expect(errText).not.toContain('abc.def.ghi');
    expect(errText).not.toContain('AIzaSyDummyKey');
    expect(errText).toContain('[REDACTED]');
  });
});
