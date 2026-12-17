import crypto from 'node:crypto';
import { z } from 'zod';
import {
  EncryptedTtlSpool,
  SpoolError,
  StagedInboundLeadPayload,
  StrippedPublicFormDefinition,
  defaultEncryptedSpool,
} from './encryptedTtlSpool.ts';
import { sanitizeExternalText } from './sanitization.ts';

export class PublicFormHttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'PublicFormHttpError';
    this.status = status;
    this.code = code;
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
    idempotencyKey: z.string().trim().max(128).optional(),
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

export async function upsertPublicFormDefinition(
  workspaceId: string,
  formId: string,
  def: Omit<StrippedPublicFormDefinition, 'workspaceId' | 'formId' | 'updatedAt'>,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
): Promise<PublicFormFetchResult> {
  const saved = await spool.upsertFormDefinition(workspaceId, formId, def);
  return {
    workspaceId: saved.workspaceId,
    formId: saved.formId,
    title: saved.title,
    subtitle: saved.subtitle,
    brandColor: saved.brandColor,
    logoUrl: saved.logoUrl,
    buttonText: saved.buttonText,
    thankYouMessage: saved.thankYouMessage,
    fields: saved.fields,
    active: saved.active,
  };
}

export async function deletePublicFormDefinition(
  workspaceId: string,
  formId: string,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
): Promise<boolean> {
  return spool.deleteFormDefinition(workspaceId, formId);
}

export async function fetchPublicFormDefinition(
  workspaceId: string,
  formId: string,
  _fetchImpl: typeof fetch = fetch,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
): Promise<PublicFormFetchResult> {
  const data = await spool.getFormDefinition(workspaceId, formId);
  if (!data) {
    throw new PublicFormHttpError(404, 'This form could not be found or is no longer active.');
  }
  if (data.active !== true) {
    throw new PublicFormHttpError(404, 'This form is currently paused.');
  }
  return {
    workspaceId: data.workspaceId,
    formId: data.formId,
    title: data.title,
    subtitle: data.subtitle,
    brandColor: data.brandColor,
    logoUrl: data.logoUrl,
    buttonText: data.buttonText,
    thankYouMessage: data.thankYouMessage,
    fields: data.fields,
    active: true,
  };
}

export async function enqueuePublicLeadSubmission(
  workspaceId: string,
  input: PublicLeadSubmissionInput,
  _fetchImpl: typeof fetch = fetch,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
): Promise<{
  id: string;
  queued: true;
  deduplicated?: boolean;
  spamFiltered?: boolean;
  payloadSha256?: string;
}> {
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

  // Ensure the public form exists and is active first (strictly outside Firestore)
  const formDef = await fetchPublicFormDefinition(workspaceId, input.formId, _fetchImpl, spool);

  const payload: StagedInboundLeadPayload = {
    workspaceId,
    formId: input.formId,
    formName: sanitizeExternalText(formDef.title, 160),
    fullName: cleanFullName,
    email: cleanEmail,
    phone: cleanPhone,
    companyName: cleanCompany,
    message: cleanMessage,
    fields: sanitizedFields,
    submittedAt: new Date().toISOString(),
  };

  try {
    const queued = await spool.enqueueInboundLead(payload, {
      idempotencyKey: input.idempotencyKey,
    });
    return {
      id: queued.id,
      queued: true,
      deduplicated: queued.deduplicated,
      payloadSha256: queued.meta.payloadSha256,
    };
  } catch (err) {
    if (err instanceof SpoolError) {
      throw new PublicFormHttpError(err.status, err.message, err.code);
    }
    throw new PublicFormHttpError(502, 'Unable to queue lead submission.');
  }
}

export async function drainPublicLeadSubmissions(
  workspaceId: string,
  options: { limit?: number; includeLeased?: boolean; spool?: EncryptedTtlSpool } = {}
) {
  const spool = options.spool ?? defaultEncryptedSpool;
  return spool.drainInboundLeads(workspaceId, {
    limit: options.limit,
    includeLeased: options.includeLeased,
  });
}

export async function ackPublicLeadSubmission(
  workspaceId: string,
  leadId: string,
  verifiedSha256?: string,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
): Promise<{ deleted: boolean }> {
  try {
    return await spool.ackInboundLead(workspaceId, leadId, verifiedSha256);
  } catch (err) {
    if (err instanceof SpoolError) {
      throw new PublicFormHttpError(err.status, err.message, err.code);
    }
    throw err;
  }
}

export async function nackPublicLeadSubmission(
  workspaceId: string,
  leadId: string,
  errorReason: string,
  spool: EncryptedTtlSpool = defaultEncryptedSpool
) {
  try {
    return await spool.nackInboundLead(workspaceId, leadId, errorReason);
  } catch (err) {
    if (err instanceof SpoolError) {
      throw new PublicFormHttpError(err.status, err.message, err.code);
    }
    throw err;
  }
}
