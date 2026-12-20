import { sanitizeExternalText } from './sanitization';

export interface WhatsAppTemplateTokens {
  firstName?: string;
  lastName?: string;
  companyName?: string;
  dealTitle?: string;
  quoteNumber?: string;
  amountDue?: string;
  senderName?: string;
}

/**
 * Strips formatting spaces/dashes/parens and prepends defaultCountryCode when missing.
 * Outputs digits-only string compatible with https://wa.me/<digits>.
 */
export function normalizeWhatsAppPhone(
  rawPhone: string | undefined | null,
  defaultCountryCode = '+1'
): string | null {
  if (!rawPhone) return null;
  const trimmed = rawPhone.trim();
  if (!trimmed) return null;

  const hasExplicitPlus = trimmed.startsWith('+') || trimmed.startsWith('00');
  let digits = trimmed.replace(/\D/g, '');
  if (!digits || digits.length < 6) return null;

  if (trimmed.startsWith('00')) {
    digits = digits.slice(2);
  } else if (!hasExplicitPlus) {
    const ccDigits = (defaultCountryCode || '+1').replace(/\D/g, '') || '1';
    if (digits.startsWith('0')) {
      digits = `${ccDigits}${digits.slice(1)}`;
    } else if (digits.length <= 10 && !digits.startsWith(ccDigits)) {
      digits = `${ccDigits}${digits}`;
    }
  }

  if (digits.length < 7 || digits.length > 15) {
    return null;
  }
  return digits;
}

export function mergeWhatsAppTokens(
  template: string,
  tokens: WhatsAppTemplateTokens
): string {
  const safeTemplate = sanitizeExternalText(template, 2500);
  const fullName = [tokens.firstName, tokens.lastName].filter(Boolean).join(' ').trim();
  return safeTemplate
    .replace(/\{\{\s*firstName\s*\}\}/gi, sanitizeExternalText(tokens.firstName || '', 80))
    .replace(/\{\{\s*lastName\s*\}\}/gi, sanitizeExternalText(tokens.lastName || '', 80))
    .replace(/\{\{\s*fullName\s*\}\}/gi, sanitizeExternalText(fullName, 160))
    .replace(/\{\{\s*company\s*\}\}|\{\{\s*companyName\s*\}\}/gi, sanitizeExternalText(tokens.companyName || '', 120))
    .replace(/\{\{\s*deal\s*\}\}|\{\{\s*dealTitle\s*\}\}/gi, sanitizeExternalText(tokens.dealTitle || '', 160))
    .replace(/\{\{\s*quoteNumber\s*\}\}/gi, sanitizeExternalText(tokens.quoteNumber || '', 60))
    .replace(/\{\{\s*amount\s*\}\}|\{\{\s*amountDue\s*\}\}/gi, sanitizeExternalText(tokens.amountDue || '', 60))
    .replace(/\{\{\s*sender\s*\}\}|\{\{\s*senderName\s*\}\}/gi, sanitizeExternalText(tokens.senderName || '', 80));
}

export function buildWhatsAppLaunchUrl(params: {
  phone: string | undefined | null;
  message: string;
  defaultCountryCode?: string;
  tokens?: WhatsAppTemplateTokens;
}): string | null {
  const digits = normalizeWhatsAppPhone(params.phone, params.defaultCountryCode || '+1');
  if (!digits) return null;
  const merged = params.tokens
    ? mergeWhatsAppTokens(params.message, params.tokens)
    : sanitizeExternalText(params.message, 2500);
  return `https://wa.me/${digits}?text=${encodeURIComponent(merged)}`;
}

export const WHATSAPP_MANUAL_SEND_NOTICE =
  'Opens WhatsApp with your draft prefilled — click Send manually inside WhatsApp (Veylo never sends automated WhatsApp messages).';

/**
 * Formats a phone number into clean international format (+...) for display & clipboard copy.
 * Returns null if the raw value has no usable digits.
 */
export function formatWhatsAppDisplayPhone(
  rawPhone: string | undefined | null,
  defaultCountryCode = '+1'
): string | null {
  const digits = normalizeWhatsAppPhone(rawPhone, defaultCountryCode);
  if (!digits) return null;
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+1 ${digits.slice(1, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  }
  return `+${digits}`;
}

export function formatWhatsAppContactDetails(params: {
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  jobTitle?: string | null;
  email?: string | null;
  phone?: string | null;
  defaultCountryCode?: string;
}): string {
  const fullName = [params.firstName, params.lastName].filter(Boolean).join(' ').trim();
  const displayPhone = formatWhatsAppDisplayPhone(params.phone, params.defaultCountryCode || '+1');
  const lines: string[] = [];
  if (fullName) lines.push(sanitizeExternalText(fullName, 160));
  if (params.jobTitle || params.companyName) {
    lines.push(
      [
        params.jobTitle ? sanitizeExternalText(params.jobTitle, 120) : '',
        params.companyName ? sanitizeExternalText(params.companyName, 120) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    );
  }
  if (displayPhone) lines.push(`Phone: ${displayPhone}`);
  else if (params.phone?.trim()) lines.push(`Phone: ${sanitizeExternalText(params.phone.trim(), 60)}`);
  if (params.email?.trim()) lines.push(`Email: ${sanitizeExternalText(params.email.trim(), 160)}`);
  return lines.join('\n');
}

