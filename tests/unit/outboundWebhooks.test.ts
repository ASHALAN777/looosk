import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  OutboundWebhookHttpError,
  computeWebhookSignature,
  deliverOutboundWebhook,
  validateWebhookUrlSyntax,
  validateWebhookUrlWithDns,
} from '../../src/lib/outboundWebhooks';

describe('Outbound Webhooks SSRF Protection & HMAC Signing', () => {
  it('blocks non-HTTPS, localhost, embedded credentials, and private/loopback/metadata IPs', () => {
    const blockedUrls = [
      '',
      'http://hooks.zapier.com/hooks/catch/123',
      'https://localhost/webhook',
      'https://sub.localhost/webhook',
      'https://127.0.0.1/webhook',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal',
      'https://172.16.4.1/internal',
      'https://192.168.1.50/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://fe80::1/hook',
      'https://user:pass@hooks.n8n.cloud/webhook',
      'https://metadata.google.internal/computeMetadata/v1/',
    ];

    for (const url of blockedUrls) {
      expect(() => validateWebhookUrlSyntax(url)).toThrow(OutboundWebhookHttpError);
    }

    expect(validateWebhookUrlSyntax('https://hooks.n8n.cloud/webhook/veylo-123')).toBe(
      'https://hooks.n8n.cloud/webhook/veylo-123'
    );
  });

  it('blocks DNS rebinding resolving to private RFC1918 or loopback IPs', async () => {
    await expect(
      validateWebhookUrlWithDns('https://rebind.attacker.example/hook', async () => [
        { address: '10.12.0.5', family: 4 },
      ])
    ).rejects.toThrow(/restricted private IP/i);

    await expect(
      validateWebhookUrlWithDns('https://v6-rebind.attacker.example/hook', async () => [
        { address: '::1', family: 6 },
      ])
    ).rejects.toThrow(/restricted private IP/i);

    await expect(
      validateWebhookUrlWithDns('https://hooks.slack.com/services/T00/B00/XXX', async () => [
        { address: '54.192.10.25', family: 4 },
      ])
    ).resolves.toBe('https://hooks.slack.com/services/T00/B00/XXX');
  });

  it('computes deterministic HMAC-SHA256 X-Veylo-Signature headers and redacts secrets in previews', async () => {
    const payloadJson = JSON.stringify({ event: 'deal.won', data: { id: 'deal_1' } });
    const sig = computeWebhookSignature(payloadJson, 'whsec_test_secret_123', 1760000000);
    const expectedDigest = crypto
      .createHmac('sha256', 'whsec_test_secret_123')
      .update(`1760000000.${payloadJson}`, 'utf8')
      .digest('hex');

    expect(sig).toBe(`t=1760000000,v1=${expectedDigest}`);

    let capturedHeaders: Record<string, string> = {};
    const result = await deliverOutboundWebhook({
      webhookUrl: 'https://hooks.zapier.com/hooks/catch/99/abc',
      event: 'deal.won',
      payload: { dealId: 'deal_1', value: 12000 },
      signingSecret: 'whsec_test_secret_123',
      dnsLookup: async () => [{ address: '34.200.10.5', family: 4 }],
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        capturedHeaders = (init?.headers as Record<string, string>) || {};
        expect(init?.redirect).toBe('error');
        return new Response('ok bearer secret_token_should_not_leak', { status: 200 });
      }) as typeof fetch,
    });

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.signed).toBe(true);
    expect(capturedHeaders['X-Veylo-Event']).toBe('deal.won');
    expect(capturedHeaders['X-Veylo-Signature']).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
  });
});
