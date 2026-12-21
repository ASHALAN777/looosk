import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
  mergeWhatsAppTokens,
  normalizeWhatsAppPhone,
} from '../../src/lib/whatsapp';

describe('WhatsApp Manual Copy-and-Open Utility', () => {
  it('normalizes international and local phone numbers cleanly into E.164 digits', () => {
    expect(normalizeWhatsAppPhone('+1 (415) 555-0199')).toBe('14155550199');
    expect(normalizeWhatsAppPhone('0091 98765-43210')).toBe('919876543210');
    expect(normalizeWhatsAppPhone('4155550199', '+1')).toBe('14155550199');
    expect(normalizeWhatsAppPhone('09876543210', '+91')).toBe('919876543210');
    expect(normalizeWhatsAppPhone('')).toBeNull();
    expect(normalizeWhatsAppPhone('123')).toBeNull();
    expect(normalizeWhatsAppPhone('12345678901234567890')).toBeNull();
  });

  it('merges contact/deal personalization tokens cleanly and builds https://wa.me URLs', () => {
    const merged = mergeWhatsAppTokens('Hi {{firstName}} from {{company}}, checking on {{dealTitle}}.', {
      firstName: 'Jordan',
      companyName: 'Acme Corp',
      dealTitle: 'Enterprise Q3',
    });
    expect(merged).toBe('Hi Jordan from Acme Corp, checking on Enterprise Q3.');

    const url = buildWhatsAppLaunchUrl({
      phone: '+1 (415) 555-0199',
      message: 'Hi {{firstName}}, quick update!',
      tokens: { firstName: 'Jordan' },
    });
    expect(url).toBe('https://wa.me/14155550199?text=Hi%20Jordan%2C%20quick%20update!');

    expect(
      buildWhatsAppLaunchUrl({
        phone: 'invalid',
        message: 'Hello',
      })
    ).toBeNull();
  });

  it('formats international display phones and contact cards cleanly and exposes exact manual send notice', () => {
    expect(formatWhatsAppDisplayPhone('+14155550199')).toBe('+1 415 555 0199');
    expect(formatWhatsAppDisplayPhone('+919876543210')).toBe('+91 98765 43210');

    const details = formatWhatsAppContactDetails({
      firstName: 'Jordan',
      lastName: 'Blake',
      jobTitle: 'VP Engineering',
      companyName: 'Acme Corp',
      email: 'jordan@acme.test',
      phone: '+14155550199',
    });
    expect(details).toContain('Jordan Blake');
    expect(details).toContain('VP Engineering · Acme Corp');
    expect(details).toContain('+1 415 555 0199');

    expect(WHATSAPP_MANUAL_SEND_NOTICE).toBe(
      'WhatsApp will open with your message prepared. Review and send it manually.'
    );
  });
});
