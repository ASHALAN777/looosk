export type BrowserStorageKind = 'local' | 'session';

export const VEYLO_STORAGE_KEYS = {
  crmLocalState: 'veylo_crm_local_v1',
  sidebarCollapsed: 'veylo_sidebar_collapsed',
  darkMode: 'veylo_dark_mode',
  dismissedAnnouncements: 'veylo_dismissed_announcements_v1',
  demoDashboardLayout: 'veylo_demo_dashboard_layout',
  pendingInviteCode: 'veylo_pending_invite_code',
  pendingPlatformInviteCode: 'veylo_pending_platform_invite_code',
  oauthRedirectPending: 'veylo_oauth_redirect_pending',
  onboardingCachePrefix: 'veylo_onboarding_state_',
  expiryBannerDismissedPrefix: 'veylo_expiry_banner_dismissed_',
  chunkReloadGuard: 'veylo_chunk_reload_guard',
  perfMetrics: 'veylo_perf_metrics',
  loginLoggedPrefix: 'veylo_login_logged_',
  pendingSignupPrefix: 'veylo_pending_signup_',
} as const;

export const LEGACY_KESTREL_STORAGE_KEYS = {
  crmLocalState: 'kestrel_crm_local_v1',
  sidebarCollapsed: 'kestrel_sidebar_collapsed',
  demoDashboardLayout: 'kestrel_demo_dashboard_layout',
  pendingInviteCode: 'kestrel_pending_invite_code',
  pendingPlatformInviteCode: 'kestrel_pending_platform_invite_code',
  oauthRedirectPending: 'kestrel_oauth_redirect_pending',
  onboardingCachePrefix: 'kestrel_onboarding_state_',
  expiryBannerDismissedPrefix: 'kestrel_expiry_banner_dismissed_',
  chunkReloadGuard: 'kestrel_chunk_reload_guard',
  perfMetrics: 'kestrel_perf_metrics',
  loginLoggedPrefix: 'kestrel_login_logged_',
  pendingSignupPrefix: 'kestrel_pending_signup_',
} as const;

function getStorageArea(kind: BrowserStorageKind): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Reads from the primary `veylo_*` key first, falling back non-destructively to
 * the legacy `kestrel_*` key when present and hydrating the new key without
 * deleting the legacy key.
 */
export function readStorageWithLegacyFallback(
  kind: BrowserStorageKind,
  primaryKey: string,
  legacyKey?: string
): string | null {
  const area = getStorageArea(kind);
  if (!area) return null;
  try {
    const primaryValue = area.getItem(primaryKey);
    if (primaryValue !== null) {
      return primaryValue;
    }
    if (!legacyKey || legacyKey === primaryKey) {
      return null;
    }
    const legacyValue = area.getItem(legacyKey);
    if (legacyValue !== null) {
      try {
        area.setItem(primaryKey, legacyValue);
      } catch {
        // Ignore quota errors while hydrating primary key; still return legacy value
      }
      return legacyValue;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeStorageKey(
  kind: BrowserStorageKind,
  primaryKey: string,
  value: string
): void {
  const area = getStorageArea(kind);
  if (!area) return;
  try {
    area.setItem(primaryKey, value);
  } catch {
    // Ignore storage quota or restricted session errors
  }
}

export function removeStorageKeys(
  kind: BrowserStorageKind,
  primaryKey: string,
  legacyKey?: string
): void {
  const area = getStorageArea(kind);
  if (!area) return;
  try {
    area.removeItem(primaryKey);
    if (legacyKey && legacyKey !== primaryKey) {
      area.removeItem(legacyKey);
    }
  } catch {
    // Ignore storage errors
  }
}
