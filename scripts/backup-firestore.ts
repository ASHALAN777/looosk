/**
 * Automated Firestore Backup Script for Kestrel CRM (Oracle Cloud / Coolify)
 *
 * Exports core tenant-isolated collections (`workspaces`, `subscriptions`, `payments`,
 * `contacts`, `deals`, `tasks`, `auditLogs`, plus supporting subcollections) into
 * timestamped, `companyId`-preserving JSON snapshots with SHA-256 checksums.
 *
 * Usage:
 *   npx tsx scripts/backup-firestore.ts
 *   npx tsx scripts/backup-firestore.ts --out=/var/backups/kestrel --retention-days=30
 *   npx tsx scripts/backup-firestore.ts --dry-run
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore } from '../src/lib/firebaseAdmin.ts';
import { getFirebaseServerConfig } from '../src/lib/firebaseServerConfig.ts';

const SENSITIVE_KEY_PATTERN =
  /^(password|apppassword|smtppassword|imappassword|apikey|geminiapikey|customaiapikey|token|accesstoken|refreshtoken|oauthtoken|idtoken|secret|clientsecret|webhooksecret|privatekey|serviceaccount|authorization|cookie|credential)$/i;

export interface BackupCliOptions {
  dryRun: boolean;
  outputDir: string;
  retentionDays: number;
  help: boolean;
}

export interface BackupSnapshotRecord {
  id: string;
  companyId: string;
  sourcePath: string;
  data: Record<string, unknown>;
}

export interface BackupSnapshotPayload {
  schemaVersion: '1.0';
  generatedAt: string;
  projectId: string;
  databaseId: string;
  collections: {
    workspaces: BackupSnapshotRecord[];
    subscriptions: BackupSnapshotRecord[];
    payments: BackupSnapshotRecord[];
    contacts: BackupSnapshotRecord[];
    deals: BackupSnapshotRecord[];
    tasks: BackupSnapshotRecord[];
    auditLogs: BackupSnapshotRecord[];
    supporting: {
      companies: BackupSnapshotRecord[];
      quotes: BackupSnapshotRecord[];
      campaigns: BackupSnapshotRecord[];
      members: BackupSnapshotRecord[];
      invites: BackupSnapshotRecord[];
      licenses: BackupSnapshotRecord[];
      platformAdmins: BackupSnapshotRecord[];
    };
  };
  counts: Record<string, number>;
}

export function parseBackupCliArgs(argv: string[]): BackupCliOptions {
  let dryRun = false;
  let help = false;
  let outputDir = process.env.BACKUP_OUTPUT_DIR?.trim() || path.resolve(process.cwd(), 'backups', 'firestore');
  const envRetention = Number(process.env.BACKUP_RETENTION_DAYS || 30);
  let retentionDays = Number.isFinite(envRetention) && envRetention > 0 ? Math.floor(envRetention) : 30;

  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length).trim();
      if (value) outputDir = path.resolve(value);
    } else if (arg.startsWith('--retention-days=')) {
      const parsed = Number(arg.slice('--retention-days='.length));
      if (Number.isFinite(parsed) && parsed > 0) {
        retentionDays = Math.floor(parsed);
      }
    }
  }

  return { dryRun, outputDir, retentionDays, help };
}

export function redactErrorString(raw: unknown): string {
  const message = raw instanceof Error ? raw.message : String(raw);
  return message
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/([a-zA-Z0-9_]*(?:secret|token|password|apikey|private_key)[a-zA-Z0-9_]*\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]');
}

export function sanitizeBackupValue(value: unknown, keyName?: string): unknown {
  if (keyName && SENSITIVE_KEY_PATTERN.test(keyName.replace(/[^a-zA-Z0-9]/g, ''))) {
    return '[REDACTED]';
  }
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (value instanceof Timestamp || (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate?: unknown }).toDate === 'function')) {
    try {
      return (value as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return String(value);
    }
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeBackupValue(item));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      sanitized[k] = sanitizeBackupValue(v, k);
    }
    return sanitized;
  }
  return value;
}

function initAdminFirestore(): { db: Firestore; projectId: string; databaseId: string } {
  const cfg = getFirebaseServerConfig();
  if (!cfg.projectId) {
    throw new Error(
      'Missing Firebase projectId. Set FIREBASE_PROJECT_ID (and FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY or Cloud ADC).'
    );
  }
  const db = getFirebaseAdminFirestore();
  return { db, projectId: cfg.projectId, databaseId: cfg.firestoreDatabaseId };
}

function toRecord(
  id: string,
  sourcePath: string,
  companyId: string,
  rawData: Record<string, unknown>
): BackupSnapshotRecord {
  const sanitized = sanitizeBackupValue(rawData) as Record<string, unknown>;
  const resolvedCompanyId =
    typeof sanitized.companyId === 'string' && sanitized.companyId.trim()
      ? sanitized.companyId.trim()
      : companyId;
  return {
    id,
    companyId: resolvedCompanyId,
    sourcePath,
    data: {
      ...sanitized,
      companyId: resolvedCompanyId,
    },
  };
}

async function readSafeCollection(
  db: Firestore,
  collectionPath: string,
  fallbackCompanyId: string
): Promise<BackupSnapshotRecord[]> {
  const snap = await db.collection(collectionPath).get();
  return snap.docs.map((doc) =>
    toRecord(doc.id, `${collectionPath}/${doc.id}`, fallbackCompanyId || doc.id, doc.data())
  );
}

export async function exportFirestoreSnapshot(
  db: Firestore,
  projectId: string,
  databaseId: string
): Promise<BackupSnapshotPayload> {
  const workspacesSnap = await db.collection('workspaces').get();

  const workspaces: BackupSnapshotRecord[] = [];
  const subscriptions: BackupSnapshotRecord[] = [];
  const payments: BackupSnapshotRecord[] = [];
  const contacts: BackupSnapshotRecord[] = [];
  const deals: BackupSnapshotRecord[] = [];
  const tasks: BackupSnapshotRecord[] = [];
  const auditLogs: BackupSnapshotRecord[] = [];

  const companies: BackupSnapshotRecord[] = [];
  const quotes: BackupSnapshotRecord[] = [];
  const campaigns: BackupSnapshotRecord[] = [];
  const members: BackupSnapshotRecord[] = [];
  const invites: BackupSnapshotRecord[] = [];

  // Optional top-level collections (preserved alongside workspace subcollections)
  const [
    topSubscriptions,
    topPayments,
    topContacts,
    topDeals,
    topTasks,
    topAuditLogs,
    licenses,
    platformAdmins,
  ] = await Promise.all([
    readSafeCollection(db, 'subscriptions', 'platform'),
    readSafeCollection(db, 'payments', 'platform'),
    readSafeCollection(db, 'contacts', 'platform'),
    readSafeCollection(db, 'deals', 'platform'),
    readSafeCollection(db, 'tasks', 'platform'),
    readSafeCollection(db, 'auditLogs', 'platform'),
    readSafeCollection(db, 'licenses', 'platform'),
    readSafeCollection(db, 'platformAdmins', 'platform'),
  ]);

  subscriptions.push(...topSubscriptions);
  payments.push(...topPayments);
  contacts.push(...topContacts);
  deals.push(...topDeals);
  tasks.push(...topTasks);
  auditLogs.push(...topAuditLogs);

  for (const wsDoc of workspacesSnap.docs) {
    const wsId = wsDoc.id;
    const rawWs = wsDoc.data();
    const companyId =
      typeof rawWs.companyId === 'string' && rawWs.companyId.trim()
        ? rawWs.companyId.trim()
        : wsId;

    workspaces.push(toRecord(wsId, `workspaces/${wsId}`, companyId, rawWs));

    // Synthesize subscription record from canonical workspace pass fields when top-level subscriptions doc is absent
    const hasTopSub = topSubscriptions.some((sub) => sub.companyId === companyId || sub.id === wsId);
    if (!hasTopSub) {
      subscriptions.push(
        toRecord(wsId, `workspaces/${wsId}#subscription`, companyId, {
          companyId,
          workspaceId: wsId,
          ownerUid: rawWs.ownerUid ?? null,
          planId: rawWs.planId ?? 'free',
          billingCycle: rawWs.billingCycle ?? '30d',
          planStatus: rawWs.planStatus ?? 'unpaid',
          passActivatedAt: rawWs.passActivatedAt ?? null,
          planExpiresAt: rawWs.planExpiresAt ?? null,
          staffSeatLimit: rawWs.staffSeatLimit ?? 0,
          extraSeats: rawWs.extraSeats ?? 0,
          dodoPaymentId: rawWs.dodoPaymentId ?? null,
          dodoCustomerId: rawWs.dodoCustomerId ?? null,
        })
      );
    }

    const [
      wsPayments,
      wsContacts,
      wsDeals,
      wsActivities,
      wsTasks,
      wsAuditLogs,
      wsCompanies,
      wsQuotes,
      wsCampaigns,
      wsMembers,
      wsInvites,
    ] = await Promise.all([
      readSafeCollection(db, `workspaces/${wsId}/payments`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/contacts`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/deals`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/activities`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/tasks`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/auditLogs`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/companies`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/quotes`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/campaigns`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/members`, companyId),
      readSafeCollection(db, `workspaces/${wsId}/invites`, companyId),
    ]);

    payments.push(...wsPayments);
    contacts.push(...wsContacts);
    deals.push(...wsDeals);
    tasks.push(
      ...wsActivities.map((item) => ({
        ...item,
        data: { ...item.data, sourceSubcollection: 'activities' },
      })),
      ...wsTasks.map((item) => ({
        ...item,
        data: { ...item.data, sourceSubcollection: 'tasks' },
      }))
    );
    auditLogs.push(...wsAuditLogs);
    companies.push(...wsCompanies);
    quotes.push(...wsQuotes);
    campaigns.push(...wsCampaigns);
    members.push(...wsMembers);
    invites.push(...wsInvites);
  }

  const counts = {
    workspaces: workspaces.length,
    subscriptions: subscriptions.length,
    payments: payments.length,
    contacts: contacts.length,
    deals: deals.length,
    tasks: tasks.length,
    auditLogs: auditLogs.length,
    companies: companies.length,
    quotes: quotes.length,
    campaigns: campaigns.length,
    members: members.length,
    invites: invites.length,
    licenses: licenses.length,
    platformAdmins: platformAdmins.length,
  };

  return {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    projectId,
    databaseId,
    collections: {
      workspaces,
      subscriptions,
      payments,
      contacts,
      deals,
      tasks,
      auditLogs,
      supporting: {
        companies,
        quotes,
        campaigns,
        members,
        invites,
        licenses,
        platformAdmins,
      },
    },
    counts,
  };
}

export function pruneOldBackups(outputDir: string, retentionDays: number, nowMs = Date.now()): string[] {
  if (!fs.existsSync(outputDir)) return [];
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  const removed: string[] = [];
  for (const entry of fs.readdirSync(outputDir)) {
    if (!entry.startsWith('kestrel-backup-') || (!entry.endsWith('.json') && !entry.endsWith('.sha256'))) {
      continue;
    }
    const fullPath = path.join(outputDir, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
        removed.push(entry);
      }
    } catch {
      // Ignore concurrent deletion
    }
  }
  return removed;
}

export async function runBackupCli(argv = process.argv.slice(2)): Promise<void> {
  const options = parseBackupCliArgs(argv);
  if (options.help) {
    console.log(
      [
        'Kestrel CRM Firestore Backup Utility',
        '',
        'Options:',
        '  --dry-run                Validate configuration and log planned export without writing files',
        '  --out=<dir>              Output directory (default: BACKUP_OUTPUT_DIR or ./backups/firestore)',
        '  --retention-days=<days>  Prune snapshots older than N days (default: BACKUP_RETENTION_DAYS or 30)',
      ].join('\n')
    );
    return;
  }

  const { db, projectId, databaseId } = initAdminFirestore();

  if (options.dryRun) {
    console.log(
      JSON.stringify({
        status: 'dry-run',
        projectId,
        databaseId,
        outputDir: options.outputDir,
        retentionDays: options.retentionDays,
        collections: ['workspaces', 'subscriptions', 'payments', 'contacts', 'deals', 'tasks', 'auditLogs'],
      })
    );
    return;
  }

  const snapshot = await exportFirestoreSnapshot(db, projectId, databaseId);
  fs.mkdirSync(options.outputDir, { recursive: true });

  const safeTimestamp = snapshot.generatedAt.replace(/[:.]/g, '-');
  const jsonFileName = `kestrel-backup-${safeTimestamp}.json`;
  const shaFileName = `kestrel-backup-${safeTimestamp}.sha256`;
  const jsonPath = path.join(options.outputDir, jsonFileName);
  const shaPath = path.join(options.outputDir, shaFileName);
  const latestPath = path.join(options.outputDir, 'latest.json');

  const serialized = JSON.stringify(snapshot, null, 2);
  const checksum = crypto.createHash('sha256').update(serialized).digest('hex');

  const tempJsonPath = `${jsonPath}.tmp`;
  fs.writeFileSync(tempJsonPath, serialized, { mode: 0o600 });
  fs.renameSync(tempJsonPath, jsonPath);
  fs.writeFileSync(shaPath, `${checksum}  ${jsonFileName}\n`, { mode: 0o600 });

  fs.writeFileSync(
    latestPath,
    JSON.stringify(
      {
        file: jsonFileName,
        sha256: checksum,
        generatedAt: snapshot.generatedAt,
        projectId: snapshot.projectId,
        databaseId: snapshot.databaseId,
        counts: snapshot.counts,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );

  const pruned = pruneOldBackups(options.outputDir, options.retentionDays);

  console.log(
    JSON.stringify({
      status: 'completed',
      file: jsonFileName,
      sha256: checksum,
      counts: snapshot.counts,
      prunedCount: pruned.length,
    })
  );
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('scripts', 'backup-firestore.ts'));

if (isMain) {
  runBackupCli().catch((err) => {
    console.error(
      JSON.stringify({
        status: 'failed',
        error: redactErrorString(err),
      })
    );
    process.exit(1);
  });
}
