import type { CrmFileLink, CrmFileLinkedEntityType } from '../types/crm';

const inMemoryDemoBlobs = new Map<string, Blob>();

interface SeedDemoFileSpec {
  id: string;
  name: string;
  mimeType: string;
  content: string;
  linkedEntityType: 'workspace' | 'company' | 'contact' | 'deal';
  linkedEntityId?: string;
  linkedEntityName?: string;
}

const SEED_DEMO_FILES: SeedDemoFileSpec[] = [
  {
    id: 'demo_vault_northstar_proposal',
    name: 'Northstar-Annual-Supply-Proposal.txt',
    mimeType: 'text/plain',
    linkedEntityType: 'company',
    linkedEntityId: 'cmp_northstar_roasters',
    linkedEntityName: 'Northstar Roasters Co.',
    content: [
      'VEYLO BUSINESS CRM — SAMPLE PROPOSAL PREVIEW',
      'Client: Northstar Roasters Co. (Maya Lin, Head of Operations)',
      'Scope: Multi-location wholesale inventory & CRM rollout',
      '',
      'Line Items:',
      '1. Workspace Setup & Data Migration (CSV/Excel) ........... $2,400',
      '2. Team Pipeline & Custom Field Blueprints ................ $1,800',
      '3. Direct SMTP & Quote PDF Template Pack .................. $1,200',
      '-----------------------------------------------------------------',
      'Proposed Total: $5,400 USD (Net 15)',
      '',
      'Note: Sample file loaded purely in React memory for Live Demo preview.',
    ].join('\n'),
  },
  {
    id: 'demo_vault_vanguard_msa',
    name: 'Vanguard-Master-Service-Agreement.md',
    mimeType: 'text/markdown',
    linkedEntityType: 'company',
    linkedEntityId: 'cmp_vanguard_freight',
    linkedEntityName: 'Vanguard Freight & Logistics',
    content: [
      '# Master Service Agreement (Sample Demo Document)',
      '',
      '- **Customer**: Vanguard Freight & Logistics',
      '- **Primary Contact**: Rachel Kovacs',
      '- **Data Ownership**: Bring Your Own Storage (Google Drive / OneDrive / Dropbox)',
      '',
      '## Key Commercial Terms',
      '1. All CRM exports and backups remain portable JSON owned by the Customer.',
      '2. Service delivery milestones tracked inside the Veylo CRM Pipeline.',
      '3. Standard 14-day onboarding review period applies to multi-year passes.',
    ].join('\n'),
  },
  {
    id: 'demo_vault_bluebell_rollout',
    name: 'Bluebell-Onboarding-Checklist.json',
    mimeType: 'application/json',
    linkedEntityType: 'company',
    linkedEntityId: 'cmp_bluebell_dental',
    linkedEntityName: 'Bluebell Dental Studio',
    content: JSON.stringify(
      {
        client: 'Bluebell Dental Studio',
        primaryContact: 'Daniel Ortiz',
        status: 'Ready for Onboarding',
        milestones: [
          { step: 1, task: 'Import patient referral contacts CSV', completed: true },
          { step: 2, task: 'Configure follow-up stage automation', completed: true },
          { step: 3, task: 'Schedule kickoff call with clinic coordinator', completed: false },
        ],
      },
      null,
      2
    ),
  },
];

function ensureSeedBlob(spec: SeedDemoFileSpec): Blob {
  let existing = inMemoryDemoBlobs.get(spec.id);
  if (!existing) {
    existing = new Blob([spec.content], { type: spec.mimeType });
    inMemoryDemoBlobs.set(spec.id, existing);
  }
  return existing;
}

export function getDemoVaultInitialLinks(): CrmFileLink[] {
  const baseTime = Date.now() - 3 * 86_400_000;
  return SEED_DEMO_FILES.map((spec, idx) => {
    const blob = ensureSeedBlob(spec);
    return {
      id: `link_${spec.id}`,
      name: spec.name,
      mimeType: spec.mimeType,
      sizeBytes: blob.size,
      provider: 'demo-vault',
      externalId: spec.id,
      uploadedAt: new Date(baseTime + idx * 3_600_000).toISOString(),
      linkedEntityType: spec.linkedEntityType,
      linkedEntityId: spec.linkedEntityId,
      linkedEntityName: spec.linkedEntityName,
    };
  });
}

export function getDemoVaultBlob(externalId: string): Blob | null {
  const existing = inMemoryDemoBlobs.get(externalId);
  if (existing) return existing;
  const seedSpec = SEED_DEMO_FILES.find((item) => item.id === externalId);
  if (!seedSpec) return null;
  return ensureSeedBlob(seedSpec);
}

export function saveDemoVaultFileInMemory(
  file: File,
  meta?: {
    linkedEntityType?: CrmFileLinkedEntityType;
    linkedEntityId?: string;
    linkedEntityName?: string;
  }
): CrmFileLink {
  const externalId = `demo_mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  inMemoryDemoBlobs.set(externalId, file);
  return {
    id: externalId,
    name: file.name,
    mimeType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
    provider: 'demo-vault',
    externalId,
    uploadedAt: new Date().toISOString(),
    linkedEntityType: meta?.linkedEntityType || 'workspace',
    linkedEntityId: meta?.linkedEntityId,
    linkedEntityName: meta?.linkedEntityName,
  };
}

export function deleteDemoVaultFileInMemory(externalId: string): void {
  inMemoryDemoBlobs.delete(externalId);
}
