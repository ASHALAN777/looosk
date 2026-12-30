import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { RedisConnectionPool } from './redisPool';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(rawSecret: string): Buffer {
  const cleaned = rawSecret
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '');
  if (!cleaned) {
    throw new Error('Base32 secret is empty.');
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error('Invalid Base32 character in TOTP secret.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateBase32Secret(byteLength = 20): string {
  const safeLen = Math.max(10, Math.min(64, Math.floor(byteLength)));
  return encodeBase32(crypto.randomBytes(safeLen));
}

export function generateTotpCode(
  secret: string,
  timestampMs = Date.now(),
  stepSeconds = 30,
  digits = 6
): string {
  const key = decodeBase32(secret);
  const step = Math.floor(timestampMs / (stepSeconds * 1000));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export function verifyTotpCode(params: {
  secret: string;
  code: string;
  nowMs?: number;
  window?: number;
  stepSeconds?: number;
  digits?: number;
}): { valid: boolean; matchedStep: number | null } {
  const digits = params.digits ?? 6;
  const stepSeconds = params.stepSeconds ?? 30;
  const windowSteps = params.window ?? 1;
  const nowMs = params.nowMs ?? Date.now();
  const normalizedCode = params.code.trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalizedCode) || digits !== 6) {
    return { valid: false, matchedStep: null };
  }

  let key: Buffer;
  try {
    key = decodeBase32(params.secret);
  } catch {
    return { valid: false, matchedStep: null };
  }
  if (key.length === 0) {
    return { valid: false, matchedStep: null };
  }

  const currentStep = Math.floor(nowMs / (stepSeconds * 1000));
  const candidateBuf = Buffer.from(normalizedCode, 'utf8');

  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const stepTimestampMs = step * stepSeconds * 1000;
    const expected = generateTotpCode(params.secret, stepTimestampMs, stepSeconds, digits);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      expectedBuf.length === candidateBuf.length &&
      crypto.timingSafeEqual(expectedBuf, candidateBuf)
    ) {
      return { valid: true, matchedStep: step };
    }
  }

  return { valid: false, matchedStep: null };
}

export function buildOtpAuthUri(params: {
  secret: string;
  accountName: string;
  issuer?: string;
}): string {
  const issuer = (params.issuer || 'Veylo Master Admin').trim();
  const account = (params.accountName || 'master-admin').trim();
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const search = new URLSearchParams({
    secret: params.secret.trim().toUpperCase().replace(/[\s-]+/g, ''),
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${search.toString()}`;
}

export async function renderQrCodeDataUrl(otpauthUri: string): Promise<string> {
  return QRCode.toDataURL(otpauthUri, {
    width: 220,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
}

export class TotpReplayGuard {
  private readonly usedMemory = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly redisPool: RedisConnectionPool | null;

  constructor(options?: { ttlMs?: number; redisPool?: RedisConnectionPool | null }) {
    this.ttlMs = options?.ttlMs ?? 90_000;
    this.redisPool = options?.redisPool && options.redisPool.isConfigured() ? options.redisPool : null;
  }

  async consume(
    uid: string,
    matchedStep: number,
    code: string,
    nowMs = Date.now()
  ): Promise<boolean> {
    const ttlSeconds = Math.max(30, Math.ceil(this.ttlMs / 1000));
    const stepKey = `kestrel:master:totp-step:${uid}:${matchedStep}`;
    const codeKey = `kestrel:master:totp-code:${uid}:${code}`;

    if (this.redisPool && this.redisPool.isConfigured()) {
      try {
        const resStep = await this.redisPool.executeCommand(
          [
            'SET',
            stepKey,
            '1',
            'EX',
            String(ttlSeconds),
            'NX',
          ],
          'totp'
        );
        if (resStep !== 'OK') {
          return false;
        }
        const resCode = await this.redisPool.executeCommand(
          [
            'SET',
            codeKey,
            '1',
            'EX',
            String(ttlSeconds),
            'NX',
          ],
          'totp'
        );
        if (resCode !== 'OK') {
          return false;
        }
        return true;
      } catch {
        // Fallback cleanly to bounded in-memory tracking
      }
    }

    for (const [key, expiresAt] of this.usedMemory.entries()) {
      if (expiresAt <= nowMs) {
        this.usedMemory.delete(key);
      }
    }

    const memStepExp = this.usedMemory.get(stepKey);
    const memCodeExp = this.usedMemory.get(codeKey);
    if ((memStepExp && memStepExp > nowMs) || (memCodeExp && memCodeExp > nowMs)) {
      return false;
    }

    this.usedMemory.set(stepKey, nowMs + this.ttlMs);
    this.usedMemory.set(codeKey, nowMs + this.ttlMs);
    return true;
  }
}
