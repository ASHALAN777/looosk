import type { EmailProviderId } from '../types/crm';
import { getAuthRequestHeaders } from './authHeaders';
import { getValidGoogleToken } from './googleWorkspaceAuth';
import { launchOAuthPopup } from './oauthPopup';
import { sanitizeEmailHeaderValue, sanitizeExternalText } from './sanitization';

export interface EmailMessageInput {
  to: string;
  subject: string;
  body: string;
  fromName?: string;
}

export interface EmailSendResult {
  provider: EmailProviderId;
  messageId: string;
  sentAt: string;
}

export interface SyncedEmailItem {
  id: string;
  threadId?: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
}

export interface SmtpSettingsConfig {
  preset: 'zoho-in' | 'zoho-global' | 'custom';
  host: string;
  port: 465 | 587 | 2525;
  username: string;
  fromEmail: string;
  fromName: string;
  appPassword: string;
}

export const SMTP_PRESETS: Record<
  SmtpSettingsConfig['preset'],
  { label: string; host: string; port: 465 | 587 | 2525 }
> = {
  'zoho-in': { label: 'Zoho Mail India', host: 'smtp.zoho.in', port: 465 },
  'zoho-global': { label: 'Zoho Mail Global', host: 'smtp.zoho.com', port: 465 },
  custom: { label: 'Custom Domain / SMTP', host: '', port: 587 },
};

export interface EmailProvider {
  readonly id: EmailProviderId;
  readonly label: string;
  isConfigured(): boolean;
  sendEmail(message: EmailMessageInput): Promise<EmailSendResult>;
  syncContactEmails(contactEmail: string): Promise<SyncedEmailItem[]>;
}

let inMemoryOutlookEmailToken: string | null = null;
let inMemoryOutlookEmailAddress: string | null = null;
let inMemorySmtpConfig: SmtpSettingsConfig | null = null;

export function setOutlookEmailToken(
  token: string | null,
  accountEmail?: string | null
): void {
  const clean = token?.trim() || null;
  inMemoryOutlookEmailToken = clean;
  if (!clean) {
    inMemoryOutlookEmailAddress = null;
  } else if (accountEmail !== undefined) {
    inMemoryOutlookEmailAddress = accountEmail?.trim() || null;
  }
}

export function getOutlookEmailToken(): string | null {
  return inMemoryOutlookEmailToken;
}

export function getOutlookAccountEmail(): string | null {
  return inMemoryOutlookEmailAddress;
}

export async function connectOutlookEmailWithPopup(): Promise<{
  accountEmail: string | null;
}> {
  const result = await launchOAuthPopup('outlook');
  setOutlookEmailToken(result.accessToken, result.accountEmail);
  return { accountEmail: result.accountEmail };
}

export function disconnectOutlookEmail(): void {
  setOutlookEmailToken(null, null);
}

export function setSmtpRuntimeConfig(config: SmtpSettingsConfig | null): void {
  inMemorySmtpConfig = config;
}

export function getSmtpRuntimeConfig(): SmtpSettingsConfig | null {
  return inMemorySmtpConfig;
}

function encodeBase64UrlUtf8(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function buildRfc2822RawEmail(input: EmailMessageInput): string {
  const to = sanitizeEmailHeaderValue(input.to, 200);
  const subject = sanitizeEmailHeaderValue(input.subject, 300);
  const cleanBody = sanitizeExternalText(input.body, 20_000);
  const lines = [
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    cleanBody,
  ];
  return encodeBase64UrlUtf8(lines.join('\r\n'));
}

export function createGmailEmailProvider(fetchImpl: typeof fetch = fetch): EmailProvider {
  return {
    id: 'gmail',
    label: 'Gmail',
    isConfigured() {
      return Boolean(getValidGoogleToken());
    },
    async sendEmail(message: EmailMessageInput): Promise<EmailSendResult> {
      const token = getValidGoogleToken();
      if (!token) {
        throw new Error('Connect Google Workspace (Gmail) before sending emails.');
      }
      const raw = buildRfc2822RawEmail(message);
      const resp = await fetchImpl(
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
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`Gmail send failed (${resp.status}): ${errText.slice(0, 140)}`);
      }
      const data = (await resp.json()) as { id?: string };
      return {
        provider: 'gmail',
        messageId: data.id || `gmail_${Date.now()}`,
        sentAt: new Date().toISOString(),
      };
    },
    async syncContactEmails(contactEmail: string): Promise<SyncedEmailItem[]> {
      const token = getValidGoogleToken();
      if (!token) {
        throw new Error('Connect Google Workspace (Gmail) to sync recent emails.');
      }
      const cleanEmail = sanitizeEmailHeaderValue(contactEmail, 200);
      if (!cleanEmail) return [];

      const q = encodeURIComponent(`from:${cleanEmail} OR to:${cleanEmail}`);
      const listResp = await fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=5`,
        {
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!listResp.ok) {
        throw new Error(`Gmail search failed (${listResp.status}).`);
      }
      const listData = (await listResp.json()) as {
        messages?: Array<{ id?: string; threadId?: string }>;
      };
      const items: SyncedEmailItem[] = [];
      for (const msgRef of (listData.messages || []).slice(0, 5)) {
        if (!msgRef.id) continue;
        const msgResp = await fetchImpl(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgRef.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`,
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (!msgResp.ok) continue;
        const detail = (await msgResp.json()) as {
          id?: string;
          threadId?: string;
          snippet?: string;
          payload?: {
            headers?: Array<{ name?: string; value?: string }>;
          };
        };
        const headers = detail.payload?.headers || [];
        const getHeader = (name: string) =>
          headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

        items.push({
          id: detail.id || msgRef.id,
          threadId: detail.threadId || msgRef.threadId,
          subject: sanitizeExternalText(getHeader('Subject') || '(No Subject)', 240),
          from: sanitizeExternalText(getHeader('From'), 200),
          to: sanitizeExternalText(getHeader('To'), 200),
          date: sanitizeExternalText(getHeader('Date'), 80),
          snippet: sanitizeExternalText(detail.snippet || '', 400),
        });
      }
      return items;
    },
  };
}

export function createOutlookEmailProvider(fetchImpl: typeof fetch = fetch): EmailProvider {
  return {
    id: 'outlook',
    label: 'Microsoft Outlook / 365',
    isConfigured() {
      return Boolean(inMemoryOutlookEmailToken);
    },
    async sendEmail(message: EmailMessageInput): Promise<EmailSendResult> {
      if (!inMemoryOutlookEmailToken) {
        throw new Error('Connect Microsoft Outlook / 365 (Mail.Send) before sending.');
      }
      const to = sanitizeEmailHeaderValue(message.to, 200);
      const subject = sanitizeEmailHeaderValue(message.subject, 300);
      const body = sanitizeExternalText(message.body, 20_000);

      const resp = await fetchImpl('https://graph.microsoft.com/v1.0/me/sendMail', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${inMemoryOutlookEmailToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            subject,
            body: { contentType: 'Text', content: body },
            toRecipients: [{ emailAddress: { address: to } }],
          },
          saveToSentItems: true,
        }),
      });
      if (!resp.ok) {
        throw new Error(`Microsoft Outlook send failed (${resp.status}).`);
      }
      return {
        provider: 'outlook',
        messageId: `outlook_${Date.now()}`,
        sentAt: new Date().toISOString(),
      };
    },
    async syncContactEmails(contactEmail: string): Promise<SyncedEmailItem[]> {
      if (!inMemoryOutlookEmailToken) {
        throw new Error('Connect Microsoft Outlook / 365 (Mail.Read) to sync emails.');
      }
      const cleanEmail = sanitizeEmailHeaderValue(contactEmail, 200);
      if (!cleanEmail) return [];
      const searchQuery = encodeURIComponent(`"${cleanEmail}"`);
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/messages?$search=${searchQuery}&$top=5&$select=id,subject,bodyPreview,receivedDateTime,from`,
        {
          headers: { Authorization: `Bearer ${inMemoryOutlookEmailToken}` },
        }
      );
      if (!resp.ok) {
        throw new Error(`Outlook mail sync failed (${resp.status}).`);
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
    },
  };
}

export function createSmtpEmailProvider(fetchImpl: typeof fetch = fetch): EmailProvider {
  return {
    id: 'smtp',
    label: 'Custom SMTP / Zoho Mail',
    isConfigured() {
      return Boolean(
        inMemorySmtpConfig &&
          inMemorySmtpConfig.host.trim() &&
          inMemorySmtpConfig.username.trim() &&
          inMemorySmtpConfig.appPassword.trim()
      );
    },
    async sendEmail(message: EmailMessageInput): Promise<EmailSendResult> {
      const cfg = inMemorySmtpConfig;
      if (!cfg || !cfg.host.trim() || !cfg.username.trim() || !cfg.appPassword.trim()) {
        throw new Error('Configure SMTP host, email, and app password in Settings → Integrations first.');
      }
      const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const resp = await fetchImpl('/api/email/smtp-send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          host: cfg.host.trim(),
          port: cfg.port,
          username: cfg.username.trim(),
          fromEmail: cfg.fromEmail.trim() || cfg.username.trim(),
          fromName: message.fromName || cfg.fromName,
          appPassword: cfg.appPassword,
          to: sanitizeEmailHeaderValue(message.to, 200),
          subject: sanitizeEmailHeaderValue(message.subject, 300),
          body: sanitizeExternalText(message.body, 20_000),
        }),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        messageId?: string;
        error?: string;
      };
      if (!resp.ok || !json.ok) {
        throw new Error(json.error || `SMTP send failed (${resp.status}).`);
      }
      return {
        provider: 'smtp',
        messageId: json.messageId || `smtp_${Date.now()}`,
        sentAt: new Date().toISOString(),
      };
    },
    async syncContactEmails(): Promise<SyncedEmailItem[]> {
      return [];
    },
  };
}

export function createEmailProvider(
  providerId: EmailProviderId,
  fetchImpl: typeof fetch = fetch
): EmailProvider {
  switch (providerId) {
    case 'outlook':
      return createOutlookEmailProvider(fetchImpl);
    case 'smtp':
      return createSmtpEmailProvider(fetchImpl);
    case 'gmail':
    default:
      return createGmailEmailProvider(fetchImpl);
  }
}
