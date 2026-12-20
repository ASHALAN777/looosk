import type { EmailSenderAccountPublic, StaffInvite } from '../types/crm';
import { getAuthRequestHeaders } from './authHeaders';
import { launchOAuthPopup, type OAuthPopupSuccess } from './oauthPopup';
import type { SmtpSettingsConfig, SyncedEmailItem } from './emailProviders';

export interface SendEmailWithSenderPayload {
  workspaceId?: string;
  senderId?: string;
  to: string;
  subject: string;
  body: string;
  fromName?: string;
  attachments?: Array<{
    filename: string;
    mimeType: string;
    contentBase64: string;
  }>;
}

export interface SendEmailWithSenderResponse {
  ok: boolean;
  provider: 'gmail' | 'outlook' | 'smtp';
  senderId: string;
  senderEmail: string;
  messageId: string;
  sentAt: string;
}

export async function listEmailSenders(
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<EmailSenderAccountPublic[]> {
  const headers = await getAuthRequestHeaders(
    workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
  );
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
  const resp = await fetchImpl(`/api/email/senders${qs}`, { headers });
  const data = (await resp.json().catch(() => ({}))) as {
    senders?: EmailSenderAccountPublic[];
    error?: string;
  };
  if (!resp.ok) {
    throw new Error(data.error || `Unable to load connected email senders (${resp.status}).`);
  }
  return Array.isArray(data.senders) ? data.senders : [];
}

export async function connectGmailEmailSenderPopup(options?: {
  workspaceId?: string;
  senderId?: string;
  label?: string;
}): Promise<OAuthPopupSuccess> {
  return launchOAuthPopup('gmail-sender', {
    workspaceId: options?.workspaceId,
    senderId: options?.senderId,
    label: options?.label,
  });
}

export async function connectOutlookEmailSenderPopup(options?: {
  workspaceId?: string;
  senderId?: string;
  label?: string;
}): Promise<OAuthPopupSuccess> {
  return launchOAuthPopup('outlook', {
    workspaceId: options?.workspaceId,
    senderId: options?.senderId,
    label: options?.label,
  });
}

export async function saveSmtpEmailSender(
  payload: SmtpSettingsConfig & {
    workspaceId?: string;
    senderId?: string;
    label?: string;
    isDefault?: boolean;
    verifyConnection?: boolean;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{
  sender: EmailSenderAccountPublic;
  verified: boolean;
  warning?: string | null;
}> {
  const headers = await getAuthRequestHeaders({
    'Content-Type': 'application/json',
    ...(payload.workspaceId ? { 'X-Workspace-Id': payload.workspaceId } : {}),
  });
  const resp = await fetchImpl('/api/email/senders/smtp', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    sender?: EmailSenderAccountPublic;
    verified?: boolean;
    warning?: string | null;
    error?: string;
  };
  if (!resp.ok || !data.sender) {
    throw new Error(data.error || `Unable to save SMTP sender (${resp.status}).`);
  }
  return {
    sender: data.sender,
    verified: Boolean(data.verified),
    warning: data.warning ?? null,
  };
}

export async function testEmailSender(
  senderId: string,
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; sender: EmailSenderAccountPublic | null; error?: string }> {
  const headers = await getAuthRequestHeaders({
    'Content-Type': 'application/json',
    ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
  });
  const resp = await fetchImpl(
    `/api/email/senders/${encodeURIComponent(senderId)}/test`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...(workspaceId ? { workspaceId } : {}) }),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    sender?: EmailSenderAccountPublic;
    error?: string;
  };
  if (!resp.ok) {
    return {
      ok: false,
      sender: data.sender || null,
      error: data.error || `Connection test failed (${resp.status}).`,
    };
  }
  return {
    ok: Boolean(data.ok),
    sender: data.sender || null,
    error: data.error,
  };
}

export async function setDefaultEmailSender(
  senderId: string,
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<EmailSenderAccountPublic> {
  const headers = await getAuthRequestHeaders({
    'Content-Type': 'application/json',
    ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
  });
  const resp = await fetchImpl(
    `/api/email/senders/${encodeURIComponent(senderId)}/default`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...(workspaceId ? { workspaceId } : {}) }),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    sender?: EmailSenderAccountPublic;
    error?: string;
  };
  if (!resp.ok || !data.sender) {
    throw new Error(data.error || `Unable to set default sender (${resp.status}).`);
  }
  return data.sender;
}

export async function deleteEmailSender(
  senderId: string,
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const headers = await getAuthRequestHeaders(
    workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
  );
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
  const resp = await fetchImpl(
    `/api/email/senders/${encodeURIComponent(senderId)}${qs}`,
    {
      method: 'DELETE',
      headers,
    }
  );
  if (!resp.ok) {
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Unable to disconnect sender (${resp.status}).`);
  }
}

export async function sendEmailWithSender(
  payload: SendEmailWithSenderPayload,
  fetchImpl: typeof fetch = fetch
): Promise<SendEmailWithSenderResponse> {
  const headers = await getAuthRequestHeaders({
    'Content-Type': 'application/json',
    ...(payload.workspaceId ? { 'X-Workspace-Id': payload.workspaceId } : {}),
  });
  const resp = await fetchImpl('/api/email/send', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = (await resp.json().catch(() => ({}))) as Partial<SendEmailWithSenderResponse> & {
    error?: string;
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Email delivery failed (${resp.status}).`);
  }
  return {
    ok: true,
    provider: data.provider || 'gmail',
    senderId: data.senderId || payload.senderId || '',
    senderEmail: data.senderEmail || '',
    messageId: data.messageId || `msg_${Date.now()}`,
    sentAt: data.sentAt || new Date().toISOString(),
  };
}

export async function syncContactEmailsWithSender(
  senderId: string,
  contactEmail: string,
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<SyncedEmailItem[]> {
  const headers = await getAuthRequestHeaders(
    workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
  );
  const params = new URLSearchParams({ contactEmail });
  if (workspaceId) params.set('workspaceId', workspaceId);
  const resp = await fetchImpl(
    `/api/email/senders/${encodeURIComponent(senderId)}/sync?${params.toString()}`,
    { headers }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    items?: SyncedEmailItem[];
    error?: string;
  };
  if (!resp.ok) {
    throw new Error(data.error || `Unable to sync emails (${resp.status}).`);
  }
  return Array.isArray(data.items) ? data.items : [];
}

export async function sendStaffInviteEmailRequest(
  params: {
    inviteId: string;
    workspaceId: string;
    senderId?: string;
    recipientEmail?: string;
    resend?: boolean;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: boolean;
  invite?: Partial<StaffInvite>;
  error?: string;
  codeValid: boolean;
}> {
  const headers = await getAuthRequestHeaders({
    'Content-Type': 'application/json',
    ...(params.workspaceId ? { 'X-Workspace-Id': params.workspaceId } : {}),
  });
  const resp = await fetchImpl(
    `/api/invites/${encodeURIComponent(params.inviteId)}/send-email`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: params.workspaceId,
        ...(params.senderId ? { senderId: params.senderId } : {}),
        ...(params.recipientEmail ? { recipientEmail: params.recipientEmail } : {}),
        ...(params.resend ? { resend: true } : {}),
      }),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    invite?: Partial<StaffInvite>;
    error?: string;
    codeValid?: boolean;
  };
  if (!resp.ok || !data.ok) {
    return {
      ok: false,
      invite: data.invite,
      error: data.error || `Unable to send invitation email (${resp.status}).`,
      codeValid: data.codeValid !== false,
    };
  }
  return {
    ok: true,
    invite: data.invite,
    codeValid: true,
  };
}
