import { WorkspaceBackupSnapshot } from '../types/crm';
import { todayISO } from './formatters';

export function buildBackupFilename(workspaceName?: string, dateStr: string = todayISO()): string {
  const safeSlug =
    (workspaceName || 'veylo-crm')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'veylo-crm';
  return `${safeSlug}-backup-${dateStr}.json`;
}

export function validateWorkspaceBackupSnapshot(
  input: unknown
): { valid: true; snapshot: WorkspaceBackupSnapshot } | { valid: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Backup payload must be a JSON object.' };
  }

  const candidate = input as Partial<WorkspaceBackupSnapshot>;
  if (candidate.schemaVersion !== 1 || !candidate.workspace || typeof candidate.workspace !== 'object') {
    return {
      valid: false,
      error: 'Unrecognized backup file (expected Veylo schemaVersion 1 JSON).',
    };
  }

  const requiredArrays: Array<keyof WorkspaceBackupSnapshot> = [
    'companies',
    'contacts',
    'deals',
    'activities',
    'campaigns',
    'quotes',
    'automations',
    'bookingLinks',
    'teamMembers',
  ];

  for (const key of requiredArrays) {
    if (!Array.isArray(candidate[key])) {
      return {
        valid: false,
        error: `Corrupt backup snapshot: "${String(key)}" must be an array.`,
      };
    }
  }

  return {
    valid: true,
    snapshot: candidate as WorkspaceBackupSnapshot,
  };
}

export function downloadWorkspaceBackup(snapshot: WorkspaceBackupSnapshot): string {
  const filename = buildBackupFilename(snapshot.workspace?.name);
  const payload = JSON.stringify(snapshot, null, 2);
  const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);

  return filename;
}
