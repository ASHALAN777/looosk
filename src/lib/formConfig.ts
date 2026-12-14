import {
  Activity,
  BookingProvider,
  Campaign,
  Deal,
  FormFieldConfig,
  FormFieldType,
  LeadFormConfig,
  PublicFormDoc,
  StaleDealItem,
} from '../types/crm';
import { sanitizeExternalText } from './sanitization';

export const PUBLIC_APP_ORIGIN = 'https://app.veylocrm.com';

export const FORM_FIELD_PALETTE: Array<{
  type: FormFieldType;
  paletteLabel: string;
  defaultLabel: string;
  defaultPlaceholder: string;
  defaultRequired: boolean;
  defaultOptions?: string[];
}> = [
  {
    type: 'full_name',
    paletteLabel: 'Full Name',
    defaultLabel: 'Full Name',
    defaultPlaceholder: 'Jane Doe',
    defaultRequired: true,
  },
  {
    type: 'work_email',
    paletteLabel: 'Work Email',
    defaultLabel: 'Work Email',
    defaultPlaceholder: 'jane@company.com',
    defaultRequired: true,
  },
  {
    type: 'phone',
    paletteLabel: 'Phone Number',
    defaultLabel: 'Phone Number',
    defaultPlaceholder: '+1 (555) 234-5678',
    defaultRequired: false,
  },
  {
    type: 'company_name',
    paletteLabel: 'Company Name',
    defaultLabel: 'Company Name',
    defaultPlaceholder: 'Acme Inc.',
    defaultRequired: false,
  },
  {
    type: 'dropdown',
    paletteLabel: 'Dropdown Select',
    defaultLabel: 'Service Interest',
    defaultPlaceholder: 'Choose an option...',
    defaultRequired: false,
    defaultOptions: ['Sales CRM Rollout', 'Website & Growth Retainer', 'Custom Integration'],
  },
  {
    type: 'textarea',
    paletteLabel: 'Multi-Line Message',
    defaultLabel: 'Project Details',
    defaultPlaceholder: 'Share your timeline, team size, or goals...',
    defaultRequired: false,
  },
  {
    type: 'checkbox',
    paletteLabel: 'Checkbox',
    defaultLabel: 'I agree to receive follow-up details via email',
    defaultPlaceholder: '',
    defaultRequired: false,
  },
];

export function createDefaultLeadFormConfig(campaign?: Partial<Campaign>): LeadFormConfig {
  return {
    branding: {
      brandColor: '#2563EB',
      logoUrl: '',
      title: campaign?.subject?.trim() || campaign?.name?.trim() || 'Request a Tailored Quote',
      subtitle:
        campaign?.body?.trim() ||
        'Tell us a bit about your team and goals—we reply within one business day.',
      buttonText: 'Submit Inquiry',
      thankYouMessage: 'Thanks for reaching out! Our team has received your inquiry and will follow up shortly.',
    },
    fields: [
      {
        id: 'fld_full_name',
        type: 'full_name',
        label: 'Full Name',
        placeholder: 'Jane Doe',
        required: true,
      },
      {
        id: 'fld_work_email',
        type: 'work_email',
        label: 'Work Email',
        placeholder: 'jane@company.com',
        required: true,
      },
      {
        id: 'fld_company',
        type: 'company_name',
        label: 'Company Name',
        placeholder: 'Acme Inc.',
        required: false,
      },
      {
        id: 'fld_phone',
        type: 'phone',
        label: 'Phone Number',
        placeholder: '+1 (555) 234-5678',
        required: false,
      },
      {
        id: 'fld_message',
        type: 'textarea',
        label: 'How can we help?',
        placeholder: 'Share project scope, team size, or timeline...',
        required: false,
      },
    ],
  };
}

export function sanitizeHexColor(raw: unknown, fallback = '#2563EB'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toUpperCase() : fallback;
}

export function validateHttpsImageUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return '';
    }
    return parsed.toString().slice(0, 400);
  } catch {
    return '';
  }
}

export function normalizeFormFields(fields: unknown): FormFieldConfig[] {
  if (!Array.isArray(fields)) return createDefaultLeadFormConfig().fields;
  const allowedTypes = new Set<FormFieldType>([
    'full_name',
    'work_email',
    'phone',
    'company_name',
    'dropdown',
    'textarea',
    'checkbox',
  ]);
  const out: FormFieldConfig[] = [];
  for (const raw of fields.slice(0, 20)) {
    if (!raw || typeof raw !== 'object') continue;
    const f = raw as Partial<FormFieldConfig>;
    const type = allowedTypes.has(f.type as FormFieldType) ? (f.type as FormFieldType) : 'textarea';
    const id =
      typeof f.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(f.id)
        ? f.id
        : `fld_${out.length + 1}`;
    const label = sanitizeExternalText(f.label || 'Field', 120) || 'Field';
    const placeholder = sanitizeExternalText(f.placeholder || '', 160);
    const options = Array.isArray(f.options)
      ? f.options
          .map((opt) => sanitizeExternalText(opt, 80))
          .filter(Boolean)
          .slice(0, 20)
      : undefined;
    out.push({
      id,
      type,
      label,
      placeholder,
      required: Boolean(f.required),
      ...(type === 'dropdown' ? { options: options?.length ? options : ['Option 1', 'Option 2'] } : {}),
      ...(typeof f.mappedCustomFieldId === 'string' && f.mappedCustomFieldId
        ? { mappedCustomFieldId: f.mappedCustomFieldId.slice(0, 64) }
        : {}),
    });
  }
  return out.length > 0 ? out : createDefaultLeadFormConfig().fields;
}

export function sanitizeLeadFormConfig(
  raw: unknown,
  fallbackCampaign?: Partial<Campaign>
): LeadFormConfig {
  const base = createDefaultLeadFormConfig(fallbackCampaign);
  if (!raw || typeof raw !== 'object') return base;
  const input = raw as Partial<LeadFormConfig>;
  const branding = input.branding || ({} as Partial<LeadFormConfig['branding']>);
  return {
    branding: {
      brandColor: sanitizeHexColor(branding.brandColor, base.branding.brandColor),
      logoUrl: validateHttpsImageUrl(branding.logoUrl),
      title: sanitizeExternalText(branding.title || base.branding.title, 160) || base.branding.title,
      subtitle: sanitizeExternalText(branding.subtitle || base.branding.subtitle, 500),
      buttonText:
        sanitizeExternalText(branding.buttonText || base.branding.buttonText, 60) ||
        base.branding.buttonText,
      thankYouMessage:
        sanitizeExternalText(branding.thankYouMessage || base.branding.thankYouMessage, 400) ||
        base.branding.thankYouMessage,
    },
    fields: normalizeFormFields(input.fields),
  };
}

export function buildPublicFormDocPayload(
  workspaceId: string,
  campaign: Campaign
): Omit<PublicFormDoc, 'createdAt' | 'updatedAt'> {
  const config = sanitizeLeadFormConfig(campaign.formConfig, campaign);
  return {
    workspaceId,
    formId: campaign.id,
    title: config.branding.title,
    subtitle: config.branding.subtitle,
    brandColor: config.branding.brandColor,
    logoUrl: config.branding.logoUrl || '',
    buttonText: config.branding.buttonText,
    thankYouMessage: config.branding.thankYouMessage,
    fields: config.fields,
    active: campaign.status === 'Active',
  };
}

export function buildPublicFormShareUrl(
  workspaceId: string,
  formId: string,
  origin: string = PUBLIC_APP_ORIGIN
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}/f/${encodeURIComponent(workspaceId)}/${encodeURIComponent(formId)}`;
}

export function buildAutoResizeIframeEmbedCode(
  workspaceId: string,
  formId: string,
  formTitle = 'Contact Form',
  origin: string = PUBLIC_APP_ORIGIN
): string {
  const src = buildPublicFormShareUrl(workspaceId, formId, origin);
  const safeId = `veylo-form-${formId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const safeTitle = sanitizeExternalText(formTitle, 100).replace(/"/g, '&quot;') || 'Contact Form';
  return `<iframe
  id="${safeId}"
  src="${src}?embed=1"
  title="${safeTitle}"
  loading="lazy"
  style="width:100%;min-height:520px;border:0;border-radius:12px;overflow:hidden;"
></iframe>
<script>
  window.addEventListener('message', function (event) {
    if (!event.data || event.data.type !== 'VEYLO_FORM_RESIZE' || event.data.formId !== '${formId.replace(/[^a-zA-Z0-9_-]/g, '')}') return;
    var frame = document.getElementById('${safeId}');
    if (frame && typeof event.data.height === 'number' && event.data.height > 200) {
      frame.style.height = Math.ceil(event.data.height) + 'px';
    }
  });
</script>`;
}

export const ALLOWED_CALENDAR_EMBED_HOSTS = [
  'cal.com',
  'calendar.google.com',
  'calendar.app.google',
  'calendly.com',
];

export function detectBookingProvider(rawUrl: string): BookingProvider {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'cal.com' || host.endsWith('.cal.com')) return 'calcom';
    if (host === 'calendar.google.com' || host === 'calendar.app.google') return 'google_calendar';
    if (host === 'calendly.com' || host.endsWith('.calendly.com')) return 'calendly';
    return 'custom';
  } catch {
    return 'custom';
  }
}

export function validateExternalBookingUrl(rawUrl: unknown): {
  valid: boolean;
  normalizedUrl: string;
  provider: BookingProvider;
  embeddable: boolean;
  reason?: string;
} {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {
      valid: false,
      normalizedUrl: '',
      provider: 'custom',
      embeddable: false,
      reason: 'Please enter a scheduling URL (https://cal.com/... or Google Calendar link).',
    };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') {
      return {
        valid: false,
        normalizedUrl: '',
        provider: 'custom',
        embeddable: false,
        reason: 'Scheduling URL must use HTTPS (https://).',
      };
    }
    if (parsed.username || parsed.password) {
      return {
        valid: false,
        normalizedUrl: '',
        provider: 'custom',
        embeddable: false,
        reason: 'Scheduling URL cannot contain embedded credentials.',
      };
    }
    const host = parsed.hostname.toLowerCase();
    const provider = detectBookingProvider(parsed.toString());
    const embeddable = ALLOWED_CALENDAR_EMBED_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    );
    return {
      valid: true,
      normalizedUrl: parsed.toString(),
      provider,
      embeddable,
    };
  } catch {
    return {
      valid: false,
      normalizedUrl: '',
      provider: 'custom',
      embeddable: false,
      reason: 'Invalid URL format.',
    };
  }
}

export function toCalendarEmbedSrc(url: string, provider: BookingProvider): string {
  try {
    const parsed = new URL(url);
    if (provider === 'calcom' && !parsed.searchParams.has('embed')) {
      parsed.searchParams.set('embed', 'true');
    }
    if (provider === 'calendly' && !parsed.searchParams.has('hide_gdpr_banner')) {
      parsed.searchParams.set('hide_gdpr_banner', '1');
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export function detectStaleDeals(
  deals: Deal[],
  activities: Activity[],
  staleDays = 5,
  nowMs: number = Date.now()
): StaleDealItem[] {
  const cutoffMs = staleDays * 86_400_000;
  const openDeals = deals.filter((d) => d.status === 'Open' && !d.deletedAt);

  const lastActivityByDeal = new Map<string, number>();
  const openFollowUpDealIds = new Set<string>();

  const todayPrefix = new Date(nowMs).toISOString().slice(0, 10);

  for (const act of activities) {
    if (act.deletedAt || !act.dealId) continue;
    const actUpdated = act.updatedAt ? new Date(act.updatedAt).getTime() : 0;
    const actCreated = act.createdAt ? new Date(act.createdAt).getTime() : 0;
    const bestTs = Math.max(actUpdated, actCreated);
    if (bestTs > (lastActivityByDeal.get(act.dealId) || 0)) {
      lastActivityByDeal.set(act.dealId, bestTs);
    }
    // Check if an automated or scheduled follow-up task is already open for today or future
    if (
      act.status === 'Open' &&
      act.type === 'Task' &&
      (act.dueDate >= todayPrefix ||
        (act.createdAt && new Date(act.createdAt).toISOString().slice(0, 10) === todayPrefix))
    ) {
      openFollowUpDealIds.add(act.dealId);
    }
  }

  const staleItems: StaleDealItem[] = [];
  for (const deal of openDeals) {
    if (openFollowUpDealIds.has(deal.id)) continue;
    const dealUpdated = deal.updatedAt ? new Date(deal.updatedAt).getTime() : 0;
    const dealCreated = deal.createdAt ? new Date(deal.createdAt).getTime() : 0;
    const actLast = lastActivityByDeal.get(deal.id) || 0;
    const lastTouchMs = Math.max(dealUpdated, dealCreated, actLast);
    if (!lastTouchMs || nowMs - lastTouchMs >= cutoffMs) {
      const daysInactive = lastTouchMs
        ? Math.max(staleDays, Math.floor((nowMs - lastTouchMs) / 86_400_000))
        : staleDays;
      staleItems.push({
        deal,
        daysInactive,
        lastTouchedAt: new Date(lastTouchMs || nowMs),
      });
    }
  }

  return staleItems.sort((a, b) => b.daysInactive - a.daysInactive || b.deal.value - a.deal.value);
}
