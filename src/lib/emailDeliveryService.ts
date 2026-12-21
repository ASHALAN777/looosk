import dns from 'node:dns/promises';
import net from 'node:net';
import type { EmailProviderId, EmailSenderAccountPublic } from '../types/crm';
import type { EmailSenderStore, StoredEmailSenderRecord } from './emailSenderStore.ts';
import { redactSecretsForLog, sanitizeEmailHeaderValue, sanitizeExternalText } from './sanitization.ts';

export type SmtpTransportFactory = (cfg: {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { minVersion: 'TLSv1.2' };
}) => {
  sendMail: (mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
    attachments?: Array<{ filename: string; content: Buffer; contentType: string }>;
  }) => Promise<{ messageId?: string }>;
  verify?: () => Promise<unknown>;
  close?: () => void;
};

export interface EmailAttachmentInput {
  filename: string;
  mimeType: string;
  contentBase64: string;
}

export interface EmailDeliveryDeps {
  emailSenderStore: EmailSenderStore;
  oauthFetch: typeof fetch;
  getOAuthCreds: () => {
    googleClientId: string;
    googleClientSecret: string;
    microsoftClientId: string;
    microsoftClientSecret: string;
    microsoftTenantId: string;
  };
  smtpTransportFactory: SmtpTransportFactory;
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface EmailSenderActor {
  uid: string;
  isAdmin: boolean;
  /** True only for trusted server-initiated system notifications restricted to workspace-scoped senders. */
  isSystemWorkspaceNotification?: boolean;
}

export class EmailDeliveryError extends Error {
  status: number;
  code: string;
  deliveryUnknown?: boolean;
  constructor(status: number, code: string, message: string, deliveryUnknown = false) {
    super(message);
    this.name = 'EmailDeliveryError';
    this.status = status;
    this.code = code;
    if (deliveryUnknown) {
      this.deliveryUnknown = true;
    }
  }
}

export function isCallerAuthorizedForSender(
  sender: { workspaceId: string; ownerUid: string; scope: 'workspace' | 'user' },
  workspaceId: string,
  actor: EmailSenderActor
): boolean {
  if (!sender || sender.workspaceId !== workspaceId) return false;
  if (actor.isSystemWorkspaceNotification) {
    return sender.scope === 'workspace';
  }
  if (!actor.uid) return false;
  // Private (user-scoped) senders are strictly owner-only — even admins cannot access them.
  if (sender.scope === 'user') {
    return sender.ownerUid === actor.uid;
  }
  // Shared workspace senders are strictly owner OR workspace admin only.
  return sender.ownerUid === actor.uid || Boolean(actor.isAdmin);
}

export function authorizeEmailSenderAccess(
  sender: {
    workspaceId: string;
    ownerUid: string;
    scope: 'workspace' | 'user';
    status?: string;
  } | null,
  workspaceId: string,
  actor: EmailSenderActor,
  options: { requireConnected?: boolean } = {}
): void {
  if (!sender || sender.workspaceId !== workspaceId) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Email sender account was not found.');
  }
  if (!isCallerAuthorizedForSender(sender, workspaceId, actor)) {
    throw new EmailDeliveryError(
      403,
      'SENDER_FORBIDDEN',
      'Forbidden: you do not have permission to access or send through this email account.'
    );
  }
  if (options.requireConnected && sender.status && sender.status !== 'connected') {
    throw new EmailDeliveryError(
      409,
      'SENDER_DISCONNECTED',
      'The selected email sender account is not connected. Reconnect it in Settings -> Integrations.'
    );
  }
}

export function isAmbiguousPostDispatchError(err: unknown): boolean {
  if (!err) return false;
  const code =
    typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '').toUpperCase() : '';
  const name =
    typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

  // Definite pre-dispatch failures are NOT uncertain.
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    msg.includes('connection timeout') ||
    msg.includes('greeting timeout') ||
    msg.includes('connection refused') ||
    msg.includes('invalid login') ||
    msg.includes('authentication failed')
  ) {
    return false;
  }

  return (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    msg.includes('socket timeout') ||
    msg.includes('socket hang up') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('econnreset')
  );
}

const ALLOWED_SMTP_PORTS = new Set([465, 587, 2525]);
const MAX_TOTAL_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe80') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateOrBlockedIpv4(mapped);
  }
  return false;
}

export function isPrivateOrBlockedHostIp(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) return isPrivateOrBlockedIpv4(address);
  if (version === 6) return isPrivateOrBlockedIpv6(address);
  return true;
}

export function isValidEmailAddress(email: string): boolean {
  return /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]{2,}$/.test(email);
}

export async function validatePublicSmtpHost(
  rawHostInput: string,
  port: number,
  dnsLookupFn: (host: string) => Promise<Array<{ address: string; family: number }>> = (host) =>
    dns.lookup(host, { all: true })
): Promise<string> {
  const rawHost = rawHostInput.trim().toLowerCase();
  if (!rawHost || rawHost.length > 253 || /[\s/\\@:]/.test(rawHost)) {
    throw new EmailDeliveryError(400, 'INVALID_SMTP_HOST', 'Invalid SMTP host.');
  }
  if (
    rawHost === 'localhost' ||
    rawHost.endsWith('.localhost') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.internal') ||
    rawHost === 'metadata.google.internal' ||
    /^\d+$/.test(rawHost) ||
    !rawHost.includes('.')
  ) {
    throw new EmailDeliveryError(
      400,
      'INVALID_SMTP_HOST',
      'SMTP host must be a public mail server domain.'
    );
  }
  if (net.isIP(rawHost) !== 0) {
    if (isPrivateOrBlockedHostIp(rawHost)) {
      throw new EmailDeliveryError(
        400,
        'BLOCKED_SMTP_IP',
        'Private or internal IP addresses are blocked.'
      );
    }
  }
  if (!Number.isInteger(port) || !ALLOWED_SMTP_PORTS.has(port)) {
    throw new EmailDeliveryError(
      400,
      'INVALID_SMTP_PORT',
      'SMTP port must be 465, 587, or 2525.'
    );
  }
  if (net.isIP(rawHost) === 0) {
    const resolved = await dnsLookupFn(rawHost);
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new EmailDeliveryError(400, 'SMTP_DNS_FAILED', 'SMTP host could not be resolved.');
    }
    if (resolved.some((entry) => isPrivateOrBlockedHostIp(entry.address))) {
      throw new EmailDeliveryError(
        400,
        'BLOCKED_SMTP_IP',
        'SMTP host resolves to a restricted private IP address.'
      );
    }
  }
  return rawHost;
}

function validateAttachments(
  attachments: EmailAttachmentInput[] | undefined
): Array<{ filename: string; mimeType: string; buffer: Buffer; contentBase64: string }> {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  if (attachments.length > 5) {
    throw new EmailDeliveryError(400, 'TOO_MANY_ATTACHMENTS', 'Up to 5 attachments allowed per email.');
  }
  let totalBytes = 0;
  const out: Array<{ filename: string; mimeType: string; buffer: Buffer; contentBase64: string }> = [];
  for (const att of attachments) {
    const filename = sanitizeEmailHeaderValue(att.filename || 'attachment.pdf', 140).replace(
      /["\\/\r\n]/g,
      '_'
    );
    const mimeType = sanitizeEmailHeaderValue(att.mimeType || 'application/octet-stream', 100);
    const b64Clean = String(att.contentBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    const buf = Buffer.from(b64Clean, 'base64');
    totalBytes += buf.length;
    if (buf.length === 0) continue;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new EmailDeliveryError(
        400,
        'ATTACHMENT_TOO_LARGE',
        'Total email attachments exceed the 5 MB limit.'
      );
    }
    out.push({
      filename: filename || 'attachment.pdf',
      mimeType: mimeType || 'application/octet-stream',
      buffer: buf,
      contentBase64: buf.toString('base64'),
    });
  }
  return out;
}

function encodeBase64Url(raw: string): string {
  return Buffer.from(raw, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function buildMimeMessage(params: {
  fromHeader: string;
  to: string;
  subject: string;
  body: string;
  attachments: Array<{ filename: string; mimeType: string; contentBase64: string }>;
}): string {
  const cleanSubject = sanitizeEmailHeaderValue(params.subject, 300);
  const encodedSubject = /[^\x20-\x7e]/.test(cleanSubject)
    ? `=?UTF-8?B?${Buffer.from(cleanSubject, 'utf8').toString('base64')}?=`
    : cleanSubject;
  const cleanTo = sanitizeEmailHeaderValue(params.to, 200);
  const cleanFrom = sanitizeEmailHeaderValue(params.fromHeader, 240);
  const cleanBody = sanitizeExternalText(params.body, 30_000);

  if (params.attachments.length === 0) {
    return encodeBase64Url(
      [
        `From: ${cleanFrom}`,
        `To: ${cleanTo}`,
        `Subject: ${encodedSubject}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: 8bit',
        '',
        cleanBody,
      ].join('\r\n')
    );
  }

  const boundary = `veylo_mix_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const parts = [
    `From: ${cleanFrom}`,
    `To: ${cleanTo}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    cleanBody,
  ];
  for (const att of params.attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${att.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${att.filename}"`,
      '',
      att.contentBase64.replace(/(.{76})/g, '$1\r\n')
    );
  }
  parts.push(`--${boundary}--`, '');
  return encodeBase64Url(parts.join('\r\n'));
}

async function resolveValidOAuthAccessToken(
  sender: StoredEmailSenderRecord,
  deps: EmailDeliveryDeps,
  forceRefresh = false
): Promise<string> {
  if (sender.secret.kind !== 'oauth') {
    throw new EmailDeliveryError(400, 'INVALID_SENDER_TYPE', 'Sender does not use OAuth.');
  }

  const expMs = sender.secret.accessTokenExpiresAtIso
    ? Date.parse(sender.secret.accessTokenExpiresAtIso)
    : 0;
  if (!forceRefresh && sender.secret.accessToken && expMs > Date.now() + 90_000) {
    return sender.secret.accessToken;
  }

  const creds = deps.getOAuthCreds();
  if (sender.provider === 'gmail') {
    if (!creds.googleClientId || !creds.googleClientSecret) {
      throw new EmailDeliveryError(
        503,
        'GOOGLE_OAUTH_NOT_CONFIGURED',
        'Google OAuth is not configured on this server.'
      );
    }
    const resp = await deps.oauthFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: creds.googleClientId,
        client_secret: creds.googleClientSecret,
        refresh_token: sender.secret.refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!resp.ok || !data.access_token) {
      const revoked = data.error === 'invalid_grant' || resp.status === 400 || resp.status === 401;
      await deps.emailSenderStore.updateSenderStatus({
        workspaceId: sender.workspaceId,
        senderId: sender.id,
        status: revoked ? 'needs_reconnect' : 'error',
        lastError: sanitizeExternalText(
          data.error_description || data.error || `Gmail token refresh failed (${resp.status})`,
          240
        ),
      });
      throw new EmailDeliveryError(
        revoked ? 401 : 502,
        revoked ? 'SENDER_NEEDS_RECONNECT' : 'GMAIL_REFRESH_FAILED',
        revoked
          ? `Gmail authorization for ${sender.email} expired or was revoked. Reconnect this account in Settings.`
          : `Unable to refresh Gmail access token (${resp.status}).`
      );
    }
    const nextExpIso = new Date(Date.now() + (Number(data.expires_in) || 3500) * 1000).toISOString();
    await deps.emailSenderStore.updateSenderStatus({
      workspaceId: sender.workspaceId,
      senderId: sender.id,
      status: 'connected',
      lastError: null,
      updatedTokens: {
        accessToken: data.access_token,
        ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
        accessTokenExpiresAtIso: nextExpIso,
      },
    });
    return data.access_token;
  }

  if (sender.provider === 'outlook') {
    if (!creds.microsoftClientId || !creds.microsoftClientSecret) {
      throw new EmailDeliveryError(
        503,
        'MICROSOFT_OAUTH_NOT_CONFIGURED',
        'Microsoft OAuth is not configured on this server.'
      );
    }
    const resp = await deps.oauthFetch(
      `https://login.microsoftonline.com/${encodeURIComponent(creds.microsoftTenantId || 'common')}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: creds.microsoftClientId,
          client_secret: creds.microsoftClientSecret,
          refresh_token: sender.secret.refreshToken,
          grant_type: 'refresh_token',
          scope: 'Mail.Send Mail.Read User.Read offline_access',
        }).toString(),
      }
    );
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!resp.ok || !data.access_token) {
      const revoked = data.error === 'invalid_grant' || resp.status === 400 || resp.status === 401;
      await deps.emailSenderStore.updateSenderStatus({
        workspaceId: sender.workspaceId,
        senderId: sender.id,
        status: revoked ? 'needs_reconnect' : 'error',
        lastError: sanitizeExternalText(
          data.error_description || data.error || `Outlook token refresh failed (${resp.status})`,
          240
        ),
      });
      throw new EmailDeliveryError(
        revoked ? 401 : 502,
        revoked ? 'SENDER_NEEDS_RECONNECT' : 'OUTLOOK_REFRESH_FAILED',
        revoked
          ? `Outlook authorization for ${sender.email} expired or was revoked. Reconnect this account in Settings.`
          : `Unable to refresh Microsoft Outlook access token (${resp.status}).`
      );
    }
    const nextExpIso = new Date(Date.now() + (Number(data.expires_in) || 3500) * 1000).toISOString();
    await deps.emailSenderStore.updateSenderStatus({
      workspaceId: sender.workspaceId,
      senderId: sender.id,
      status: 'connected',
      lastError: null,
      updatedTokens: {
        accessToken: data.access_token,
        ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
        accessTokenExpiresAtIso: nextExpIso,
      },
    });
    return data.access_token;
  }

  throw new EmailDeliveryError(400, 'UNSUPPORTED_OAUTH_PROVIDER', 'Unsupported OAuth email provider.');
}

export async function testStoredEmailSender(
  params: { workspaceId: string; senderId: string; actor?: EmailSenderActor },
  deps: EmailDeliveryDeps
): Promise<{ ok: boolean; sender: EmailSenderAccountPublic; error?: string }> {
  const record = await deps.emailSenderStore.getSenderWithSecret(
    params.workspaceId,
    params.senderId
  );
  if (params.actor) {
    authorizeEmailSenderAccess(record, params.workspaceId, params.actor);
  } else if (!record) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Email sender account not found.');
  }
  if (!record) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Email sender account not found.');
  }
  const nowIso = new Date().toISOString();

  if (record.secret.kind === 'smtp') {
    try {
      const cleanHost = await validatePublicSmtpHost(
        record.secret.host,
        record.secret.port,
        deps.dnsLookup
      );
      const transporter = deps.smtpTransportFactory({
        host: cleanHost,
        port: record.secret.port,
        secure: record.secret.port === 465,
        auth: {
          user: record.secret.username,
          pass: record.secret.appPassword,
        },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        tls: { minVersion: 'TLSv1.2' },
      });
      try {
        if (typeof transporter.verify === 'function') {
          await transporter.verify();
        }
      } finally {
        transporter.close?.();
      }
      const updated = await deps.emailSenderStore.updateSenderStatus({
        workspaceId: params.workspaceId,
        senderId: params.senderId,
        status: 'connected',
        lastError: null,
        lastTestedAtIso: nowIso,
      });
      return { ok: true, sender: updated || record };
    } catch (err) {
      const safeErr =
        err instanceof EmailDeliveryError
          ? err.message
          : sanitizeExternalText(
              err instanceof Error ? redactSecretsForLog(err.message) : 'SMTP verification failed.',
              240
            );
      const updated = await deps.emailSenderStore.updateSenderStatus({
        workspaceId: params.workspaceId,
        senderId: params.senderId,
        status: 'error',
        lastError: safeErr,
        lastTestedAtIso: nowIso,
      });
      return { ok: false, sender: updated || record, error: safeErr };
    }
  }

  try {
    const token = await resolveValidOAuthAccessToken(record, deps, true);
    const checkUrl =
      record.provider === 'gmail'
        ? 'https://gmail.googleapis.com/gmail/v1/users/me/profile'
        : 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName';
    const resp = await deps.oauthFetch(checkUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      const needsReconnect = resp.status === 401 || resp.status === 403;
      const errMsg = needsReconnect
        ? `${record.provider === 'gmail' ? 'Gmail' : 'Outlook'} session rejected (${resp.status}). Reconnect account.`
        : `Provider check returned HTTP ${resp.status}.`;
      const updated = await deps.emailSenderStore.updateSenderStatus({
        workspaceId: params.workspaceId,
        senderId: params.senderId,
        status: needsReconnect ? 'needs_reconnect' : 'error',
        lastError: errMsg,
        lastTestedAtIso: nowIso,
      });
      return { ok: false, sender: updated || record, error: errMsg };
    }
    const updated = await deps.emailSenderStore.updateSenderStatus({
      workspaceId: params.workspaceId,
      senderId: params.senderId,
      status: 'connected',
      lastError: null,
      lastTestedAtIso: nowIso,
    });
    return { ok: true, sender: updated || record };
  } catch (err) {
    const safeErr =
      err instanceof EmailDeliveryError
        ? err.message
        : sanitizeExternalText(
            err instanceof Error ? redactSecretsForLog(err.message) : 'Connection test failed.',
            240
          );
    const latest = (await deps.emailSenderStore.listSenders(params.workspaceId)).find(
      (s) => s.id === params.senderId
    );
    return { ok: false, sender: latest || record, error: safeErr };
  }
}

export async function sendEmailUsingStoredSender(
  params: {
    workspaceId: string;
    senderId?: string;
    to: string;
    subject: string;
    body: string;
    fromName?: string;
    attachments?: EmailAttachmentInput[];
    actor: EmailSenderActor;
    attemptId?: string;
  },
  deps: EmailDeliveryDeps
): Promise<{
  provider: EmailProviderId;
  senderId: string;
  senderEmail: string;
  messageId: string;
  sentAt: string;
}> {
  if (!params.actor || (!params.actor.isSystemWorkspaceNotification && !params.actor.uid)) {
    throw new EmailDeliveryError(
      403,
      'SENDER_FORBIDDEN',
      'Forbidden: verified sender authorization context is required.'
    );
  }
  const cleanTo = sanitizeEmailHeaderValue(params.to, 200);
  if (!isValidEmailAddress(cleanTo)) {
    throw new EmailDeliveryError(400, 'INVALID_RECIPIENT', 'Valid recipient email address is required.');
  }
  const cleanSubject = sanitizeEmailHeaderValue(params.subject, 300);
  if (!cleanSubject) {
    throw new EmailDeliveryError(400, 'EMPTY_SUBJECT', 'Email subject cannot be empty.');
  }
  const cleanBody = sanitizeExternalText(params.body, 30_000);
  if (!cleanBody) {
    throw new EmailDeliveryError(400, 'EMPTY_BODY', 'Email body cannot be empty.');
  }
  const attachments = validateAttachments(params.attachments);

  let targetSenderId = params.senderId?.trim() || '';
  if (!targetSenderId) {
    const allSenders = await deps.emailSenderStore.listSenders(params.workspaceId);
    const authorizedSenders = allSenders.filter((s) =>
      isCallerAuthorizedForSender(s, params.workspaceId, params.actor)
    );
    const preferred =
      authorizedSenders.find((s) => s.isDefault && s.status === 'connected') ||
      authorizedSenders.find((s) => s.status === 'connected') ||
      authorizedSenders[0];
    if (!preferred) {
      throw new EmailDeliveryError(
        400,
        'NO_EMAIL_SENDER_CONNECTED',
        'No authorized connected email sender account found. Connect Gmail, Outlook, or SMTP in Settings -> Integrations.'
      );
    }
    targetSenderId = preferred.id;
  }

  const record = await deps.emailSenderStore.getSenderWithSecret(
    params.workspaceId,
    targetSenderId
  );
  authorizeEmailSenderAccess(record, params.workspaceId, params.actor, {
    requireConnected: false,
  });
  if (!record) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Selected email sender account was not found.');
  }
  if (record.status === 'needs_reconnect') {
    throw new EmailDeliveryError(
      409,
      'SENDER_DISCONNECTED',
      'The selected email sender account needs to be reconnected in Settings -> Integrations.'
    );
  }

  const displayName = sanitizeEmailHeaderValue(
    params.fromName || record.fromName || '',
    120
  ).replace(/"/g, '');
  const formattedFrom = displayName ? `"${displayName}" <${record.email}>` : record.email;

  if (record.secret.kind === 'smtp') {
    const cleanHost = await validatePublicSmtpHost(
      record.secret.host,
      record.secret.port,
      deps.dnsLookup
    );
    const transporter = deps.smtpTransportFactory({
      host: cleanHost,
      port: record.secret.port,
      secure: record.secret.port === 465,
      auth: {
        user: record.secret.username,
        pass: record.secret.appPassword,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      tls: { minVersion: 'TLSv1.2' },
    });
    try {
      const info = await transporter.sendMail({
        from: formattedFrom,
        to: cleanTo,
        subject: cleanSubject,
        text: cleanBody,
        ...(params.attemptId
          ? { messageId: `<${params.attemptId.replace(/[^a-zA-Z0-9._-]/g, '')}@veylo-crm.local>` }
          : {}),
        ...(attachments.length > 0
          ? {
              attachments: attachments.map((att) => ({
                filename: att.filename,
                content: att.buffer,
                contentType: att.mimeType,
              })),
            }
          : {}),
      });
      await deps.emailSenderStore.updateSenderStatus({
        workspaceId: params.workspaceId,
        senderId: record.id,
        status: 'connected',
        lastError: null,
      });
      return {
        provider: 'smtp',
        senderId: record.id,
        senderEmail: record.email,
        messageId: info.messageId || `smtp_${Date.now()}`,
        sentAt: new Date().toISOString(),
      };
    } catch (err) {
      const uncertain = isAmbiguousPostDispatchError(err);
      const safeErr = sanitizeExternalText(
        err instanceof Error ? redactSecretsForLog(err.message) : 'SMTP send failed.',
        240
      );
      if (!uncertain) {
        await deps.emailSenderStore.updateSenderStatus({
          workspaceId: params.workspaceId,
          senderId: record.id,
          status: 'error',
          lastError: safeErr,
        });
      }
      if (uncertain) {
        throw new EmailDeliveryError(
          504,
          'DELIVERY_TIMEOUT_UNKNOWN',
          `Delivery status uncertain for ${record.email}: connection timed out during send. Check Sent folder before retrying.`,
          true
        );
      }
      throw new EmailDeliveryError(
        502,
        'SMTP_SEND_FAILED',
        `Unable to deliver email through ${record.email} (${record.smtpHost || 'SMTP'}).`
      );
    } finally {
      transporter.close?.();
    }
  }

  let token = await resolveValidOAuthAccessToken(record, deps, false);
  if (record.provider === 'gmail') {
    const raw = buildMimeMessage({
      fromHeader: formattedFrom,
      to: cleanTo,
      subject: cleanSubject,
      body: cleanBody,
      attachments,
    });
    let resp: Response;
    try {
      resp = await deps.oauthFetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw }),
        }
      );
    } catch (err) {
      if (isAmbiguousPostDispatchError(err)) {
        throw new EmailDeliveryError(
          504,
          'DELIVERY_TIMEOUT_UNKNOWN',
          `Delivery status uncertain for ${record.email}: Gmail request timed out after dispatch. Check Sent folder before retrying.`,
          true
        );
      }
      throw new EmailDeliveryError(502, 'GMAIL_SEND_FAILED', `Gmail send failed for ${record.email}.`);
    }
    if (resp.status === 401) {
      token = await resolveValidOAuthAccessToken(record, deps, true);
      resp = await deps.oauthFetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw }),
        }
      );
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const revoked = resp.status === 401 || resp.status === 403;
      await deps.emailSenderStore.updateSenderStatus({
        workspaceId: params.workspaceId,
        senderId: record.id,
        status: revoked ? 'needs_reconnect' : 'error',
        lastError: sanitizeExternalText(`Gmail send error (${resp.status}): ${errText}`, 240),
      });
      throw new EmailDeliveryError(
        502,
        'GMAIL_SEND_FAILED',
        `Gmail send failed for ${record.email} (${resp.status}).`
      );
    }
    const json = (await resp.json().catch(() => ({}))) as { id?: string };
    return {
      provider: 'gmail',
      senderId: record.id,
      senderEmail: record.email,
      messageId: json.id || `gmail_${Date.now()}`,
      sentAt: new Date().toISOString(),
    };
  }

  // Outlook Graph /v1.0/me/sendMail
  const graphBody = {
    message: {
      subject: cleanSubject,
      body: { contentType: 'Text', content: cleanBody },
      toRecipients: [{ emailAddress: { address: cleanTo } }],
      ...(attachments.length > 0
        ? {
            attachments: attachments.map((att) => ({
              '@odata.type': '#microsoft.graph.fileAttachment',
              name: att.filename,
              contentType: att.mimeType,
              contentBytes: att.contentBase64,
            })),
          }
        : {}),
    },
    saveToSentItems: true,
  };
  let resp: Response;
  try {
    resp = await deps.oauthFetch('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(params.attemptId ? { 'client-request-id': params.attemptId.slice(0, 64) } : {}),
      },
      body: JSON.stringify(graphBody),
    });
  } catch (err) {
    if (isAmbiguousPostDispatchError(err)) {
      throw new EmailDeliveryError(
        504,
        'DELIVERY_TIMEOUT_UNKNOWN',
        `Delivery status uncertain for ${record.email}: Outlook request timed out after dispatch. Check Sent folder before retrying.`,
        true
      );
    }
    throw new EmailDeliveryError(502, 'OUTLOOK_SEND_FAILED', `Outlook send failed for ${record.email}.`);
  }
  if (resp.status === 401) {
    token = await resolveValidOAuthAccessToken(record, deps, true);
    resp = await deps.oauthFetch('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(graphBody),
    });
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const revoked = resp.status === 401 || resp.status === 403;
    await deps.emailSenderStore.updateSenderStatus({
      workspaceId: params.workspaceId,
      senderId: record.id,
      status: revoked ? 'needs_reconnect' : 'error',
      lastError: sanitizeExternalText(`Outlook send error (${resp.status}): ${errText}`, 240),
    });
    throw new EmailDeliveryError(
      502,
      'OUTLOOK_SEND_FAILED',
      `Outlook send failed for ${record.email} (${resp.status}).`
    );
  }
  const requestId =
    resp.headers?.get?.('request-id') ||
    resp.headers?.get?.('client-request-id') ||
    params.attemptId ||
    `outlook_${Date.now()}`;
  return {
    provider: 'outlook',
    senderId: record.id,
    senderEmail: record.email,
    messageId: requestId,
    sentAt: new Date().toISOString(),
  };
}

export async function syncContactEmailsUsingStoredSender(
  params: { workspaceId: string; senderId: string; contactEmail: string; actor?: EmailSenderActor },
  deps: EmailDeliveryDeps
) {
  const cleanEmail = sanitizeEmailHeaderValue(params.contactEmail, 200);
  if (!isValidEmailAddress(cleanEmail)) return [];
  const record = await deps.emailSenderStore.getSenderWithSecret(
    params.workspaceId,
    params.senderId
  );
  if (params.actor) {
    authorizeEmailSenderAccess(record, params.workspaceId, params.actor);
  } else if (!record) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Email sender account not found.');
  }
  if (!record) {
    throw new EmailDeliveryError(404, 'SENDER_NOT_FOUND', 'Email sender account not found.');
  }
  if (record.secret.kind === 'smtp') {
    return [];
  }

  const token = await resolveValidOAuthAccessToken(record, deps, false);
  if (record.provider === 'gmail') {
    const q = encodeURIComponent(`from:${cleanEmail} OR to:${cleanEmail}`);
    const listResp = await deps.oauthFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=5`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!listResp.ok) {
      throw new EmailDeliveryError(502, 'GMAIL_SYNC_FAILED', `Gmail sync failed (${listResp.status}).`);
    }
    const listData = (await listResp.json()) as {
      messages?: Array<{ id?: string; threadId?: string }>;
    };
    const items = [];
    for (const ref of (listData.messages || []).slice(0, 5)) {
      if (!ref.id) continue;
      const msgResp = await deps.oauthFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!msgResp.ok) continue;
      const detail = (await msgResp.json()) as {
        id?: string;
        threadId?: string;
        snippet?: string;
        payload?: { headers?: Array<{ name?: string; value?: string }> };
      };
      const headers = detail.payload?.headers || [];
      const getH = (n: string) =>
        headers.find((h) => h.name?.toLowerCase() === n.toLowerCase())?.value || '';
      items.push({
        id: detail.id || ref.id,
        threadId: detail.threadId || ref.threadId,
        subject: sanitizeExternalText(getH('Subject') || '(No Subject)', 240),
        from: sanitizeExternalText(getH('From'), 200),
        to: sanitizeExternalText(getH('To'), 200),
        date: sanitizeExternalText(getH('Date'), 80),
        snippet: sanitizeExternalText(detail.snippet || '', 400),
      });
    }
    return items;
  }

  const searchQuery = encodeURIComponent(`"${cleanEmail}"`);
  const resp = await deps.oauthFetch(
    `https://graph.microsoft.com/v1.0/me/messages?$search=${searchQuery}&$top=5&$select=id,subject,bodyPreview,receivedDateTime,from`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!resp.ok) {
    throw new EmailDeliveryError(502, 'OUTLOOK_SYNC_FAILED', `Outlook sync failed (${resp.status}).`);
  }
  const data = (await resp.json()) as {
    value?: Array<{
      id?: string;
      subject?: string;
      bodyPreview?: string;
      receivedDateTime?: string;
      from?: { emailAddress?: { address?: string } };
    }>;
  };
  return (data.value || []).map((item, idx) => ({
    id: item.id || `outlook_${idx}`,
    subject: sanitizeExternalText(item.subject || '(No Subject)', 240),
    from: sanitizeExternalText(item.from?.emailAddress?.address || '', 200),
    to: cleanEmail,
    date: sanitizeExternalText(item.receivedDateTime || '', 80),
    snippet: sanitizeExternalText(item.bodyPreview || '', 400),
  }));
}

export function buildStaffInvitationEmailContent(params: {
  baseUrl: string;
  workspaceId: string;
  workspaceName: string;
  invitedByEmail: string;
  recipientEmail: string;
  inviteCode: string;
  expiresAtIso?: string | null;
}): { subject: string; body: string; signupUrl: string } {
  const cleanWorkspace = sanitizeExternalText(params.workspaceName || 'Veylo CRM Workspace', 120);
  const signupUrl = `${params.baseUrl.replace(/\/+$/, '')}/signup?invite=${encodeURIComponent(
    params.inviteCode
  )}&workspaceId=${encodeURIComponent(params.workspaceId)}&email=${encodeURIComponent(
    params.recipientEmail
  )}`;
  const expiryLine = params.expiresAtIso
    ? `Expires: ${new Date(params.expiresAtIso).toUTCString()}`
    : 'Expires: 7 days from creation';

  const subject = `You're invited to join ${cleanWorkspace} on Veylo CRM`;
  const body = [
    `Hello,`,
    '',
    `${params.invitedByEmail || 'Your workspace admin'} has invited you (${params.recipientEmail}) to join ${cleanWorkspace} on Veylo CRM as a team member.`,
    '',
    `Invitation Code: ${params.inviteCode}`,
    `Workspace ID: ${params.workspaceId}`,
    `Join / Sign Up Link: ${signupUrl}`,
    expiryLine,
    '',
    'How to join:',
    `1. Open ${signupUrl}`,
    `2. Sign up (or sign in) using this exact email address: ${params.recipientEmail}`,
    '3. Verify your email address if prompted.',
    `4. Confirm your invitation code (${params.inviteCode}) to join ${cleanWorkspace}.`,
    '',
    'If you have questions, reply directly to this email.',
  ].join('\n');

  return { subject, body, signupUrl };
}
