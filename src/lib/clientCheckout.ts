import { auth } from './firebase';
import { getAuthRequestHeaders } from './authHeaders';
import {
  BillingTierId,
  EntitlementBillingCategory,
  ExtraSeatBillingCycle,
} from './billingPlans';
import { validateDodoCheckoutUrl } from './checkoutUrlSecurity';

export interface DodoCheckoutClientParams {
  workspaceId: string;
  tier?: BillingTierId;
  addonType?: 'plan' | 'extra_seats';
  extraSeats?: number;
  extraSeatPackCount?: 0 | 1 | 5 | 10;
  billingCycle?: ExtraSeatBillingCycle;
  billingCategory?: EntitlementBillingCategory;
  overrideCurrentPass?: boolean;
  targetEntitlementId?: string;
  idToken?: string;
}

export interface DodoCheckoutSessionResult {
  checkoutUrl: string;
  checkout_url: string;
  sessionId: string | null;
}

/**
 * Request a Dodo Payments checkout session from the backend.
 * Calls /api/billing/create-checkout with fallback to /api/billing/dodo/checkout.
 * Authenticates with the Firebase ID token in the Bearer Authorization header.
 */
export async function requestDodoCheckoutSession(
  params: DodoCheckoutClientParams
): Promise<DodoCheckoutSessionResult> {
  let token = params.idToken?.trim();
  if (!token && auth && auth.currentUser) {
    try {
      token = await auth.currentUser.getIdToken();
    } catch {
      // Fall through to auth headers
    }
  }
  if (!token) {
    const authHeaders = await getAuthRequestHeaders();
    const bearer = authHeaders.Authorization || authHeaders.authorization;
    if (bearer && /^Bearer\s+/i.test(bearer)) {
      token = bearer.replace(/^Bearer\s+/i, '').trim();
    }
  }

  if (!token) {
    throw new Error('Sign in with a verified account to proceed to checkout.');
  }

  const resolvedCycle: ExtraSeatBillingCycle | undefined =
    params.billingCycle ??
    (params.billingCategory === 'monthly'
      ? '30d'
      : params.billingCategory === 'multi_year'
        ? 'multi-year'
        : undefined);

  const idempotencyKey =
    typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : `chk_${params.workspaceId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const payload = {
    workspaceId: params.workspaceId,
    tier: params.tier,
    addonType: params.addonType ?? 'plan',
    ...(params.extraSeats !== undefined ? { extraSeats: params.extraSeats } : {}),
    ...(params.extraSeatPackCount !== undefined
      ? { extraSeatPackCount: params.extraSeatPackCount }
      : {}),
    ...(resolvedCycle ? { billingCycle: resolvedCycle } : {}),
    ...(params.billingCategory ? { billingCategory: params.billingCategory } : {}),
    ...(params.overrideCurrentPass !== undefined
      ? { overrideCurrentPass: params.overrideCurrentPass }
      : {}),
    ...(params.targetEntitlementId ? { targetEntitlementId: params.targetEntitlementId } : {}),
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'Idempotency-Key': idempotencyKey,
  };

  // Attempt POST /api/billing/create-checkout first, fallback to /api/billing/dodo/checkout
  let resp = await fetch('/api/billing/create-checkout', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (resp.status === 404) {
    resp = await fetch('/api/billing/dodo/checkout', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  }

  const data = (await resp.json().catch(() => ({}))) as {
    checkoutUrl?: string;
    checkout_url?: string;
    sessionId?: string | null;
    error?: string;
  };

  const redirectUrl = data.checkoutUrl || data.checkout_url;
  if (!resp.ok || !redirectUrl) {
    throw new Error(data.error || 'Online checkout is being activated. Please contact support.');
  }

  const safeCheckoutUrl = validateDodoCheckoutUrl(redirectUrl);

  return {
    checkoutUrl: safeCheckoutUrl,
    checkout_url: safeCheckoutUrl,
    sessionId: data.sessionId ?? null,
  };
}
