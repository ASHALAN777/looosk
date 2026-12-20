import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAdminFirestore } from './dodoBilling.ts';
import { sanitizeExternalText } from './sanitization.ts';

export interface TallyRuntimeConfig {
  tallySupportFormUrl: string | null;
  tallyContactFormUrl: string | null;
  supportConfigured: boolean;
  supportWebhookConfigured: boolean;
  appVersion: string;
}

export interface TallyPrefillParams {
  baseUrl?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  companyName?: string | null;
  workspaceName?: string | null;
  originModule?: string | null;
  appVersion?: string | null;
}

export interface TallyWebhookReceipt {
  dedupKey: string;
  eventId: string | null;
  eventType: string;
  formId: string | null;
  responseId: string | null;
  submissionId: string | null;
  customerEmail: string | null;
  originModule: string | null;
  payloadHash: string;
  receivedAt: string;
}

export interface TallySupportReceiptStore {
  recordReceipt: (
    receipt: TallyWebhookReceipt
  ) => Promise<{ duplicate: boolean; receipt: TallyWebhookReceipt }>;
  listReceipts?: () => Promise<TallyWebhookReceipt[]>;
}

export function validateTallyHttpsUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || parsed.hostname.length < 3) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildTallyPrefillUrl(params: TallyPrefillParams): string | null {
  const validBase = validateTallyHttpsUrl(params.baseUrl);
  if (!validBase) return null;

  const url = new URL(validBase);
  const setIfPresent = (key: string, rawVal: string | null | undefined, maxLen: number) => {
    if (!rawVal) return;
    const clean = sanitizeExternalText(rawVal, maxLen).trim();
    if (!clean) return;
    url.searchParams.set(key, clean);
  };

  setIfPresent('customer_name', params.customerName, 120);
  setIfPresent('customer_email', params.customerEmail, 200);
  setIfPresent('company_name', params.companyName, 160);
  setIfPresent('workspace_name', params.workspaceName, 160);
  setIfPresent('origin_module', params.originModule, 80);
  url.searchParams.set('app_source', 'veylo-crm');
  setIfPresent('app_version', params.appVersion || '1.0', 40);

  return url.toString();
}

export function verifyTallyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  secret: string
): boolean {
  const cleanSecret = (secret || '').trim();
  if (!cleanSecret || !Buffer.isBuffer(rawBody)) return false;

  const rawHeader = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!rawHeader || typeof rawHeader !== 'string') return false;

  const normalized = rawHeader.trim().replace(/^sha256=/i, '').trim();
  if (!normalized) return false;

  const expectedBase64 = crypto
    .createHmac('sha256', cleanSecret)
    .update(rawBody)
    .digest('base64');

  const a = Buffer.from(normalized, 'utf8');
  const b = Buffer.from(expectedBase64, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function toSafeDocId(dedupKey: string): string {
  return crypto.createHash('sha256').update(dedupKey, 'utf8').digest('hex').slice(0, 48);
}

function findMatchingFieldValue(
  fields: unknown,
  candidateKeys: string[]
): string | null {
  if (!Array.isArray(fields)) return null;
  for (const field of fields) {
    if (!field || typeof field !== 'object') continue;
    const item = field as Record<string, unknown>;
    const key = String(item.key || item.label || '').toLowerCase();
    const matched = candidateKeys.some((candidate) => key.includes(candidate));
    if (!matched) continue;
    if (typeof item.value === 'string' && item.value.trim()) {
      return sanitizeExternalText(item.value, 200);
    }
  }
  return null;
}

export function parseTallyWebhookReceipt(
  rawBody: Buffer,
  payload: unknown
): TallyWebhookReceipt {
  const root =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const data =
    root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : {};

  const eventId =
    typeof root.eventId === 'string' && root.eventId.trim()
      ? sanitizeExternalText(root.eventId, 160)
      : null;
  const eventType =
    typeof root.eventType === 'string' && root.eventType.trim()
      ? sanitizeExternalText(root.eventType, 80)
      : 'FORM_RESPONSE';
  const formId =
    typeof data.formId === 'string' && data.formId.trim()
      ? sanitizeExternalText(data.formId, 120)
      : null;
  const responseId =
    typeof data.responseId === 'string' && data.responseId.trim()
      ? sanitizeExternalText(data.responseId, 160)
      : null;
  const submissionId =
    typeof data.submissionId === 'string' && data.submissionId.trim()
      ? sanitizeExternalText(data.submissionId, 160)
      : null;

  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const dedupKey = responseId
    ? `resp:${responseId}`
    : submissionId
      ? `sub:${submissionId}`
      : eventId
        ? `evt:${eventId}`
        : `sha:${payloadHash}`;

  const customerEmail = findMatchingFieldValue(data.fields, ['customer_email', 'email']);
  const originModule = findMatchingFieldValue(data.fields, ['origin_module', 'module']);

  return {
    dedupKey,
    eventId,
    eventType,
    formId,
    responseId,
    submissionId,
    customerEmail,
    originModule,
    payloadHash,
    receivedAt: new Date().toISOString(),
  };
}

export interface CreateTallyReceiptStoreOptions {
  useFirestore?: boolean;
  storeFilePath?: string | null;
}

export function resolveDefaultTallyReceiptStorePath(): string {
  const dir =
    (process.env.BYOS_CREDENTIAL_STORE_DIR || '').trim() ||
    (process.env.VEYLO_SPOOL_DIR || '').trim() ||
    path.join(os.tmpdir(), 'veylo-tally-support');
  return path.join(dir, 'tally-support-receipts.json');
}

export function createTallySupportReceiptStore(
  options: CreateTallyReceiptStoreOptions = {}
): TallySupportReceiptStore {
  const useFirestore = options.useFirestore ?? false;
  const storeFilePath =
    options.storeFilePath === undefined
      ? resolveDefaultTallyReceiptStorePath()
      : options.storeFilePath;

  const memoryReceipts = new Map<string, TallyWebhookReceipt>();

  const loadFromDisk = async (): Promise<Map<string, TallyWebhookReceipt>> => {
    const map = new Map<string, TallyWebhookReceipt>(memoryReceipts);
    if (!storeFilePath) return map;
    try {
      const raw = await fs.readFile(storeFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.dedupKey === 'string') {
            map.set(item.dedupKey, item as TallyWebhookReceipt);
          }
        }
      }
    } catch {
      // File may not exist yet
    }
    return map;
  };

  const persistToDisk = async (map: Map<string, TallyWebhookReceipt>): Promise<void> => {
    for (const [k, v] of map.entries()) {
      memoryReceipts.set(k, v);
    }
    if (!storeFilePath) return;
    await fs.mkdir(path.dirname(storeFilePath), { recursive: true, mode: 0o700 });
    const list = Array.from(map.values()).slice(-1000);
    const tmpPath = `${storeFilePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, storeFilePath);
  };

  return {
    async recordReceipt(receipt) {
      if (useFirestore) {
        const db = getAdminFirestore();
        const docId = toSafeDocId(receipt.dedupKey);
        const docRef = db.collection('tally_support_receipts').doc(docId);
        try {
          await docRef.create(receipt);
          return { duplicate: false, receipt };
        } catch (err) {
          const code =
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code?: unknown }).code)
              : '';
          const msg = err instanceof Error ? err.message.toLowerCase() : '';
          if (code === '6' || code.includes('already-exists') || msg.includes('already exists')) {
            const snap = await docRef.get();
            const existing = snap.exists ? (snap.data() as TallyWebhookReceipt) : receipt;
            return { duplicate: true, receipt: existing };
          }
          throw err;
        }
      }

      const existingMap = await loadFromDisk();
      const existing = existingMap.get(receipt.dedupKey);
      if (existing) {
        return { duplicate: true, receipt: existing };
      }
      existingMap.set(receipt.dedupKey, receipt);
      await persistToDisk(existingMap);
      return { duplicate: false, receipt };
    },

    async listReceipts() {
      if (useFirestore) {
        const db = getAdminFirestore();
        const snap = await db
          .collection('tally_support_receipts')
          .orderBy('receivedAt', 'desc')
          .limit(200)
          .get();
        return snap.docs.map((d) => d.data() as TallyWebhookReceipt);
      }
      const map = await loadFromDisk();
      return Array.from(map.values()).sort(
        (a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime()
      );
    },
  };
}
