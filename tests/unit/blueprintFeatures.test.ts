import { describe, expect, it } from 'vitest';
import {
  deleteCrmFileRemote,
  fetchCrmFileBlob,
  formatFileSize,
  getProviderDisplayLabel,
  inferMimeFromName,
  uploadCrmFile,
} from '../../src/lib/byosFiles';
import { validateEntityPayload } from '../../src/lib/firestoreApi';
import {
  TRASH_RETENTION_DAYS,
  getDaysRemainingInTrash,
  isExpiredTrashRecord,
  isRecordTrashed,
  parseDeletedAtMs,
} from '../../src/utils/trash';

describe('30-Day Recycle Bin helpers', () => {
  it('computes days remaining and 30-day expiry boundaries accurately', () => {
    const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;

    expect(parseDeletedAtMs(null)).toBeNull();
    expect(parseDeletedAtMs('not-a-date')).toBeNull();

    const fiveDaysAgo = new Date(nowMs - 5 * dayMs).toISOString();
    expect(getDaysRemainingInTrash(fiveDaysAgo, nowMs)).toBe(TRASH_RETENTION_DAYS - 5);
    expect(isExpiredTrashRecord(fiveDaysAgo, nowMs)).toBe(false);

    const thirtyOneDaysAgo = new Date(nowMs - 31 * dayMs).toISOString();
    expect(getDaysRemainingInTrash(thirtyOneDaysAgo, nowMs)).toBe(0);
    expect(isExpiredTrashRecord(thirtyOneDaysAgo, nowMs)).toBe(true);

    expect(isRecordTrashed({ deletedAt: null })).toBe(false);
    expect(isRecordTrashed({ deletedAt: '' })).toBe(false);
    expect(isRecordTrashed({ deletedAt: fiveDaysAgo })).toBe(true);
  });
});

describe('BYOS File Manager adapter & Sample Demo Vault fallback', () => {
  it('formats sizes, infers MIME types, and maps provider labels cleanly', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(2 * 1024 * 1024)).toBe('2.00 MB');

    expect(inferMimeFromName('Proposal_v2.pdf', '')).toBe('application/pdf');
    expect(inferMimeFromName('contract.png', 'application/octet-stream')).toBe('image/png');
    expect(inferMimeFromName('notes.csv')).toBe('text/csv');

    expect(getProviderDisplayLabel('google-drive')).toBe('Google Drive');
    expect(getProviderDisplayLabel('onedrive')).toBe('OneDrive');
    expect(getProviderDisplayLabel('dropbox')).toBe('Dropbox');
    expect(getProviderDisplayLabel('local-folder')).toBe('Local Folder');
    expect(getProviderDisplayLabel('demo-vault')).toBe('Sample Demo Vault');
  });

  it('stores, reads, and deletes files in Sample Demo Vault when remote BYOS is disconnected', async () => {
    const sampleFile = new File(['Kestrel CRM Signed Contract'], 'Agreement.pdf', {
      type: 'application/pdf',
    });

    const link = await uploadCrmFile({
      file: sampleFile,
      activeProviderId: 'google-drive',
      linkedEntityType: 'deal',
      linkedEntityId: 'deal_123',
      linkedEntityName: 'Acme Expansion',
    });

    expect(link.provider).toBe('demo-vault');
    expect(link.name).toBe('Agreement.pdf');
    expect(link.mimeType).toBe('application/pdf');
    expect(link.linkedEntityType).toBe('deal');
    expect(link.linkedEntityId).toBe('deal_123');

    const blob = await fetchCrmFileBlob(link);
    expect(blob.size).toBe(sampleFile.size);

    await deleteCrmFileRemote(link);
    await expect(fetchCrmFileBlob(link)).rejects.toThrow();
  });
});

describe('Blueprint Validation for Custom Fields & Soft Delete', () => {
  it('accepts currency, email, and phone custom field types in workspaces', () => {
    const res = validateEntityPayload(
      'workspaces',
      {
        customFields: [
          { id: 'cf_1', entity: 'deal', label: 'ARR Value', type: 'currency', options: [] },
          { id: 'cf_2', entity: 'contact', label: 'Billing Email', type: 'email', options: [] },
          { id: 'cf_3', entity: 'company', label: 'Support Line', type: 'phone', options: [] },
        ],
      },
      'user_a_uid',
      'update'
    );
    expect(res.valid).toBe(true);
  });

  it('rejects unsupported custom field types in workspaces', () => {
    const res = validateEntityPayload(
      'workspaces',
      {
        customFields: [
          { id: 'cf_bad', entity: 'deal', label: 'Bad Type', type: 'formula', options: [] },
        ],
      },
      'user_a_uid',
      'update'
    );
    expect(res).toMatchObject({ valid: false, status: 400 });
  });
});
