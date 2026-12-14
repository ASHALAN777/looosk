import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';
import { getFirebaseServerConfig } from './firebaseServerConfig.ts';
import { toFirestoreValue } from './firestoreApi.ts';
import { sanitizeExternalText } from './sanitization.ts';

export class PublicFormHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'PublicFormHttpError';
    this.status = status;
  }
}

export const publicLeadSubmissionSchema = z
  .object({
    formId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid formId format.'),
    fullName: z.string().trim().min(1, 'Full Name is required.').max(160).optional(),
    firstName: z.string().trim().max(80).optional(),
    lastName: z.string().trim().max(80).optional(),
    email: z.string().trim().email('Please provide a valid work email address.').max(200),
    phone: z.string().trim().max(40).optional(),
    companyName: z.string().trim().max(160).optional(),
    message: z.string().trim().max(3000).optional(),
    fields: z.record(z.string(), z.union([z.string().max(1000), z.boolean()])).optional(),
    _hp: z.string().max(200).optional(),
    website: z.string().max(200).optional(),
  })
  .strict();

export type PublicLeadSubmissionInput = z.infer<typeof publicLeadSubmissionSchema>;

export interface PublicFormFetchResult {
  workspaceId: string;
  formId: string;
  title: string;
  subtitle: string;
  brandColor: string;
  logoUrl: string;
  buttonText: string;
  thankYouMessage: string;
  fields: Array<{
    id: string;
    type: string;
    label: string;
    placeholder: string;
    required: boolean;
    options?: string[];
  }>;
  active: boolean;
}

function decodeFirestoreRestValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return undefined;
  const obj = val as Record<string, unknown>;
  if ('stringValue' in obj) return obj.stringValue;
  if ('booleanValue' in obj) return obj.booleanValue;
  if ('integerValue' in obj) return Number(obj.integerValue);
  if ('doubleValue' in obj) return Number(obj.doubleValue);
  if ('nullValue' in obj) return null;
  if ('timestampValue' in obj) return obj.timestampValue;
  if ('arrayValue' in obj && obj.arrayValue && typeof obj.arrayValue === 'object') {
    const values = (obj.arrayValue as { values?: unknown[] }).values;
    return Array.isArray(values) ? values.map((v) => decodeFirestoreRestValue(v)) : [];
  }
  if ('mapValue' in obj && obj.mapValue && typeof obj.mapValue === 'object') {
    const fields = (obj.mapValue as { fields?: Record<string, unknown> }).fields || {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreRestValue(v);
    }
    return out;
  }
  return undefined;
}

export async function fetchPublicFormDefinition(
  workspaceId: string,
  formId: string,
  fetchImpl: typeof fetch = fetch
): Promise<PublicFormFetchResult> {
  const formDocId = `${workspaceId}_${formId}`;

  // 1. Try Firebase Admin SDK
  try {
    const db = getFirebaseAdminFirestore();
    const snap = await db.doc(`public_forms/${formDocId}`).get();
    if (!snap.exists) {
      throw new PublicFormHttpError(404, 'This form could not be found or is no longer active.');
    }
    const data = snap.data() as Record<string, unknown>;
    if (data.active !== true) {
      throw new PublicFormHttpError(404, 'This form is currently paused.');
    }
    return {
      workspaceId: String(data.workspaceId || workspaceId),
      formId: String(data.formId || formId),
      title: sanitizeExternalText(data.title, 160) || 'Contact Form',
      subtitle: sanitizeExternalText(data.subtitle, 500),
      brandColor: /^#[0-9a-fA-F]{6}$/.test(String(data.brandColor || ''))
        ? String(data.brandColor)
        : '#2563EB',
      logoUrl: sanitizeExternalText(data.logoUrl, 400),
      buttonText: sanitizeExternalText(data.buttonText, 60) || 'Submit',
      thankYouMessage:
        sanitizeExternalText(data.thankYouMessage, 400) ||
        'Thanks for reaching out! We have received your inquiry.',
      fields: Array.isArray(data.fields) ? (data.fields as PublicFormFetchResult['fields']) : [],
      active: true,
    };
  } catch (err) {
    if (err instanceof PublicFormHttpError) throw err;
    // Starter tier / missing IAM falls through to Firestore REST API
  }

  const { projectId, firestoreDatabaseId: databaseId, apiKey } = getFirebaseServerConfig();
  if (!projectId || !apiKey) {
    throw new PublicFormHttpError(503, 'Public form service is temporarily unavailable.');
  }

  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/public_forms/${encodeURIComponent(formDocId)}?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetchImpl(url, { method: 'GET' });
  if (resp.status === 404 || resp.status === 403) {
    throw new PublicFormHttpError(404, 'This form could not be found or is currently paused.');
  }
  if (!resp.ok) {
    throw new PublicFormHttpError(502, 'Unable to load public form definition.');
  }
  const json = (await resp.json()) as { fields?: Record<string, unknown> };
  const f = json.fields || {};
  const active = decodeFirestoreRestValue(f.active) === true;
  if (!active) {
    throw new PublicFormHttpError(404, 'This form is currently paused.');
  }
  const decodedFields = decodeFirestoreRestValue(f.fields);
  return {
    workspaceId: String(decodeFirestoreRestValue(f.workspaceId) || workspaceId),
    formId: String(decodeFirestoreRestValue(f.formId) || formId),
    title: sanitizeExternalText(decodeFirestoreRestValue(f.title), 160) || 'Contact Form',
    subtitle: sanitizeExternalText(decodeFirestoreRestValue(f.subtitle), 500),
    brandColor: /^#[0-9a-fA-F]{6}$/.test(String(decodeFirestoreRestValue(f.brandColor) || ''))
      ? String(decodeFirestoreRestValue(f.brandColor))
      : '#2563EB',
    logoUrl: sanitizeExternalText(decodeFirestoreRestValue(f.logoUrl), 400),
    buttonText: sanitizeExternalText(decodeFirestoreRestValue(f.buttonText), 60) || 'Submit',
    thankYouMessage:
      sanitizeExternalText(decodeFirestoreRestValue(f.thankYouMessage), 400) ||
      'Thanks for reaching out! We have received your inquiry.',
    fields: Array.isArray(decodedFields)
      ? (decodedFields as PublicFormFetchResult['fields'])
      : [],
    active: true,
  };
}

export async function enqueuePublicLeadSubmission(
  workspaceId: string,
  input: PublicLeadSubmissionInput,
  fetchImpl: typeof fetch = fetch
): Promise<{ id: string; queued: true; spamFiltered?: boolean }> {
  // Silent honeypot drop: never leak honeypot detection to bots
  if ((input._hp && input._hp.trim().length > 0) || (input.website && input.website.trim().length > 0)) {
    return {
      id: `lead_drop_${crypto.randomBytes(6).toString('hex')}`,
      queued: true,
      spamFiltered: true,
    };
  }

  const combinedName =
    input.fullName?.trim() ||
    [input.firstName?.trim(), input.lastName?.trim()].filter(Boolean).join(' ').trim();
  if (!combinedName) {
    throw new PublicFormHttpError(400, 'Full Name is required.');
  }

  const sanitizedFields: Record<string, string | boolean> = {};
  if (input.fields) {
    let count = 0;
    for (const [key, val] of Object.entries(input.fields)) {
      if (count >= 25) break;
      const safeKey = sanitizeExternalText(key, 64).replace(/[^a-zA-Z0-9_.-]/g, '_');
      if (!safeKey) continue;
      if (typeof val === 'boolean') {
        sanitizedFields[safeKey] = val;
      } else {
        sanitizedFields[safeKey] = sanitizeExternalText(val, 1000);
      }
      count += 1;
    }
  }

  const cleanFullName = sanitizeExternalText(combinedName, 160);
  const cleanEmail = sanitizeExternalText(input.email, 200).toLowerCase();
  const cleanPhone = sanitizeExternalText(input.phone || '', 40);
  const cleanCompany = sanitizeExternalText(input.companyName || '', 160);
  const cleanMessage = sanitizeExternalText(input.message || '', 3000);
  const leadId = `inb_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  // Ensure the public form exists and is active first
  const formDef = await fetchPublicFormDefinition(workspaceId, input.formId, fetchImpl);

  const basePayload = {
    workspaceId,
    formId: input.formId,
    formName: sanitizeExternalText(formDef.title, 160),
    fullName: cleanFullName,
    email: cleanEmail,
    phone: cleanPhone,
    companyName: cleanCompany,
    message: cleanMessage,
    fields: sanitizedFields,
    status: 'pending' as const,
  };

  // 1. Try Firebase Admin SDK
  try {
    const db = getFirebaseAdminFirestore();
    const wsSnap = await db.doc(`workspaces/${workspaceId}`).get();
    if (!wsSnap.exists) {
      throw new PublicFormHttpError(404, 'Workspace not found.');
    }
    if (wsSnap.data()?.suspended === true) {
      throw new PublicFormHttpError(403, 'This form is currently unavailable.');
    }
    await db.doc(`workspaces/${workspaceId}/inbound_lead_queue/${leadId}`).set({
      ...basePayload,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { id: leadId, queued: true };
  } catch (err) {
    if (err instanceof PublicFormHttpError) throw err;
    // Starter tier IAM unavailable: fall back to Firestore REST commit with serverTimestamp transform
  }

  const { projectId, firestoreDatabaseId: databaseId, apiKey } = getFirebaseServerConfig();
  if (!projectId || !apiKey) {
    throw new PublicFormHttpError(503, 'Lead capture service is temporarily unavailable.');
  }

  const docPath = `projects/${projectId}/databases/${databaseId}/documents/workspaces/${workspaceId}/inbound_lead_queue/${leadId}`;
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:commit?key=${encodeURIComponent(apiKey)}`;

  const restFields: Record<string, unknown> = {
    workspaceId: toFirestoreValue(basePayload.workspaceId),
    formId: toFirestoreValue(basePayload.formId),
    formName: toFirestoreValue(basePayload.formName),
    fullName: toFirestoreValue(basePayload.fullName),
    email: toFirestoreValue(basePayload.email),
    phone: toFirestoreValue(basePayload.phone),
    companyName: toFirestoreValue(basePayload.companyName),
    message: toFirestoreValue(basePayload.message),
    fields: toFirestoreValue(basePayload.fields),
    status: toFirestoreValue(basePayload.status),
  };

  const commitResp = await fetchImpl(commitUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docPath,
            fields: restFields,
          },
          currentDocument: { exists: false },
          updateTransforms: [
            { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
            { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
          ],
        },
      ],
    }),
  });

  if (!commitResp.ok) {
    if (commitResp.status === 403 || commitResp.status === 404) {
      throw new PublicFormHttpError(404, 'Unable to submit to this form right now.');
    }
    throw new PublicFormHttpError(502, 'Unable to queue lead submission.');
  }

  return { id: leadId, queued: true };
}
