import { describe, expect, it } from 'vitest';
import {
  TotpReplayGuard,
  buildOtpAuthUri,
  decodeBase32,
  encodeBase32,
  generateBase32Secret,
  generateTotpCode,
  renderQrCodeDataUrl,
  verifyTotpCode,
} from '../../src/lib/totp';

describe('RFC 4648 Base32 & RFC 6238 TOTP Verification', () => {
  it('encodes and decodes Base32 secrets cleanly while rejecting invalid characters', () => {
    const raw = Buffer.from('12345678901234567890', 'utf8');
    const encoded = encodeBase32(raw);
    expect(encoded).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');

    // Normalized whitespace, hyphens, and lowercase
    expect(decodeBase32('gezd-gnbv gy3t qojq gezd gnbv gy3t qojq').toString('utf8')).toBe(
      '12345678901234567890'
    );

    expect(() => decodeBase32('')).toThrow();
    expect(() => decodeBase32('INVALID189')).toThrow();

    const randomSecret = generateBase32Secret(20);
    expect(randomSecret).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('matches RFC 6238 SHA-1 TOTP test vectors and enforces ±1 time-step window', () => {
    // RFC 6238 Appendix B 8-digit vectors truncated to 6 digits for secret ASCII '12345678901234567890'
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(generateTotpCode(secret, 59_000, 30, 6)).toBe('287082');
    expect(generateTotpCode(secret, 1_111_111_109_000, 30, 6)).toBe('081804');

    const baseNowMs = 1_700_000_010_000;
    const currentCode = generateTotpCode(secret, baseNowMs);
    const prevStepCode = generateTotpCode(secret, baseNowMs - 30_000);
    const nextStepCode = generateTotpCode(secret, baseNowMs + 30_000);
    const staleCode = generateTotpCode(secret, baseNowMs - 65_000);

    expect(verifyTotpCode({ secret, code: currentCode, nowMs: baseNowMs })).toEqual({
      valid: true,
      matchedStep: Math.floor(baseNowMs / 30_000),
    });
    expect(verifyTotpCode({ secret, code: prevStepCode, nowMs: baseNowMs }).valid).toBe(true);
    expect(verifyTotpCode({ secret, code: nextStepCode, nowMs: baseNowMs }).valid).toBe(true);
    expect(verifyTotpCode({ secret, code: staleCode, nowMs: baseNowMs })).toEqual({
      valid: false,
      matchedStep: null,
    });
    expect(verifyTotpCode({ secret, code: '12ab56', nowMs: baseNowMs }).valid).toBe(false);
  });

  it('builds valid otpauth URIs, renders PNG data URLs, and blocks single-use TOTP replays', async () => {
    const uri = buildOtpAuthUri({
      secret: 'JBSWY3DPEHPK3PXP',
      accountName: 'master@kestrel.test',
    });
    expect(uri).toContain('otpauth://totp/');
    expect(uri).toContain('secret=JBSWY3DPEHPK3PXP');
    expect(uri).toContain('digits=6');

    const qr = await renderQrCodeDataUrl(uri);
    expect(qr.startsWith('data:image/png;base64,')).toBe(true);

    const guard = new TotpReplayGuard({ ttlMs: 90_000 });
    expect(await guard.consume('master_1', 55500, '123456', 1_000)).toBe(true);
    // Same step or same code within TTL must be rejected
    expect(await guard.consume('master_1', 55500, '123456', 2_000)).toBe(false);
    expect(await guard.consume('master_1', 55501, '123456', 2_000)).toBe(false);
    // Different user / step & code allowed
    expect(await guard.consume('master_1', 55501, '654321', 2_000)).toBe(true);
    expect(await guard.consume('master_2', 55500, '123456', 2_000)).toBe(true);
  });
});
