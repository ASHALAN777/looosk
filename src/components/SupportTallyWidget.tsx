import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, LifeBuoy, MessageSquareWarning, X } from 'lucide-react';
import type { NavSection, Workspace } from '../types/crm';

export interface SupportTallyRuntimeConfig {
  tallySupportFormUrl: string | null;
  tallyContactFormUrl: string | null;
  supportConfigured: boolean;
  appVersion: string;
  nameFieldKey: string;
  emailFieldKey: string;
  embedHeightPx: number;
}

interface SupportTallyWidgetProps {
  customerName?: string | null;
  customerEmail?: string | null;
  workspace?: Workspace | null;
  activeSection: NavSection;
  onOpenFeedback?: () => void;
}

const TALLY_EMBED_SCRIPT_ID = 'veylo-tally-embed-js';
const TALLY_EMBED_SCRIPT_SRC = 'https://tally.so/widgets/embed.js';

let cachedRuntimeConfig: SupportTallyRuntimeConfig | null = null;
let lastRuntimeFetchAt = 0;
let runtimeConfigPromise: Promise<SupportTallyRuntimeConfig> | null = null;

async function fetchSupportRuntimeConfig(forceRefresh = false): Promise<SupportTallyRuntimeConfig> {
  if (!forceRefresh && cachedRuntimeConfig && Date.now() - lastRuntimeFetchAt < 60_000) {
    return cachedRuntimeConfig;
  }
  if (!runtimeConfigPromise) {
    runtimeConfigPromise = fetch('/api/runtime-config', { method: 'GET' })
      .then(async (resp) => {
        if (!resp.ok) {
          return {
            tallySupportFormUrl: null,
            tallyContactFormUrl: null,
            supportConfigured: false,
            appVersion: '1.0',
            nameFieldKey: 'customer_name',
            emailFieldKey: 'customer_email',
            embedHeightPx: 400,
          };
        }
        const data = (await resp.json().catch(() => null)) as Partial<SupportTallyRuntimeConfig> | null;
        return {
          tallySupportFormUrl:
            typeof data?.tallySupportFormUrl === 'string' && data.tallySupportFormUrl.trim()
              ? data.tallySupportFormUrl.trim()
              : null,
          tallyContactFormUrl:
            typeof data?.tallyContactFormUrl === 'string' && data.tallyContactFormUrl.trim()
              ? data.tallyContactFormUrl.trim()
              : null,
          supportConfigured: Boolean(data?.tallySupportFormUrl),
          appVersion:
            typeof data?.appVersion === 'string' && data.appVersion.trim()
              ? data.appVersion.trim()
              : '1.0',
          nameFieldKey:
            typeof data?.nameFieldKey === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(data.nameFieldKey.trim())
              ? data.nameFieldKey.trim()
              : 'customer_name',
          emailFieldKey:
            typeof data?.emailFieldKey === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(data.emailFieldKey.trim())
              ? data.emailFieldKey.trim()
              : 'customer_email',
          embedHeightPx:
            typeof data?.embedHeightPx === 'number' && Number.isFinite(data.embedHeightPx)
              ? Math.max(280, Math.min(680, Math.round(data.embedHeightPx)))
              : 400,
        };
      })
      .catch(() => ({
        tallySupportFormUrl: null,
        tallyContactFormUrl: null,
        supportConfigured: false,
        appVersion: '1.0',
        nameFieldKey: 'customer_name',
        emailFieldKey: 'customer_email',
        embedHeightPx: 400,
      }))
      .finally(() => {
        runtimeConfigPromise = null;
      });
  }
  const resolved = await runtimeConfigPromise;
  cachedRuntimeConfig = resolved;
  lastRuntimeFetchAt = Date.now();
  return resolved;
}

export function buildClientTallyPrefillUrl(params: {
  baseUrl: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  companyName?: string | null;
  workspaceName?: string | null;
  originModule?: string | null;
  appVersion?: string | null;
  nameFieldKey?: string | null;
  emailFieldKey?: string | null;
}): string | null {
  if (!params.baseUrl) return null;
  try {
    const url = new URL(params.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return null;

    const assign = (key: string, val?: string | null, max = 160) => {
      if (!val) return;
      const clean = val.trim().slice(0, max);
      if (!clean) return;
      url.searchParams.set(key, clean);
    };

    const nameKey =
      params.nameFieldKey && /^[a-zA-Z0-9_-]{1,64}$/.test(params.nameFieldKey.trim())
        ? params.nameFieldKey.trim()
        : 'customer_name';
    const emailKey =
      params.emailFieldKey && /^[a-zA-Z0-9_-]{1,64}$/.test(params.emailFieldKey.trim())
        ? params.emailFieldKey.trim()
        : 'customer_email';

    assign('customer_name', params.customerName, 120);
    if (nameKey !== 'customer_name') assign(nameKey, params.customerName, 120);
    assign('customer_email', params.customerEmail, 200);
    if (emailKey !== 'customer_email') assign(emailKey, params.customerEmail, 200);
    assign('company_name', params.companyName, 160);
    assign('workspace_name', params.workspaceName, 160);
    assign('origin_module', params.originModule, 80);
    url.searchParams.set('app_source', 'veylo-crm');
    assign('app_version', params.appVersion || '1.0', 40);
    return url.toString();
  } catch {
    return null;
  }
}

export const SupportTallyWidget: React.FC<SupportTallyWidgetProps> = ({
  customerName,
  customerEmail,
  workspace,
  activeSection,
  onOpenFeedback,
}) => {
  const [open, setOpen] = useState(false);
  const [runtimeConfig, setRuntimeConfig] = useState<SupportTallyRuntimeConfig | null>(
    () => cachedRuntimeConfig
  );
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [embedBlocked, setEmbedBlocked] = useState(false);

  const loadConfig = useCallback(async (forceRefresh = false) => {
    setLoadingConfig(true);
    try {
      const cfg = await fetchSupportRuntimeConfig(forceRefresh);
      setRuntimeConfig(cfg);
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setEmbedBlocked(false);
    void loadConfig(!runtimeConfig || Date.now() - lastRuntimeFetchAt > 60_000);
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, runtimeConfig, loadConfig]);

  useEffect(() => {
    const onOpenEvent = () => {
      setOpen(true);
    };
    window.addEventListener('veylo:open-support', onOpenEvent);
    return () => window.removeEventListener('veylo:open-support', onOpenEvent);
  }, []);

  const prefilledUrl = useMemo(
    () =>
      buildClientTallyPrefillUrl({
        baseUrl: runtimeConfig?.tallySupportFormUrl ?? null,
        customerName,
        customerEmail,
        companyName: workspace?.name,
        workspaceName: workspace?.name,
        originModule: activeSection,
        appVersion: runtimeConfig?.appVersion || '1.0',
        nameFieldKey: runtimeConfig?.nameFieldKey,
        emailFieldKey: runtimeConfig?.emailFieldKey,
      }),
    [runtimeConfig, customerName, customerEmail, workspace?.name, activeSection]
  );

  useEffect(() => {
    if (!open || !prefilledUrl || typeof document === 'undefined') return;

    const existing = document.getElementById(TALLY_EMBED_SCRIPT_ID) as HTMLScriptElement | null;
    const loadTallyEmbeds = () => {
      const w = window as Window & { Tally?: { loadEmbeds?: () => void } };
      if (w.Tally && typeof w.Tally.loadEmbeds === 'function') {
        w.Tally.loadEmbeds();
      }
    };

    if (existing) {
      loadTallyEmbeds();
      return;
    }

    const script = document.createElement('script');
    script.id = TALLY_EMBED_SCRIPT_ID;
    script.src = TALLY_EMBED_SCRIPT_SRC;
    script.async = true;
    script.onload = loadTallyEmbeds;
    script.onerror = () => setEmbedBlocked(true);
    document.body.appendChild(script);
  }, [open, prefilledUrl]);

  const frameHeight = runtimeConfig?.embedHeightPx || 400;

  return (
    <div className="fixed bottom-16 lg:bottom-5 right-4 lg:right-5 z-40 flex flex-col items-end gap-2.5">
      {open && (
        <section
          role="dialog"
          aria-modal="false"
          aria-label="Customer Support"
          data-testid="tally-support-popover"
          className="studio-modal studio-animate-in w-[calc(100vw-2rem)] sm:w-[420px] max-h-[min(78vh,660px)] bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
        >
          <header className="shrink-0 px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/90 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-7 h-7 rounded-lg bg-[#2563EB]/10 dark:bg-blue-500/15 text-[#2563EB] dark:text-blue-400 inline-flex items-center justify-center shrink-0">
                <LifeBuoy className="w-4 h-4" />
              </span>
              <div className="min-w-0">
                <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  Veylo Support
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  Submit a support request directly to our team
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {prefilledUrl && (
                <a
                  href={prefilledUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open support form in a new tab"
                  className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
              <button
                type="button"
                aria-label="Close support widget"
                data-testid="support-widget-close"
                onClick={() => setOpen(false)}
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </header>

          <div className="flex-1 min-h-0 overflow-y-auto p-3.5 bg-white dark:bg-[#0F1623]">
            {loadingConfig ? (
              <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                Loading support form...
              </div>
            ) : prefilledUrl ? (
              <div className="space-y-2.5">
                {embedBlocked ? (
                  <div
                    data-testid="tally-support-embed-blocked"
                    className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-2.5 text-xs"
                  >
                    <p className="font-semibold text-slate-900 dark:text-slate-100">
                      Embedded form blocked by browser settings
                    </p>
                    <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                      Open the pre-filled Tally Support form directly in a new browser tab.
                    </p>
                    <a
                      href={prefilledUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#2563EB] text-white font-medium hover:bg-[#1D4ED8]"
                    >
                      <span>Open External Support Form</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                ) : (
                  <iframe
                    data-testid="tally-support-iframe"
                    data-tally-src={prefilledUrl}
                    src={prefilledUrl}
                    title="Veylo Support Request Form"
                    loading="lazy"
                    onError={() => setEmbedBlocked(true)}
                    style={{ minHeight: `${frameHeight}px` }}
                    className="w-full border-0 rounded-xl bg-transparent"
                  />
                )}
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>Powered by Tally Forms</span>
                  <a
                    href={prefilledUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="tally-support-external-link"
                    className="inline-flex items-center gap-1 font-medium text-[#2563EB] dark:text-blue-400 hover:underline"
                  >
                    <span>Open external form</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>
            ) : (
              <div
                data-testid="tally-support-unconfigured"
                className="p-4 rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 space-y-2.5"
              >
                <div className="flex items-start gap-2">
                  <MessageSquareWarning className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs">
                    <p className="font-semibold text-amber-950 dark:text-amber-100">
                      Support form URL not configured
                    </p>
                    <p className="text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                      Set <code className="font-mono text-[11px]">TALLY_SUPPORT_FORM_URL</code> in your server environment variables to load the live Tally Support form without rebuilding.
                    </p>
                  </div>
                </div>
                {onOpenFeedback && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onOpenFeedback();
                    }}
                    className="studio-press h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                  >
                    Report Bug in Feedback Center
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      <button
        type="button"
        data-testid="support-widget-trigger"
        aria-expanded={open}
        aria-label={open ? 'Close Support' : 'Open Support'}
        onClick={() => setOpen((prev) => !prev)}
        className="studio-press h-10 px-3.5 rounded-xl bg-[#0B1120] dark:bg-[#2563EB] text-white border border-slate-700/80 dark:border-blue-500/40 shadow-lg hover:bg-slate-900 dark:hover:bg-[#1D4ED8] inline-flex items-center gap-2 text-xs font-semibold cursor-pointer transition-colors"
      >
        <LifeBuoy className="w-4 h-4 shrink-0" />
        <span>Support</span>
      </button>
    </div>
  );
};
