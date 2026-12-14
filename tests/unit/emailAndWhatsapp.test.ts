import { describe, expect, it, vi } from 'vitest';
import {
  buildRfc2822RawEmail,
  createEmailProvider,
  setOutlookEmailToken,
  setSmtpRuntimeConfig,
} from '../../src/lib/emailProviders';
import {
  clearInMemoryGoogleToken,
  setInMemoryGoogleToken,
} from '../../src/lib/googleWorkspaceAuth';
import {
  buildWhatsAppLaunchUrl,
  mergeWhatsAppTokens,
  normalizeWhatsAppPhone,
} from '../../src/lib/whatsapp';

describe('Zero-Fee WhatsApp Links & Multi-Provider Email Adapters', () => {
  it('normalizes phone numbers, merges template tokens safely, and builds wa.me URLs', () => {
    expect(normalizeWhatsAppPhone('(206) 555-0144', '+1')).toBe('12065550144');
    expect(normalizeWhatsAppPhone('+44 7700 900077', '+1')).toBe('447700900077');
    expect(normalizeWhatsAppPhone('09876543210', '+91')).toBe('919876543210');
    expect(normalizeWhatsAppPhone('abc', '+1')).toBeNull();

    const merged = mergeWhatsAppTokens(
      'Hi {{firstName}} from {{company}}, quote {{quoteNumber}} is {{amountDue}}.',
      {
        firstName: 'Maya',
        companyName: 'Harbor Roasters',
        quoteNumber: 'QT-1042',
        amountDue: '$1,250',
      }
    );
    expect(merged).toBe('Hi Maya from Harbor Roasters, quote QT-1042 is $1,250.');

    const url = buildWhatsAppLaunchUrl({
      phone: '9876543210',
      defaultCountryCode: '+91',
      message: 'Hello {{firstName}}',
      tokens: { firstName: 'Riya' },
    });
    expect(url).toBe('https://wa.me/919876543210?text=Hello%20Riya');
  });

  it('rejects header injection in RFC-2822 raw email and routes Gmail, Outlook, and SMTP adapters cleanly', async () => {
    expect(() =>
      buildRfc2822RawEmail({
        to: 'maya@example.com\r\nBcc: evil@attacker.com',
        subject: 'Quote',
        body: 'Hi',
      })
    ).toThrow();

    // Gmail adapter
    setInMemoryGoogleToken('gmail-tok-1', 3500, 'rep@example.com');
    const gmailFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/messages/send')) {
        return new Response(JSON.stringify({ id: 'gm_msg_1' }), { status: 200 });
      }
      if (s.includes('/messages?q=')) {
        return new Response(JSON.stringify({ messages: [{ id: 'gm_1', threadId: 'th_1' }] }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          id: 'gm_1',
          snippet: '<script>alert(1)</script>Interested in Q1',
          payload: {
            headers: [
              { name: 'Subject', value: 'Re: Proposal' },
              { name: 'From', value: 'maya@example.com' },
              { name: 'To', value: 'rep@example.com' },
              { name: 'Date', value: 'Thu, 4 Dec 2026 10:00:00 +0000' },
            ],
          },
        }),
        { status: 200 }
      );
    });
    const gmail = createEmailProvider('gmail', gmailFetch as unknown as typeof fetch);
    const gmSend = await gmail.sendEmail({
      to: 'maya@example.com',
      subject: 'Proposal Follow-Up',
      body: 'Hi Maya, checking in.',
    });
    expect(gmSend.messageId).toBe('gm_msg_1');
    const synced = await gmail.syncContactEmails('maya@example.com');
    expect(synced[0]?.snippet).toBe('Interested in Q1');
    clearInMemoryGoogleToken();

    // Outlook adapter
    setOutlookEmailToken('ol-tok-1');
    const olFetch = vi.fn(async () => new Response('', { status: 202 }));
    const outlook = createEmailProvider('outlook', olFetch as unknown as typeof fetch);
    const olSend = await outlook.sendEmail({
      to: 'maya@example.com',
      subject: 'Outlook Test',
      body: 'Hello from Outlook adapter.',
    });
    expect(olSend.provider).toBe('outlook');
    setOutlookEmailToken(null);

    // Custom SMTP adapter
    setSmtpRuntimeConfig({
      preset: 'zoho-in',
      host: 'smtp.zoho.in',
      port: 465,
      username: 'sales@company.in',
      fromEmail: 'sales@company.in',
      fromName: 'Kestrel Sales',
      appPassword: 'zoho-app-password',
    });
    const smtpFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, messageId: 'smtp_msg_9' }), { status: 200 })
    );
    const smtp = createEmailProvider('smtp', smtpFetch as unknown as typeof fetch);
    const smtpSend = await smtp.sendEmail({
      to: 'maya@example.com',
      subject: 'Zoho Invoice',
      body: 'Please see your invoice.',
    });
    expect(smtpSend.messageId).toBe('smtp_msg_9');
    setSmtpRuntimeConfig(null);
  });
});
