import {
  GoogleAuthProvider,
  User,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
} from 'firebase/auth';
import { auth, createGoogleWorkspaceProvider, isFirebaseConfigured } from './firebase';

interface InMemoryGoogleTokenState {
  accessToken: string;
  expiresAtMs: number;
  connectedEmail: string | null;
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
  connectedEmail: string | null = auth?.currentUser?.email ?? null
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
} {
  if (!tokenState) {
    return {
      connected: false,
      expired: false,
      email: null,
      expiresAtMs: null,
    };
  }
  return {
    connected: !isGoogleTokenExpired(),
    expired: isGoogleTokenExpired(),
    email: tokenState.connectedEmail,
    expiresAtMs: tokenState.expiresAtMs,
  };
}

/**
 * Initiates client-side OAuth consent strictly for drive.file, gmail.send, and gmail.readonly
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
  const provider = createGoogleWorkspaceProvider();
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
      'Google did not return a Workspace access token. Please allow Drive & Gmail access in the popup.'
    );
  }
  const email = result.user.email ?? currentUser?.email ?? null;
  setInMemoryGoogleToken(accessToken, 3500, email);
  return { accessToken, email };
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
