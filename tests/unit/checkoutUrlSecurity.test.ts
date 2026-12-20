import { describe, expect, it } from 'vitest';
import {
  APPROVED_DODO_CHECKOUT_HOSTS,
  isApprovedDodoCheckoutUrl,
  validateDodoCheckoutUrl,
} from '../../src/lib/checkoutUrlSecurity';

describe('Dodo Checkout URL Security Allowlist', () => {
  it('accepts every explicitly allowlisted HTTPS Dodo checkout host', () => {
    for (const host of APPROVED_DODO_CHECKOUT_HOSTS) {
      const candidate = `https://${host}/session/sess_123?ref=abc`;
      expect(validateDodoCheckoutUrl(candidate)).toBe(candidate);
      expect(isApprovedDodoCheckoutUrl(candidate)).toBe(true);
    }

    // Explicit default HTTPS port 443 normalizes cleanly
    expect(
      validateDodoCheckoutUrl('https://checkout.dodopayments.com:443/session/abc')
    ).toBe('https://checkout.dodopayments.com/session/abc');
  });

  it('rejects hostile, non-HTTPS, lookalike, credential-bearing, port-shifted, and malformed URLs', () => {
    const hostileUrls: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      12345,
      'http://checkout.dodopayments.com/session/sess_1',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://evil.example/phish',
      'https://checkout.dodopayments.com.evil.com/session/sess_1',
      'https://fake-checkout.dodopayments.com/session/sess_1',
      'https://user:pass@checkout.dodopayments.com/session/sess_1',
      'https://checkout.dodopayments.com:8443/session/sess_1',
      'https://checkout.dodopayments.com/session/abc\r\nInjected: 1',
      `https://checkout.dodopayments.com/${'a'.repeat(2100)}`,
      'not-a-valid-url',
    ];

    for (const raw of hostileUrls) {
      expect(() => validateDodoCheckoutUrl(raw)).toThrow();
      expect(isApprovedDodoCheckoutUrl(raw)).toBe(false);
    }
  });
});
