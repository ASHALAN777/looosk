import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ExternalLink,
  LifeBuoy,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';

export type SupportWidgetStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'unconfigured'
  | 'invalid'
  | 'auth_expired'
  | 'rate_limited'
  | 'error';

export interface SupportWidgetStateSnapshot {
  status: Exclude<SupportWidgetStatus, 'idle' | 'loading'>;
  formUrl: string | null;
  retryAfterMessage?: string | null;
}

export interface SupportTallyWidgetProps {
  userId?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  getAuthToken?: (forceRefresh?: boolean) => Promise<string | null>;
  onOpenFeedback?: () => void;
}

const TALLY_EMBED_SCRIPT_ID = 'veylo-tally-embed-js';
const TALLY_EMBED_SCRIPT_SRC = 'https://tally.so/widgets/embed.js';
const CONFIG_ENDPOINT = '/api/config/support-widget';
const CONFIG_CACHE_TTL_MS = 30_000;
const IFRAME_LOAD_TIMEOUT_MS = 12_000;
const VALID_HOSTNAME_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

let cachedUserId: string | null = null;
let cachedState: SupportWidgetStateSnapshot | null = null;
let lastFetchedAt = 0;

export function resetSupportWidgetCache(): void {
  cachedUserId = null;
  cachedState = null;
  lastFetchedAt = 0;
}

export function isApprovedClientTallyHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower || !VALID_HOSTNAME_RE.test(lower)) return false;
  return lower === 'tally.so' || lower.endsWith('.tally.so');
}

export function validateClientTallySupportUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!isApprovedClientTallyHostname(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildClientTallyPrefillUrl(params: {
  baseUrl: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
}): string | null {
  const validBase = validateClientTallySupportUrl(params.baseUrl);
  if (!validBase) return null;
  try {
    const url = new URL(validBase);
    const assign = (key: string, val?: string | null, max = 160) => {
      if (!val || typeof val !== 'string') return;
      const clean = val.trim().slice(0, max);
      if (!clean) return;
      url.searchParams.set(key, clean);
    };

    // Privacy-first prefill: pass ONLY editable customer name and email.
    assign('customer_name', params.customerName, 120);
    assign('customer_email', params.customerEmail, 200);
    return url.toString();
  } catch {
    return null;
  }
}

async function fetchSupportWidgetConfig(params: {
  userId: string;
  getAuthToken: (forceRefresh?: boolean) => Promise<string | null>;
  forceRefresh?: boolean;
}): Promise<SupportWidgetStateSnapshot> {
  const { userId, getAuthToken, forceRefresh = false } = params;

  if (
    !forceRefresh &&
    cachedUserId === userId &&
    cachedState &&
    cachedState.status === 'ready' &&
    Date.now() - lastFetchedAt < CONFIG_CACHE_TTL_MS
  ) {
    return cachedState;
  }

  const performFetch = async (token: string): Promise<Response> =>
    fetch(CONFIG_ENDPOINT, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

  let token: string | null = null;
  try {
    token = await getAuthToken(false);
  } catch {
    return { status: 'auth_expired', formUrl: null };
  }

  if (!token) {
    return { status: 'auth_expired', formUrl: null };
  }

  let resp: Response;
  try {
    resp = await performFetch(token);
  } catch {
    return { status: 'error', formUrl: null };
  }

  if (resp.status === 401) {
    try {
      const refreshedToken = await getAuthToken(true);
      if (refreshedToken && refreshedToken !== token) {
        resp = await performFetch(refreshedToken);
      }
    } catch {
      return { status: 'auth_expired', formUrl: null };
    }
  }

  if (resp.status === 401 || resp.status === 403) {
    return { status: 'auth_expired', formUrl: null };
  }

  if (resp.status === 429) {
    const body = (await resp.json().catch(() => null)) as { error?: unknown } | null;
    const msg =
      typeof body?.error === 'string' && body.error.trim()
        ? body.error.trim()
        : 'Too many requests. Please wait a moment and try again.';
    return { status: 'rate_limited', formUrl: null, retryAfterMessage: msg };
  }

  if (!resp.ok) {
    return { status: 'error', formUrl: null };
  }

  const data = (await resp.json().catch(() => null)) as {
    ok?: unknown;
    configured?: unknown;
    status?: unknown;
    formUrl?: unknown;
  } | null;

  if (!data || data.ok !== true) {
    return { status: 'error', formUrl: null };
  }

  if (data.status === 'unconfigured') {
    return { status: 'unconfigured', formUrl: null };
  }

  if (data.status === 'invalid') {
    return { status: 'invalid', formUrl: null };
  }

  const validatedUrl = validateClientTallySupportUrl(
    typeof data.formUrl === 'string' ? data.formUrl : null
  );
  if (!data.configured || !validatedUrl) {
    return { status: 'invalid', formUrl: null };
  }

  const readySnapshot: SupportWidgetStateSnapshot = {
    status: 'ready',
    formUrl: validatedUrl,
  };
  cachedUserId = userId;
  cachedState = readySnapshot;
  lastFetchedAt = Date.now();
  return readySnapshot;
}

export const SupportTallyWidget: React.FC<SupportTallyWidgetProps> = ({
  userId,
  customerName,
  customerEmail,
  getAuthToken,
  onOpenFeedback,
}) => {
  const [open, setOpen] = useState(false);
  const [widgetState, setWidgetState] = useState<SupportWidgetStateSnapshot | null>(() =>
    userId && cachedUserId === userId ? cachedState : null
  );
  const [loading, setLoading] = useState(false);
  const [embedState, setEmbedState] = useState<'loading' | 'loaded' | 'blocked'>('loading');
  const [iframeReloadKey, setIframeReloadKey] = useState(0);

  const fetchSeqRef = useRef(0);
  const loadedForOpenRef = useRef(false);
  const iframeLoadedRef = useRef(false);

  useEffect(() => {
    if (cachedUserId && cachedUserId !== (userId || null)) {
      resetSupportWidgetCache();
      setWidgetState(null);
    }
    loadedForOpenRef.current = false;
  }, [userId]);

  const loadConfig = useCallback(
    async (forceRefresh = false) => {
      if (!userId || !getAuthToken) {
        setWidgetState({ status: 'auth_expired', formUrl: null });
        setLoading(false);
        return;
      }
      const seq = ++fetchSeqRef.current;
      setLoading(true);
      try {
        const next = await fetchSupportWidgetConfig({
          userId,
          getAuthToken,
          forceRefresh,
        });
        if (fetchSeqRef.current !== seq) return;
        setWidgetState(next);
        if (next.status === 'ready') {
          iframeLoadedRef.current = false;
          setEmbedState('loading');
        }
      } finally {
        if (fetchSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [userId, getAuthToken]
  );

  useEffect(() => {
    if (!open) {
      loadedForOpenRef.current = false;
      iframeLoadedRef.current = false;
      setEmbedState('loading');
      return;
    }

    if (!loadedForOpenRef.current) {
      loadedForOpenRef.current = true;
      void loadConfig(false);
    }

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, loadConfig]);

  useEffect(() => {
    const onOpenEvent = () => {
      setOpen(true);
    };
    window.addEventListener('veylo:open-support', onOpenEvent);
    return () => window.removeEventListener('veylo:open-support', onOpenEvent);
  }, []);

  const prefilledUrl = useMemo(
    () =>
      widgetState?.status === 'ready'
        ? buildClientTallyPrefillUrl({
            baseUrl: widgetState.formUrl,
            customerName,
            customerEmail,
          })
        : null,
    [widgetState, customerName, customerEmail]
  );

  // Best-effort Tally embed script loader; a blocked script does not falsely mark a working iframe blocked.
  useEffect(() => {
    if (!open || !prefilledUrl || typeof document === 'undefined') return;

    const loadTallyEmbeds = () => {
      const w = window as Window & { Tally?: { loadEmbeds?: () => void } };
      if (w.Tally && typeof w.Tally.loadEmbeds === 'function') {
        w.Tally.loadEmbeds();
      }
    };

    const existing = document.getElementById(TALLY_EMBED_SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      loadTallyEmbeds();
      return;
    }

    const script = document.createElement('script');
    script.id = TALLY_EMBED_SCRIPT_ID;
    script.src = TALLY_EMBED_SCRIPT_SRC;
    script.async = true;
    script.onload = loadTallyEmbeds;
    document.body.appendChild(script);
  }, [open, prefilledUrl]);

  // If the iframe neither loads nor errors within timeout, show the direct-link fallback.
  useEffect(() => {
    if (!open || !prefilledUrl || embedState !== 'loading') return;
    const timer = window.setTimeout(() => {
      if (!iframeLoadedRef.current) {
        setEmbedState('blocked');
      }
    }, IFRAME_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [open, prefilledUrl, embedState, iframeReloadKey]);

  const handleRetryConfig = useCallback(() => {
    resetSupportWidgetCache();
    iframeLoadedRef.current = false;
    setEmbedState('loading');
    setIframeReloadKey((k) => k + 1);
    void loadConfig(true);
  }, [loadConfig]);

  const handleRetryEmbed = useCallback(() => {
    iframeLoadedRef.current = false;
    setEmbedState('loading');
    setIframeReloadKey((k) => k + 1);
  }, []);

  const currentStatus: SupportWidgetStatus = loading
    ? 'loading'
    : widgetState?.status ?? 'idle';

  return (
    <div
      data-testid="support-widget-container"
      className="fixed bottom-[calc(4.25rem+env(safe-area-inset-bottom))] lg:bottom-5 right-4 lg:right-5 z-40 flex flex-col items-end gap-2.5"
    >
      {open && (
        <section
          role="dialog"
          aria-modal="false"
          aria-label="Customer Support"
          data-testid="tally-support-popover"
          className="studio-modal studio-animate-in w-[calc(100vw-2rem)] sm:w-[400px] md:w-[420px] max-h-[min(76vh,620px)] bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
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
                  Send a message directly to our support team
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
                  aria-label="Open support form in a new tab"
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
            {currentStatus === 'loading' || currentStatus === 'idle' ? (
              <div
                data-testid="tally-support-loading"
                className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400"
              >
                <RefreshCw className="w-4 h-4 animate-spin text-[#2563EB] dark:text-blue-400" />
                <span>Loading support form...</span>
              </div>
            ) : currentStatus === 'ready' && prefilledUrl ? (
              <div className="space-y-2.5">
                {embedState === 'blocked' ? (
                  <div
                    data-testid="tally-support-embed-blocked"
                    className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-3 text-xs"
                  >
                    <p className="font-semibold text-slate-900 dark:text-slate-100">
                      Unable to display the embedded form
                    </p>
                    <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                      Your browser or network may be blocking the embedded support form. You can open it directly in a new tab or try again.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={prefilledUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#2563EB] text-white font-medium hover:bg-[#1D4ED8]"
                      >
                        <span>Open in new tab</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                      <button
                        type="button"
                        onClick={handleRetryEmbed}
                        className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Retry</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="relative">
                    {embedState === 'loading' && (
                      <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-slate-50/70 dark:bg-slate-900/60 text-xs text-slate-500 dark:text-slate-400 pointer-events-none">
                        <span>Connecting to support form...</span>
                      </div>
                    )}
                    <iframe
                      key={`${prefilledUrl}:${iframeReloadKey}`}
                      data-testid="tally-support-iframe"
                      data-tally-src={prefilledUrl}
                      src={prefilledUrl}
                      title="Veylo Support Request Form"
                      loading="eager"
                      referrerPolicy="strict-origin-when-cross-origin"
                      onLoad={() => {
                        iframeLoadedRef.current = true;
                        setEmbedState('loaded');
                      }}
                      onError={() => setEmbedState('blocked')}
                      style={{ minHeight: '420px' }}
                      className="w-full border-0 rounded-xl bg-transparent"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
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
            ) : currentStatus === 'auth_expired' ? (
              <div
                data-testid="tally-support-auth-expired"
                className="p-4 rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 space-y-3 text-xs"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-amber-950 dark:text-amber-100">
                      Session expired
                    </p>
                    <p className="text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                      Please sign in again to load the support form.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="tally-support-retry"
                  onClick={handleRetryConfig}
                  className="studio-press inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            ) : currentStatus === 'rate_limited' ? (
              <div
                data-testid="tally-support-rate-limited"
                className="p-4 rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 space-y-3 text-xs"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-amber-950 dark:text-amber-100">
                      Too many requests
                    </p>
                    <p className="text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                      {widgetState?.retryAfterMessage ||
                        'Please wait a moment and try opening the support form again.'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="tally-support-retry"
                  onClick={handleRetryConfig}
                  className="studio-press inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            ) : currentStatus === 'error' ? (
              <div
                data-testid="tally-support-error"
                className="p-4 rounded-xl border border-rose-200 dark:border-rose-800/80 bg-rose-50/70 dark:bg-rose-950/30 space-y-3 text-xs"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-rose-950 dark:text-rose-100">
                      Could not load support right now
                    </p>
                    <p className="text-rose-900/90 dark:text-rose-200/90 leading-relaxed">
                      We could not reach the support service. Check your connection and try again.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="tally-support-retry"
                    onClick={handleRetryConfig}
                    className="studio-press inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Retry</span>
                  </button>
                  {onOpenFeedback && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onOpenFeedback();
                      }}
                      className="h-8 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      Open Feedback Center
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div
                data-testid="tally-support-unavailable"
                className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-3 text-xs"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-slate-900 dark:text-slate-100">
                      Support form is temporarily unavailable
                    </p>
                    <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                      Our support form is not available right now. Please try again later or share an issue in the Feedback Center.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="tally-support-retry"
                    onClick={handleRetryConfig}
                    className="studio-press inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Retry</span>
                  </button>
                  {onOpenFeedback && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onOpenFeedback();
                      }}
                      className="studio-press h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                    >
                      Open Feedback Center
                    </button>
                  )}
                </div>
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
