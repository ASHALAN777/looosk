import React, { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { ExternalLink, LifeBuoy, RefreshCw, RotateCcw, Save } from 'lucide-react';

interface MasterTallyConfigState {
  resolved: {
    tallySupportFormUrl: string | null;
    tallyContactFormUrl: string | null;
    supportConfigured: boolean;
    supportWebhookConfigured: boolean;
    appVersion: string;
    nameFieldKey: string;
    emailFieldKey: string;
    embedHeightPx: number;
    configSource: 'admin_override' | 'env' | 'unconfigured';
  };
  envDefaults: {
    tallySupportFormUrl: string | null;
    tallyContactFormUrl: string | null;
  };
  override: {
    tallySupportFormUrl: string | null;
    tallyContactFormUrl: string | null;
    nameFieldKey: string;
    emailFieldKey: string;
    embedHeightPx: number;
    updatedAt: string | null;
    updatedByEmail: string | null;
  } | null;
  recentReceipts: Array<{
    dedupKey: string;
    eventId: string | null;
    eventType: string;
    formId: string | null;
    responseId: string | null;
    submissionId: string | null;
    customerEmail: string | null;
    originModule: string | null;
    receivedAt: string;
  }>;
}

interface MasterTallyConfigTabProps {
  authUser: User | null;
  onActionSuccess: (message: string) => void;
  onActionError: (message: string) => void;
}

export const MasterTallyConfigTab: React.FC<MasterTallyConfigTabProps> = ({
  authUser,
  onActionSuccess,
  onActionError,
}) => {
  const [state, setState] = useState<MasterTallyConfigState | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [supportUrl, setSupportUrl] = useState('');
  const [contactUrl, setContactUrl] = useState('');
  const [nameFieldKey, setNameFieldKey] = useState('customer_name');
  const [emailFieldKey, setEmailFieldKey] = useState('customer_email');
  const [embedHeightPx, setEmbedHeightPx] = useState('400');

  const loadConfig = useCallback(async () => {
    if (!authUser) return;
    setLoading(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/tally-config', {
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => null)) as
        | (MasterTallyConfigState & { ok?: boolean; error?: string })
        | null;
      if (!resp.ok || !data?.ok) {
        onActionError(data?.error || 'Unable to load Tally runtime configuration.');
        return;
      }
      setState(data);
      setSupportUrl(data.override?.tallySupportFormUrl ?? data.resolved.tallySupportFormUrl ?? '');
      setContactUrl(data.override?.tallyContactFormUrl ?? data.resolved.tallyContactFormUrl ?? '');
      setNameFieldKey(data.override?.nameFieldKey ?? data.resolved.nameFieldKey ?? 'customer_name');
      setEmailFieldKey(data.override?.emailFieldKey ?? data.resolved.emailFieldKey ?? 'customer_email');
      setEmbedHeightPx(String(data.override?.embedHeightPx ?? data.resolved.embedHeightPx ?? 400));
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Unable to reach Tally config endpoint.');
    } finally {
      setLoading(false);
    }
  }, [authUser, onActionError]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser || saving) return;
    setSaving(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/tally-config', {
        method: 'PUT',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          tallySupportFormUrl: supportUrl.trim() || null,
          tallyContactFormUrl: contactUrl.trim() || null,
          nameFieldKey: nameFieldKey.trim() || 'customer_name',
          emailFieldKey: emailFieldKey.trim() || 'customer_email',
          embedHeightPx: Number(embedHeightPx) || 400,
        }),
      });
      const data = (await resp.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!resp.ok || !data?.ok) {
        onActionError(data?.error || 'Unable to save Tally runtime configuration.');
        return;
      }
      onActionSuccess('Updated Tally Support & prefill runtime configuration.');
      await loadConfig();
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Failed to save Tally runtime configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!authUser || saving) return;
    setSaving(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/tally-config', {
        method: 'PUT',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ resetToEnvDefaults: true }),
      });
      const data = (await resp.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!resp.ok || !data?.ok) {
        onActionError(data?.error || 'Unable to reset Tally configuration.');
        return;
      }
      onActionSuccess('Cleared runtime override; reverted to server environment defaults.');
      await loadConfig();
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Failed to reset Tally configuration.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="master-tally-config-tab">
      <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
              <LifeBuoy className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
              <span>Tally Support Embed & Prefill Configuration</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Runtime override sits above environment defaults and applies immediately without redeploying.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
              Source: {state?.resolved.configSource === 'admin_override' ? 'Master Admin Override' : state?.resolved.configSource === 'env' ? 'Server Env Default' : 'Unconfigured'} · Webhook {state?.resolved.supportWebhookConfigured ? 'Active' : 'Missing Secret'}
            </span>
            <button
              type="button"
              onClick={() => void loadConfig()}
              disabled={loading}
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <form onSubmit={handleSave} className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Tally Support Form URL (HTTPS)
              </label>
              <input
                type="url"
                value={supportUrl}
                onChange={(e) => setSupportUrl(e.target.value)}
                placeholder="https://tally.so/embed/wXYZ123?hideTitle=1"
                data-testid="master-tally-support-url-input"
                className="w-full h-9 px-3 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
              {state?.envDefaults.tallySupportFormUrl && (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  Env default: {state.envDefaults.tallySupportFormUrl}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Tally Contact Form URL (Optional HTTPS)
              </label>
              <input
                type="url"
                value={contactUrl}
                onChange={(e) => setContactUrl(e.target.value)}
                placeholder="https://tally.so/r/wXYZ123"
                className="w-full h-9 px-3 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
              {state?.envDefaults.tallyContactFormUrl && (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  Env default: {state.envDefaults.tallyContactFormUrl}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Name Prefill Field Key
              </label>
              <input
                type="text"
                value={nameFieldKey}
                onChange={(e) => setNameFieldKey(e.target.value)}
                placeholder="customer_name"
                className="w-full h-9 px-3 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Email Prefill Field Key
              </label>
              <input
                type="text"
                value={emailFieldKey}
                onChange={(e) => setEmailFieldKey(e.target.value)}
                placeholder="customer_email"
                className="w-full h-9 px-3 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Embed Min Height (px)
              </label>
              <input
                type="number"
                min={280}
                max={680}
                value={embedHeightPx}
                onChange={(e) => setEmbedHeightPx(e.target.value)}
                className="w-full h-9 px-3 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={saving}
                data-testid="master-tally-save-btn"
                className="h-9 px-4 rounded-lg bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? 'Saving…' : 'Save Runtime Config'}</span>
              </button>
              <button
                type="button"
                disabled={saving || !state?.override}
                onClick={handleReset}
                data-testid="master-tally-reset-btn"
                className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset to Env Defaults</span>
              </button>
            </div>

            {state?.resolved.tallySupportFormUrl && (
              <a
                href={state.resolved.tallySupportFormUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline"
              >
                <span>Open Active Tally Form</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        </form>
      </div>

      <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-[#1E293B] flex items-center justify-between">
          <div>
            <h4 className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
              Verified Tally Webhook Receipts
            </h4>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Deduplicated HMAC-verified receipt log (full ticket inbox remains inside Tally).
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {state?.recentReceipts?.length || 0} recent
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-900/60 border-b border-slate-200 dark:border-[#1E293B] text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                <th className="py-2 px-4">Received At</th>
                <th className="py-2 px-4">Dedup Key</th>
                <th className="py-2 px-4">Submitter</th>
                <th className="py-2 px-4">Module</th>
                <th className="py-2 px-4">Event</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E293B]">
              {!state?.recentReceipts || state.recentReceipts.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 px-4 text-center text-slate-500 dark:text-slate-400">
                    No Tally webhook receipts recorded yet.
                  </td>
                </tr>
              ) : (
                state.recentReceipts.map((r) => (
                  <tr key={r.dedupKey} className="hover:bg-slate-50 dark:hover:bg-slate-900/40">
                    <td className="py-2 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      {new Date(r.receivedAt).toLocaleString()}
                    </td>
                    <td className="py-2 px-4 font-mono text-slate-800 dark:text-slate-200">
                      {r.dedupKey}
                    </td>
                    <td className="py-2 px-4 text-slate-700 dark:text-slate-300">
                      {r.customerEmail || '—'}
                    </td>
                    <td className="py-2 px-4 text-slate-600 dark:text-slate-400">
                      {r.originModule || '—'}
                    </td>
                    <td className="py-2 px-4 text-slate-600 dark:text-slate-400">
                      {r.eventType}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
