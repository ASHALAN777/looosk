# Kestrel CRM Backup & Disaster Recovery Runbook (Oracle Cloud + Coolify)

This runbook covers automated encrypted-ready snapshots of all tenant-isolated Firestore collections (`workspaces`, `subscriptions`, `payments`, `contacts`, `deals`, `tasks`, `auditLogs`, plus supporting workspace subcollections) using `scripts/backup-firestore.ts`.

## 1. Security & Isolation Guarantees

- **Tenant Isolation Preserved:** Every exported document retains its canonical `companyId` and `sourcePath` (`workspaces/<companyId>/...`), preventing cross-tenant mixing during restores.
- **Secret Scrubbing:** All backup snapshots automatically strip sensitive keys (`password`, `appPassword`, `smtpPassword`, `imapPassword`, `apiKey`, `token`, `accessToken`, `refreshToken`, `oauthToken`, `secret`, `clientSecret`, `webhookSecret`, `privateKey`) before writing to disk.
- **Tamper Verification:** Every JSON snapshot is paired with a `.sha256` checksum file and restricted to `0600` file permissions.
- **Zero Secrets in Client Bundle:** `scripts/backup-firestore.ts` runs strictly inside Node.js on your Oracle Cloud server / Coolify scheduled task container using `FIREBASE_SERVICE_ACCOUNT_JSON`.

## 2. Required Coolify Environment Variables

Configure these as encrypted secrets in Coolify (never commit them to Git):

| Variable | Description | Example / Default |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Single-line JSON credentials for a Firebase Admin service account with `Cloud Datastore User` (or `Firebase Admin`) role | `{"type":"service_account",...}` |
| `FIREBASE_PROJECT_ID` | Firebase / GCP project ID | `gen-lang-client-0000536696` |
| `FIRESTORE_DATABASE_ID` | Named Firestore database ID | `ai-studio-77d91966-e609-47d7-b3c0-d7cc09e0e0cc` |
| `BACKUP_OUTPUT_DIR` | Host-mounted backup directory inside Coolify | `/var/backups/kestrel` |
| `BACKUP_RETENTION_DAYS` | Days to keep local snapshots before pruning | `30` |

## 3. Oracle Cloud & Coolify Setup

### A. Mount Persistent Storage on Oracle Cloud
1. Provision a persistent directory (or attached OCI Block Volume) on the Coolify host, e.g. `/var/backups/kestrel`:
   ```bash
   sudo mkdir -p /var/backups/kestrel
   sudo chmod 700 /var/backups/kestrel
   ```
2. In your Coolify Service / Scheduled Task storage mounts, bind host path `/var/backups/kestrel` to container path `/var/backups/kestrel`.

### B. Configure Coolify Scheduled Task
1. Open your Kestrel CRM resource in **Coolify -> Scheduled Tasks -> Add Task**.
2. Set **Command**:
   ```bash
   npx tsx scripts/backup-firestore.ts --out=/var/backups/kestrel --retention-days=30
   ```
3. Set **Frequency** (UTC cron):
   ```cron
   0 2 * * *
   ```
   (Runs daily at 02:00 UTC.)
4. Save and click **Run Now** to verify the first snapshot and inspect structured output counts.

### C. Optional Offsite Sync to Oracle Cloud Object Storage (OCI Bucket)
To survive full VM loss, sync `/var/backups/kestrel` to a private OCI Object Storage bucket after the Coolify backup completes:

```bash
oci os object sync \
  --bucket-name kestrel-crm-backups-prod \
  --src-dir /var/backups/kestrel \
  --prefix firestore/
```

Enable **Object Versioning** and **Auto-Tiering / Lifecycle Retention (90 days)** on `kestrel-crm-backups-prod` inside Oracle Cloud Console.

## 4. Verification & Checksum Testing

Always verify snapshot integrity before restoring or quarterly during DR drills:

```bash
cd /var/backups/kestrel
sha256sum -c kestrel-backup-*.sha256 | tail -n 5
cat latest.json
```

To test configuration safely without writing backup files:

```bash
npx tsx scripts/backup-firestore.ts --dry-run
```

## 5. Point-in-Time Tenant or Full Restore Procedure

### Scenario A: Restore a Single Workspace (`companyId`)
1. Identify the clean snapshot prior to the incident (`kestrel-backup-<timestamp>.json`) and verify its checksum:
   ```bash
   sha256sum -c kestrel-backup-<timestamp>.sha256
   ```
2. Extract only records matching the affected `companyId` using `jq`:
   ```bash
   TARGET_COMPANY="ws_example_123"
   jq --arg cid "$TARGET_COMPANY" '{
     workspaces: [.collections.workspaces[] | select(.companyId == $cid)],
     subscriptions: [.collections.subscriptions[] | select(.companyId == $cid)],
     payments: [.collections.payments[] | select(.companyId == $cid)],
     contacts: [.collections.contacts[] | select(.companyId == $cid)],
     deals: [.collections.deals[] | select(.companyId == $cid)],
     tasks: [.collections.tasks[] | select(.companyId == $cid)],
     companies: [.collections.supporting.companies[] | select(.companyId == $cid)],
     quotes: [.collections.supporting.quotes[] | select(.companyId == $cid)],
     campaigns: [.collections.supporting.campaigns[] | select(.companyId == $cid)],
     members: [.collections.supporting.members[] | select(.companyId == $cid)],
     invites: [.collections.supporting.invites[] | select(.companyId == $cid)]
   }' kestrel-backup-<timestamp>.json > restore-$TARGET_COMPANY.json
   ```
3. Write restored records back to `sourcePath` using an Admin SDK maintenance script (`db.doc(record.sourcePath).set(record.data, { merge: true })`).
4. **Never overwrite `auditLogs`** during recovery—audit logs remain append-only. Instead, write a new system audit entry documenting the restore operator and snapshot timestamp.
5. Remind the workspace owner to re-enter any previously scrubbed BYOK API keys or custom SMTP app passwords if the workspace document itself had to be recreated from scratch (BYOS cloud files inside Google Drive, OneDrive, or Dropbox remain untouched in their own cloud accounts).

### Scenario B: Full Disaster Recovery
1. Provision a fresh Coolify server / Firestore database.
2. Restore environment variables (`FIREBASE_SERVICE_ACCOUNT_JSON`, `DODO_PAYMENTS_API_KEY`, `DODO_WEBHOOK_SECRET`, OAuth client secrets).
3. Pull the newest verified `.json` + `.sha256` pair from Oracle Object Storage.
4. Verify SHA-256 integrity, restore root `workspaces`, `licenses`, `platformAdmins`, and all workspace subcollections via batched Firestore writes (500 ops/batch).
5. Verify health check:
   ```bash
   curl -fsS https://your-domain.com/api/health
   ```
