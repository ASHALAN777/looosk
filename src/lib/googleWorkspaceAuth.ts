import {
  GoogleAuthProvider,
  User,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
} from 'firebase/auth';
import {
  auth,
  createGoogleDriveByosProvider,
  createGoogleGmailProvider,
  isFirebaseConfigured,
} from './firebase';
import { getAuthRequestHeaders } from './authHeaders';
import { launchOAuthPopup } from './oauthPopup';

interface InMemoryGoogleTokenState {
  accessToken: string;
  expiresAtMs: number;
  connectedEmail: string | null;
  grantedScopes: Array<'drive' | 'gmail'>;
}

const EXPIRY_BUFFER_MS = 60_000;
let tokenState: InMemoryGoogleTokenState | null = null;
let authListenerBound = false;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeGoogleWorkspaceAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function bindGoogleAuthToFirebaseUser(): void {
  if (authListenerBound || !isFirebaseConfigured || !auth) return;
  authListenerBound = true;
  onAuthStateChanged(auth, (user: User | null) => {
    if (!user) {
      clearInMemoryGoogleToken();
    }
  });
}

export function setInMemoryGoogleToken(
  accessToken: string,
  expiresInSec = 3500,
  connectedEmail: string | null = auth?.currentUser?.email ?? null,
  grantedScopes: Array<'drive' | 'gmail'> = ['drive']
): void {
  const clean = accessToken.trim();
  if (!clean) {
    clearInMemoryGoogleToken();
    return;
  }
  const safeTtlMs = Math.max(60, Number(expiresInSec) || 3500) * 1000;
  tokenState = {
    accessToken: clean,
    expiresAtMs: Date.now() + safeTtlMs,
    connectedEmail,
    grantedScopes,
  };
  notifyListeners();
}

export function clearInMemoryGoogleToken(): void {
  if (tokenState !== null) {
    tokenState = null;
    notifyListeners();
  }
}

export function isGoogleTokenExpired(nowMs = Date.now()): boolean {
  if (!tokenState || !tokenState.accessToken) return true;
  return nowMs >= tokenState.expiresAtMs - EXPIRY_BUFFER_MS;
}

export function getValidGoogleToken(nowMs = Date.now()): string | null {
  if (isGoogleTokenExpired(nowMs)) return null;
  return tokenState?.accessToken ?? null;
}

export function getGoogleWorkspaceConnectionInfo(): {
  connected: boolean;
  expired: boolean;
  email: string | null;
  expiresAtMs: number | null;
  grantedScopes: Array<'drive' | 'gmail'>;
} {
  if (!tokenState) {
    return {
      connected: false,
      expired: false,
      email: null,
      expiresAtMs: null,
      grantedScopes: [],
    };
  }
  return {
    connected: !isGoogleTokenExpired(),
    expired: isGoogleTokenExpired(),
    email: tokenState.connectedEmail,
    expiresAtMs: tokenState.expiresAtMs,
    grantedScopes: tokenState.grantedScopes,
  };
}

/**
 * Initiates least-privilege client-side OAuth consent strictly for Google Drive BYOS (drive.file)
 * and stores the resulting short-lived access token exclusively in module memory.
 */
export async function connectGoogleWorkspace(): Promise<{
  accessToken: string;
  email: string | null;
}> {
  if (!isFirebaseConfigured || !auth) {
    throw new Error('Firebase client environment variables (VITE_FIREBASE_*) are not configured.');
  }
  bindGoogleAuthToFirebaseUser();
  const provider = createGoogleDriveByosProvider();
  const currentUser = auth.currentUser;

  const result = currentUser
    ? await reauthenticateWithPopup(currentUser, provider).catch(async () =>
        signInWithPopup(auth, provider)
      )
    : await signInWithPopup(auth, provider);

  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken;
  if (!accessToken) {
    throw new Error(
      'Google did not return a Drive access token. Please allow Drive access in the popup.'
    );
  }
  const email = result.user.email ?? currentUser?.email ?? null;
  setInMemoryGoogleToken(accessToken, 3500, email, ['drive']);
  return { accessToken, email };
}

/**
 * Separate opt-in consent strictly for optional Gmail outreach actions (gmail.send / gmail.readonly).
 */
export async function connectGoogleGmail(): Promise<{
  accessToken: string;
  email: string | null;
}> {
  if (!isFirebaseConfigured || !auth) {
    throw new Error('Firebase client environment variables (VITE_FIREBASE_*) are not configured.');
  }
  bindGoogleAuthToFirebaseUser();
  const provider = createGoogleGmailProvider();
  const currentUser = auth.currentUser;

  const result = currentUser
    ? await reauthenticateWithPopup(currentUser, provider).catch(async () =>
        signInWithPopup(auth, provider)
      )
    : await signInWithPopup(auth, provider);

  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken;
  if (!accessToken) {
    throw new Error(
      'Google did not return a Gmail access token. Please allow Gmail access in the popup.'
    );
  }
  const email = result.user.email ?? currentUser?.email ?? null;
  const existingScopes = tokenState?.grantedScopes ?? [];
  const mergedScopes: Array<'drive' | 'gmail'> = Array.from(new Set([...existingScopes, 'gmail']));
  setInMemoryGoogleToken(accessToken, 3500, email, mergedScopes);
  return { accessToken, email };
}

let googleRefreshInFlight: Promise<{
  accessToken: string;
  expiresIn: number;
  email: string | null;
}> | null = null;

/**
 * Silently obtains a fresh short-lived Google Drive access_token from the server-side
 * encrypted refresh_token store without opening any browser popup.
 */
export async function refreshGoogleDriveAccessToken(
  fetchImpl: typeof fetch = fetch
): Promise<{ accessToken: string; expiresIn: number; email: string | null }> {
  if (googleRefreshInFlight) {
    return googleRefreshInFlight;
  }

  const run = (async () => {
    const authHeaders = await getAuthRequestHeaders();
    const hasBearer = Boolean(authHeaders.Authorization || authHeaders.authorization);
    if (!hasBearer) {
      clearInMemoryGoogleToken();
      throw new Error('Sign in with a verified account to sync Google Drive.');
    }

    const resp = await fetchImpl('/api/byos/google/token', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      accessToken?: string;
      expiresIn?: number;
      email?: string | null;
      error?: string;
      code?: string;
    };

    if (!resp.ok || !data.accessToken) {
      clearInMemoryGoogleToken();
      throw new Error(
        data.error || `Google Drive token refresh failed (${resp.status}).`
      );
    }

    const email = data.email ?? auth?.currentUser?.email ?? null;
    const expiresIn = Number(data.expiresIn) || 3500;
    setInMemoryGoogleToken(data.accessToken, expiresIn, email);
    return {
      accessToken: data.accessToken,
      expiresIn,
      email,
    };
  })();

  googleRefreshInFlight = run;
  try {
    return await run;
  } finally {
    googleRefreshInFlight = null;
  }
}

/**
 * Launches the server-side PKCE Google Drive OAuth popup (access_type=offline, prompt=consent)
 * when connecting for the first time or after disconnecting/revoking access.
 */
export async function launchGoogleDriveOAuthPopup(workspaceId?: string): Promise<{
  accessToken: string;
  expiresIn: number;
  email: string | null;
}> {
  const res = await launchOAuthPopup('google-drive', workspaceId ? { workspaceId } : {});
  const email = res.accountEmail ?? auth?.currentUser?.email ?? null;
  setInMemoryGoogleToken(res.accessToken, res.expiresIn, email);
  return {
    accessToken: res.accessToken,
    expiresIn: res.expiresIn,
    email,
  };
}

/**
 * Clears the server-side encrypted Google Drive refresh_token and revokes the in-memory token.
 */
export async function disconnectGoogleDriveServerSession(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): Promise<void> {
  try {
    const authHeaders = await getAuthRequestHeaders(
      workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
    );
    if (authHeaders.Authorization || authHeaders.authorization) {
      await fetchImpl('/api/byos/google/disconnect', {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(workspaceId ? { workspaceId } : {}),
      }).catch(() => undefined);
    }
  } catch {
    // Best-effort server token cleanup
  }
  await revokeGoogleWorkspaceAccess(fetchImpl);
}

/**
 * Revokes the in-memory Google OAuth token at Google OAuth2 endpoint and wipes memory state.
 */
export async function revokeGoogleWorkspaceAccess(
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const token = tokenState?.accessToken;
  clearInMemoryGoogleToken();
  if (!token) return;
  try {
    await fetchImpl('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `token=${encodeURIComponent(token)}`,
    });
  } catch {
    // Local in-memory token is already wiped
  }
}
