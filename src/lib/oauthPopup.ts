import { getAuthRequestHeaders } from './authHeaders';

export type PopupOAuthProvider =
  | 'onedrive'
  | 'outlook'
  | 'dropbox'
  | 'google-drive'
  | 'gmail-sender'
  | 'google-calendar'
  | 'microsoft-calendar';

export interface OAuthPopupSuccess {
  provider: PopupOAuthProvider;
  accessToken: string;
  expiresIn: number;
  accountEmail: string | null;
  senderId?: string | null;
}

export interface LaunchOAuthPopupOptions {
  workspaceId?: string;
  senderId?: string;
  label?: string;
}

export interface OAuthAvailabilityConfig {
  microsoftConfigured: boolean;
  dropboxConfigured: boolean;
  redirectUris: {
    onedrive: string;
    outlook: string;
    dropbox: string;
  };
}

export class OAuthSetupRequiredError extends Error {
  readonly provider: 'microsoft' | 'dropbox' | 'google';
  readonly redirectUri: string;
  readonly requiredSecrets: string[];

  constructor(params: {
    message: string;
    provider: 'microsoft' | 'dropbox' | 'google';
    redirectUri: string;
    requiredSecrets: string[];
  }) {
    super(params.message);
    this.name = 'OAuthSetupRequiredError';
    this.provider = params.provider;
    this.redirectUri = params.redirectUri;
    this.requiredSecrets = params.requiredSecrets;
  }
}

export async function fetchOAuthAvailability(
  fetchImpl: typeof fetch = fetch
): Promise<OAuthAvailabilityConfig | null> {
  try {
    const resp = await fetchImpl('/api/oauth/config');
    if (!resp.ok) return null;
    return (await resp.json()) as OAuthAvailabilityConfig;
  } catch {
    return null;
  }
}

export function isAllowedOAuthMessageOrigin(
  origin: string,
  expectedOrigin: string | undefined = typeof window !== 'undefined' ? window.location.origin : undefined
): boolean {
  if (!origin || !expectedOrigin) return false;
  if (origin === expectedOrigin) return true;
  const extraOriginsRaw =
    (typeof import.meta !== 'undefined' &&
      (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_OAUTH_ALLOWED_ORIGINS) ||
    '';
  const extraOrigins = extraOriginsRaw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (extraOrigins.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    const expectedParsed = new URL(expectedOrigin);
    const isLocalhost = (host: string) => host === 'localhost' || host === '127.0.0.1';
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLocalhost(parsed.hostname) &&
      isLocalhost(expectedParsed.hostname) &&
      parsed.port === expectedParsed.port
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function launchOAuthPopup(
  provider: PopupOAuthProvider,
  options: LaunchOAuthPopupOptions = {}
): Promise<OAuthPopupSuccess> {
  if (typeof window === 'undefined') {
    throw new Error('OAuth popup requires a browser environment.');
  }

  // Open synchronously within user-click call stack to avoid browser popup blockers.
  const popup = window.open(
    '',
    `veylo_oauth_${provider}`,
    'width=560,height=680,menubar=no,toolbar=no,status=no,resizable=yes,scrollbars=yes'
  );
  if (!popup) {
    throw new Error(
      'Popup blocked by your browser. Please allow popups for this site and click Connect again.'
    );
  }

  try {
    const qs = new URLSearchParams({ origin: window.location.origin });
    if (options.workspaceId) qs.set('workspaceId', options.workspaceId);
    if (options.senderId) qs.set('senderId', options.senderId);
    if (options.label) qs.set('label', options.label);

    const headers = await getAuthRequestHeaders(
      options.workspaceId ? { 'X-Workspace-Id': options.workspaceId } : {}
    );
    const authUrlEndpoint =
      provider === 'google-drive'
        ? `/api/byos/google/auth-url?${qs.toString()}`
        : provider === 'gmail-sender'
          ? `/api/email/senders/gmail/auth-url?${qs.toString()}`
          : provider === 'google-calendar'
            ? `/api/calendar/google/auth-url?${qs.toString()}`
            : provider === 'microsoft-calendar'
              ? `/api/calendar/microsoft/auth-url?${qs.toString()}`
              : `/api/oauth/${provider}/url?${qs.toString()}`;
    const resp = await fetch(authUrlEndpoint, {
      headers,
    });
    const data = (await resp.json().catch(() => ({}))) as {
      url?: string;
      error?: string;
      setupRequired?: boolean;
      provider?: 'microsoft' | 'dropbox' | 'google';
      redirectUri?: string;
      requiredSecrets?: string[];
    };

    if (!resp.ok || !data.url) {
      popup.close();
      if (data.setupRequired && data.provider && data.redirectUri) {
        throw new OAuthSetupRequiredError({
          message:
            data.error ||
            'OAuth credentials must be configured in Settings -> Secrets first.',
          provider: data.provider,
          redirectUri: data.redirectUri,
          requiredSecrets: data.requiredSecrets || [],
        });
      }
      throw new Error(data.error || `Unable to start ${provider} sign-in.`);
    }

    popup.location.href = data.url;
  } catch (err) {
    if (!popup.closed) popup.close();
    throw err;
  }

  return new Promise<OAuthPopupSuccess>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('message', handleMessage);
      window.clearInterval(closedCheckTimer);
      window.clearTimeout(timeoutTimer);
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== popup) return;
      if (!isAllowedOAuthMessageOrigin(event.origin)) return;
      const msg = event.data as
        | {
            type?: string;
            provider?: string;
            accessToken?: string;
            expiresIn?: number;
            accountEmail?: string | null;
            senderId?: string | null;
            error?: string;
          }
        | undefined;
      if (!msg || msg.provider !== provider) return;

      if (
        (msg.type === 'VEYLO_OAUTH_SUCCESS' || msg.type === 'KESTREL_OAUTH_SUCCESS') &&
        (msg.accessToken || msg.senderId)
      ) {
        settled = true;
        cleanup();
        resolve({
          provider,
          accessToken: msg.accessToken || 'server_managed',
          expiresIn: Number(msg.expiresIn) || 3500,
          accountEmail: typeof msg.accountEmail === 'string' ? msg.accountEmail : null,
          senderId: typeof msg.senderId === 'string' ? msg.senderId : null,
        });
      } else if (msg.type === 'VEYLO_OAUTH_ERROR' || msg.type === 'KESTREL_OAUTH_ERROR') {
        settled = true;
        cleanup();
        reject(new Error(msg.error || `Unable to connect ${provider}.`));
      }
    };

    const closedCheckTimer = window.setInterval(() => {
      if (settled) return;
      if (popup.closed) {
        settled = true;
        cleanup();
        reject(new Error('Sign-in popup was closed before finishing connection.'));
      }
    }, 400);

    const timeoutTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!popup.closed) popup.close();
      reject(new Error('Sign-in timed out. Please try connecting again.'));
    }, 180_000);

    window.addEventListener('message', handleMessage);
  });
}
