import { describe, expect, it } from 'vitest';
import {
  buildBackupFilename,
  validateWorkspaceBackupSnapshot,
} from '../../src/utils/backup';

describe('backup snapshot validation & filename generation', () => {
  it('builds sanitized backup filenames with ISO date suffix', () => {
    expect(buildBackupFilename('Northwind Co. / Sales!', '2026-11-21')).toBe(
      'northwind-co-sales-backup-2026-11-21.json'
    );
    expect(buildBackupFilename('!!!', '2026-11-21')).toBe(
      'veylo-crm-backup-2026-11-21.json'
    );
  });

  it('rejects malformed, wrong-version, or incomplete backup snapshots', () => {
    expect(validateWorkspaceBackupSnapshot(null).valid).toBe(false);
    expect(validateWorkspaceBackupSnapshot([]).valid).toBe(false);
    expect(
      validateWorkspaceBackupSnapshot({ schemaVersion: 2, workspace: {} }).valid
    ).toBe(false);
    expect(
      validateWorkspaceBackupSnapshot({
        schemaVersion: 1,
        workspace: { name: 'Demo' },
        companies: [],
        // missing contacts & other required arrays
      }).valid
    ).toBe(false);
  });

  it('accepts a valid schemaVersion 1 workspace backup snapshot', () => {
    const result = validateWorkspaceBackupSnapshot({
      schemaVersion: 1,
      exportedAt: '2026-11-21T00:00:00.000Z',
      workspace: { id: 'ws_1', name: 'Kestrel CRM' },
      companies: [],
      contacts: [],
      deals: [],
      activities: [],
      campaigns: [],
      quotes: [],
      automations: [],
      bookingLinks: [],
      teamMembers: [],
    });

    expect(result.valid).toBe(true);
  });
});
