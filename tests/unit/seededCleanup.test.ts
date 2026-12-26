import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createEmptyPurgeSummary,
  isDemoVaultFileLink,
  isSeededRecord,
} from '../../src/lib/seededCleanup';

describe('Clean-Slate Workspace & Seeded Record Cleanup', () => {
  it('identifies seeded CRM records, Clearwater demo deal, and dummy team members accurately', () => {
    expect(isSeededRecord('companies', 'cmp_clearwater_advisory', {})).toBe(true);
    expect(
      isSeededRecord('deals', 'deal_custom_id', { title: 'Clearwater Partner Portal Setup' })
    ).toBe(true);
    expect(
      isSeededRecord('contacts', 'cnt_custom', { email: 'maya@northstarroasters.com' })
    ).toBe(true);
    expect(isSeededRecord('activities', 'act_bluebell_followup', {})).toBe(true);
    expect(isSeededRecord('quotes', 'qt_bluebell_proposal', {})).toBe(true);
    expect(isSeededRecord('automations', 'auto_proposal_followup', {})).toBe(true);
    expect(isSeededRecord('bookingLinks', 'book_discovery_15', {})).toBe(true);
    expect(isSeededRecord('teamMembers', 'tm_owner', {})).toBe(true);
    expect(
      isSeededRecord('teamMembers', 'custom_tm', { email: 'claire@kestrel-crm.local' })
    ).toBe(true);
    expect(isSeededRecord('contacts', 'custom_1', { seeded: true })).toBe(true);
    expect(isSeededRecord('deals', 'custom_2', { ownerId: 'local' })).toBe(true);

    // Genuine customer records are preserved
    expect(
      isSeededRecord('companies', 'cmp_real_99', {
        name: 'Acme Industrial Supply',
        ownerId: 'uid_real_owner',
      })
    ).toBe(false);
    expect(
      isSeededRecord('contacts', 'cnt_real_99', {
        email: 'buyer@acmeindustrial.com',
        ownerId: 'uid_real_owner',
      })
    ).toBe(false);
    expect(
      isSeededRecord('deals', 'deal_real_99', {
        title: 'Annual Fleet Renewal',
        ownerId: 'uid_real_owner',
      })
    ).toBe(false);
    expect(
      isSeededRecord('teamMembers', 'uid_real_staff', {
        email: 'rep@acmeindustrial.com',
        name: 'Alex Rivera',
        role: 'Sales Rep',
      })
    ).toBe(false);
  });

  it('detects demo-vault sample file links while sparing real BYOS file links', () => {
    expect(isDemoVaultFileLink({ id: 'vf_msa', provider: 'google-drive' })).toBe(true);
    expect(
      isDemoVaultFileLink({ id: 'file_1', provider: 'demo-vault', externalId: 'file_1' })
    ).toBe(true);
    expect(
      isDemoVaultFileLink({
        id: 'file_custom',
        provider: 'google-drive',
        externalId: 'demo-vault:abc',
      })
    ).toBe(true);

    expect(
      isDemoVaultFileLink({
        id: 'gdrive_9981',
        provider: 'google-drive',
        externalId: '1AbCdEfGhIjK',
        name: 'Signed_Contract.pdf',
      })
    ).toBe(false);

    const summary = createEmptyPurgeSummary('pu9SBY2iAmejgbqiYC63GGRnWcJ3');
    expect(summary).toMatchObject({
      workspaceId: 'pu9SBY2iAmejgbqiYC63GGRnWcJ3',
      totalDeleted: 0,
      removedFileLinksCount: 0,
      workspaceSeededCleared: false,
    });
  });

  it('ensures real workspaces initialize empty with seeded=false and zero sample team members', async () => {
    const useCrmDataSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/hooks/useCrmData.ts'),
      'utf8'
    );
    expect(useCrmDataSrc).not.toContain('seedWorkspaceData');
    expect(useCrmDataSrc).toContain('seeded: false');
    expect(useCrmDataSrc).not.toContain("id: 'tm_owner'");
  });

  it('ensures CrmWorkspace and SettingsView enforce true component unmounting without CSS blur overlays', async () => {
    const workspaceSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/components/CrmWorkspace.tsx'),
      'utf8'
    );
    const settingsSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/components/SettingsView.tsx'),
      'utf8'
    );
    expect(workspaceSrc).not.toContain('workspace-pass-locked-view');
    expect(workspaceSrc).not.toContain('blur-sm');
    expect(workspaceSrc).not.toContain('LiveCallDock');
    expect(workspaceSrc).not.toContain('callDockOpen');
    expect(/\{!isPassLocked\s*&&[\s\S]*?<AiCopilotModal/.test(workspaceSrc)).toBe(true);
    expect(/<RecordDetailDrawer[\s\S]*?readOnly=\{isPassLocked\}/.test(workspaceSrc)).toBe(true);
    expect(workspaceSrc).toContain('data-testid="readonly-upgrade-banner"');
    expect(settingsSrc).toContain("Security & Account Deletion");
    expect(settingsSrc).toContain("data-testid=\"byos-locked-readonly-status\"");
  });
});
