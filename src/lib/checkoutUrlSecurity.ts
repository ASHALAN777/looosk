/**
 * Pure browser- and Node-safe Dodo Payments checkout URL validator.
 * Enforces HTTPS, forbids embedded credentials, and restricts redirects strictly
 * to explicitly approved Dodo Payments checkout hostnames.
 */
export const APPROVED_DODO_CHECKOUT_HOSTS: ReadonlySet<string> = new Set([
  'checkout.dodopayments.com',
  'test.checkout.dodopayments.com',
  'live.dodopayments.com',
  'test.dodopayments.com',
  'pay.dodopayments.com',
]);

export function validateDodoCheckoutUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new Error('Checkout URL must be a valid HTTPS URL.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('Checkout URL is empty or exceeds maximum length.');
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error('Checkout URL contains invalid control characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Checkout URL is malformed.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Checkout URL must use HTTPS.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Checkout URL must not contain embedded credentials.');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('Checkout URL must not specify a non-standard port.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!APPROVED_DODO_CHECKOUT_HOSTS.has(host)) {
    throw new Error(`Untrusted checkout host: ${host || 'unknown'}.`);
  }
  return parsed.toString();
}

export function isApprovedDodoCheckoutUrl(rawUrl: unknown): boolean {
  try {
    validateDodoCheckoutUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}
