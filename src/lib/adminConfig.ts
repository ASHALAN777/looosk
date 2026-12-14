import type { IdTokenResult, User } from 'firebase/auth';
import type { PlatformOperatorRole } from '../types/crm';

export const DEFAULT_MASTER_ADMIN_HOST = 'masteradmin.veylocrm.com';
export const SUPER_ADMIN_EMAIL = 'alanricky111@gmail.com';

export function normalizeHostname(rawHost: string | undefined | null): string {
  const trimmed = String(rawHost || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket >= 0 ? trimmed.slice(0, endBracket + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

export function getMasterAdminHost(overrideHost?: string): string {
  const metaEnv =
    typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string | undefined> }).env
      ? (import.meta as { env?: Record<string, string | undefined> }).env
      : undefined;
  const procEnv = typeof process !== 'undefined' ? process.env : undefined;
  const candidate =
    overrideHost ??
    metaEnv?.VITE_MASTER_ADMIN_HOST ??
    procEnv?.VITE_MASTER_ADMIN_HOST ??
    DEFAULT_MASTER_ADMIN_HOST;
  return normalizeHostname(candidate) || DEFAULT_MASTER_ADMIN_HOST;
}

export function isLocalOrPreviewHostname(hostname: string | undefined | null): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === '::1' ||
    host.endsWith('.run.app')
  );
}

export function hasMasterAdminQueryOverride(search: string | undefined | null): boolean {
  if (!search) return false;
  try {
    const query = search.startsWith('?') ? search.slice(1) : search;
    return new URLSearchParams(query).get('masteradmin') === '1';
  } catch {
    return false;
  }
}

export function isMasterAdminHostRequest(params?: {
  hostname?: string | null;
  search?: string | null;
  expectedHost?: string;
}): boolean {
  const hostname =
    params?.hostname !== undefined
      ? params.hostname
      : typeof window !== 'undefined'
        ? window.location.hostname
        : '';
  const search =
    params?.search !== undefined
      ? params.search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  const normalizedHost = normalizeHostname(hostname);
  if (!normalizedHost) return false;
  const masterHost = getMasterAdminHost(params?.expectedHost);
  if (normalizedHost === masterHost) {
    return true;
  }
  return isLocalOrPreviewHostname(normalizedHost) && hasMasterAdminQueryOverride(search);
}

export function isMasterAdminContext(expectedHost?: string): boolean {
  if (typeof window === 'undefined') return false;
  return isMasterAdminHostRequest({
    hostname: window.location.hostname,
    search: window.location.search,
    expectedHost,
  });
}

/**
 * Cryptographic Firebase Auth Custom Claim check (`token.admin === true`).
 * Does NOT grant master admin privileges by client-side email alone.
 */
export function hasMasterAdminClaim(
  claims: Record<string, unknown> | IdTokenResult['claims'] | null | undefined
): boolean {
  return Boolean(claims && claims.admin === true);
}

export function isMasterAdminSession(
  user: User | null | undefined,
  tokenResult: Pick<IdTokenResult, 'claims'> | null | undefined
): boolean {
  if (!user || !user.emailVerified) return false;
  return hasMasterAdminClaim(tokenResult?.claims);
}

/**
 * Strictly restricts Master Admin subdomain & API control to verified `master_admin` (`admin === true`).
 */
export function canOperateMasterConsole(
  role: PlatformOperatorRole | null | undefined
): boolean {
  return role === 'master_admin';
}

export function canInviteOrDeletePlatformAdmins(
  role: PlatformOperatorRole | null | undefined
): boolean {
  return role === 'master_admin';
}

export function canDeletePlatformWorkspaces(
  role: PlatformOperatorRole | null | undefined
): boolean {
  return role === 'master_admin';
}
