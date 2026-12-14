export type AuthViewMode = 'login' | 'signup' | 'reset';

const SIGNUP_PATHS = new Set(['/signup', '/register']);
const LOGIN_PATHS = new Set(['/login', '/signin']);
const RESET_PATHS = new Set(['/reset', '/reset-password', '/forgot-password']);

export function normalizePathname(pathname: string): string {
  const cleaned = (pathname || '/').trim().toLowerCase().replace(/\/+$/, '');
  return cleaned || '/';
}

export function isDirectDemoLocation(pathname: string, search: string): boolean {
  const normalizedPath = normalizePathname(pathname);
  if (normalizedPath === '/live') return true;
  const params = new URLSearchParams(search || '');
  const demoVal = (params.get('demo') || '').trim().toLowerCase();
  return demoVal === '1' || demoVal === 'true';
}

export function buildLiveDemoUrl(): string {
  return '/live';
}

export function getAuthPathForMode(mode: AuthViewMode): string {
  if (mode === 'signup') return '/signup';
  if (mode === 'reset') return '/reset';
  return '/login';
}

export function isAuthPathname(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return SIGNUP_PATHS.has(normalized) || LOGIN_PATHS.has(normalized) || RESET_PATHS.has(normalized);
}

export function parseAuthRouteFromLocation(
  pathname: string,
  search: string,
  hash: string
): AuthViewMode | null {
  if (isDirectDemoLocation(pathname, search)) return null;

  const normalizedPath = normalizePathname(pathname);
  if (SIGNUP_PATHS.has(normalizedPath)) return 'signup';
  if (LOGIN_PATHS.has(normalizedPath)) return 'login';
  if (RESET_PATHS.has(normalizedPath)) return 'reset';

  const normalizedHash = (hash || '').replace(/^#/, '').trim().toLowerCase();
  if (normalizedHash === 'signup' || normalizedHash === 'login' || normalizedHash === 'reset') {
    return normalizedHash;
  }

  const params = new URLSearchParams(search || '');
  const inviteParam = params.get('invite')?.trim() || params.get('platformInvite')?.trim();
  if (inviteParam) {
    return 'signup';
  }

  return null;
}

export function buildAuthUrl(mode: AuthViewMode, search = ''): string {
  const params = new URLSearchParams(search || '');
  params.delete('demo');
  const query = params.toString();
  const base = getAuthPathForMode(mode);
  return query ? `${base}?${query}` : base;
}

export function buildWorkspaceExitAuthUrl(pathname: string, search = ''): string {
  const normalized = normalizePathname(pathname);
  const nextPath =
    isAuthPathname(normalized) || normalized === '/live' || normalized === '/dashboard'
      ? '/'
      : normalized;
  const params = new URLSearchParams(search || '');
  params.delete('demo');
  const query = params.toString();
  return query ? `${nextPath}?${query}` : nextPath;
}
