import React, { useCallback, useEffect, useState } from 'react';
import { User } from 'firebase/auth';
import { AlertTriangle, Gift, PauseCircle, PlayCircle, RefreshCw, Sparkles } from 'lucide-react';
import { MasterUserDirectoryRow } from '../lib/masterAdminUsers';

interface AiOverviewPayload {
  ok: boolean;
  globalPaused: boolean;
  starterCreditsDefault: number;
  queue: {
    mode?: string;
    waiting?: number;
    active?: number;
    completed?: number;
    failed?: number;
    delayed?: number;
    concurrency?: number;
    redisConnected?: boolean;
  };
  spool: {
    activeEntries?: number;
    totalBytes?: number;
    dir?: string;
  };
}

interface GiftLogEntry {
  id: string;
  workspaceId: string;
  targetEmail: string;
  amount: number;
  reason: string;
  createdAt: string;
}

interface MasterAiOperationsTabProps {
  authUser: User | null;
  usersDirectory: MasterUserDirectoryRow[];
  searchQuery: string;
  onActionSuccess: (message: string) => void;
  onActionError: (message: string) => void;
}

export const MasterAiOperationsTab: React.FC<MasterAiOperationsTabProps> = ({
  authUser,
  usersDirectory,
  searchQuery,
  onActionSuccess,
  onActionError,
}) => {
  const [overview, setOverview] = useState<AiOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [togglingKillSwitch, setTogglingKillSwitch] = useState(false);
  const [giftingWorkspaceId, setGiftingWorkspaceId] = useState<string | null>(null);
  const [confirmGiftRow, setConfirmGiftRow] = useState<MasterUserDirectoryRow | null>(null);
  const [giftReason, setGiftReason] = useState('');
  const [giftAmount, setGiftAmount] = useState(100);
  const [recentGifts, setRecentGifts] = useState<GiftLogEntry[]>([]);

  const loadOverview = useCallback(async () => {
    if (!authUser) return;
    setLoading(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/ai/overview', {
        method: 'GET',
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => null)) as AiOverviewPayload | { error?: string } | null;
      if (!resp.ok || !data || !('ok' in data)) {
        throw new Error((data && 'error' in data && data.error) || 'Unable to load Veylo AI telemetry.');
      }
      setOverview(data);
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Unable to load Veylo AI overview.');
    } finally {
      setLoading(false);
    }
  }, [authUser, onActionError]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleToggleKillSwitch = async () => {
    if (!authUser || !overview) return;
    const nextDisabled = !overview.globalPaused;
    setTogglingKillSwitch(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/ai/kill-switch', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ disabled: nextDisabled }),
      });
      const data = (await resp.json().catch(() => null)) as { ok?: boolean; globalPaused?: boolean; error?: string } | null;
      if (!resp.ok || !data?.ok) {
        throw new Error(data?.error || 'Unable to update global Veylo AI pause toggle.');
      }
      setOverview((prev) => (prev ? { ...prev, globalPaused: Boolean(data.globalPaused) } : prev));
      onActionSuccess(
        data.globalPaused
          ? 'Veylo AI globally paused. New requests will be rejected without deducting credits.'
          : 'Veylo AI resumed globally.'
      );
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Failed to toggle Veylo AI kill switch.');
    } finally {
      setTogglingKillSwitch(false);
    }
  };

  const handleConfirmGift = async () => {
    if (!authUser || !confirmGiftRow) return;
    const workspaceId = confirmGiftRow.workspaceId || confirmGiftRow.uid;
    const cleanAmount = Math.max(1, Math.min(5000, Math.floor(Number(giftAmount) || 100)));
    setGiftingWorkspaceId(workspaceId);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch(
        `/api/master/workspaces/${encodeURIComponent(workspaceId)}/gift-ai-credits`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            targetUid: confirmGiftRow.uid,
            amount: cleanAmount,
            reason: giftReason.trim() || `Master Admin gifted +${cleanAmount} Veylo AI requests`,
          }),
        }
      );
      const data = (await resp.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!resp.ok || !data?.ok) {
        throw new Error(data?.error || 'Unable to gift AI requests.');
      }
      setRecentGifts((prev) => [
        {
          id: `${workspaceId}-${Date.now()}`,
          workspaceId,
          targetEmail: confirmGiftRow.email,
          amount: cleanAmount,
          reason: giftReason.trim() || `Gift +${cleanAmount} AI Requests`,
          createdAt: new Date().toISOString(),
        },
        ...prev,
      ]);
      onActionSuccess(`Gifted +${cleanAmount} Veylo AI requests to ${confirmGiftRow.email}.`);
      setConfirmGiftRow(null);
      setGiftReason('');
      setGiftAmount(100);
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Failed to gift AI requests.');
    } finally {
      setGiftingWorkspaceId(null);
    }
  };

  const filteredUsers = usersDirectory.filter((row) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return `${row.email} ${row.displayName || ''} ${row.workspaceId || ''} ${row.workspaceName || ''}`
      .toLowerCase()
      .includes(q);
  });

  const q = overview?.queue || {};

  return (
    <div data-testid="master-ai-operations-panel" className="space-y-5">
      {/* Global Control & Status Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <span
            className={`w-10 h-10 rounded-lg flex items-center justify-center border shrink-0 ${
              overview?.globalPaused
                ? 'bg-rose-50 border-rose-200 text-rose-700'
                : 'bg-blue-50 border-blue-200 text-blue-700'
            }`}
          >
            <Sparkles className="w-5 h-5" />
          </span>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-semibold text-slate-900 font-display tracking-[-0.02em]">
                Veylo AI Platform Status
              </h3>
              <span
                className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                  overview?.globalPaused
                    ? 'bg-rose-50 text-rose-800 border-rose-200'
                    : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                }`}
              >
                {overview?.globalPaused ? 'Paused (Kill Switch Active)' : 'Operational'}
              </span>
            </div>
            <p className="text-xs text-slate-600 mt-1">
              Workspace lifetime starter allowance default:{' '}
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {overview?.starterCreditsDefault ?? 5}
              </span>{' '}
              requests (Company Admin only). Queue concurrency:{' '}
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {q.concurrency ?? 40}
              </span>
              .
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadOverview()}
            className="h-9 px-3 text-xs font-medium bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={togglingKillSwitch || !overview}
            data-testid="master-ai-kill-switch-btn"
            onClick={() => void handleToggleKillSwitch()}
            className={`h-9 px-3.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
              overview?.globalPaused
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                : 'bg-rose-600 hover:bg-rose-700 text-white'
            }`}
          >
            {overview?.globalPaused ? (
              <>
                <PlayCircle className="w-4 h-4" />
                <span>Resume Veylo AI</span>
              </>
            ) : (
              <>
                <PauseCircle className="w-4 h-4" />
                <span>Emergency Pause</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Queue Telemetry KPI Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Queue Mode</p>
          <p className="mt-1.5 text-xl font-bold text-slate-900 font-mono tabular-nums capitalize">
            {q.mode || (loading ? '…' : 'unknown')}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Redis: {q.redisConnected ? 'Connected' : 'Unavailable'}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Active / Waiting</p>
          <p className="mt-1.5 text-xl font-bold text-slate-900 font-mono tabular-nums">
            {q.active ?? 0} / {q.waiting ?? 0}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Delayed: <span className="font-mono tabular-nums">{q.delayed ?? 0}</span>
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Completed / Failed</p>
          <p className="mt-1.5 text-xl font-bold text-slate-900 font-mono tabular-nums">
            {q.completed ?? 0} / {q.failed ?? 0}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Worker concurrency: <span className="font-mono tabular-nums">{q.concurrency ?? 40}</span>
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Encrypted Spool</p>
          <p className="mt-1.5 text-xl font-bold text-slate-900 font-mono tabular-nums">
            {overview?.spool?.activeEntries ?? 0}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 font-mono tabular-nums">
            {Math.round(((overview?.spool?.totalBytes ?? 0) / 1024) * 10) / 10} KB active
          </p>
        </div>
      </div>

      {/* Workspace Gift Table */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
        <div>
          <h4 className="text-sm font-semibold text-slate-900 font-display tracking-[-0.02em]">
            Workspace AI Request Grants
          </h4>
          <p className="text-xs text-slate-600 mt-0.5">
            Gift bonus Veylo AI requests directly to a workspace account. Every grant is recorded in the immutable credit ledger.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-[11px] text-slate-500">
                <th className="py-2 pr-3 font-medium">Account / Owner</th>
                <th className="py-2 pr-3 font-medium">Workspace</th>
                <th className="py-2 pr-3 font-medium">Plan Status</th>
                <th className="py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredUsers.slice(0, 60).map((row) => {
                const wsId = row.workspaceId || row.uid;
                return (
                  <tr key={`${row.uid}-${wsId}`}>
                    <td className="py-2.5 pr-3">
                      <p className="font-medium text-slate-900">{row.displayName || row.email}</p>
                      <p className="text-[11px] text-slate-500 font-mono">{row.email}</p>
                    </td>
                    <td className="py-2.5 pr-3">
                      <p className="text-slate-800">{row.workspaceName || 'Workspace'}</p>
                      <p className="text-[11px] text-slate-500 font-mono">{wsId}</p>
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className="px-2 py-0.5 text-[11px] font-medium rounded border bg-slate-50 text-slate-700 border-slate-200 capitalize">
                        {row.effectiveStatus || 'unactivated'}
                      </span>
                    </td>
                    <td className="py-2.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={giftingWorkspaceId === wsId}
                        data-testid={`master-gift-ai-btn-${wsId}`}
                        onClick={() => {
                          setConfirmGiftRow(row);
                          setGiftAmount(100);
                          setGiftReason('');
                        }}
                        className="h-7 px-2.5 text-[11px] font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <Gift className="w-3 h-3" />
                        <span>Gift +100 AI Requests</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filteredUsers.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-slate-500">
                    No matching workspaces found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Session Gift Audit List */}
      {recentGifts.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-2.5">
          <h4 className="text-sm font-semibold text-slate-900">Recent AI Credit Gifts (This Session)</h4>
          <div className="divide-y divide-slate-100 text-xs">
            {recentGifts.map((entry) => (
              <div key={entry.id} className="py-2 flex items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold text-emerald-700">+{entry.amount}</span>{' '}
                  <span className="text-slate-900 font-medium">{entry.targetEmail}</span>{' '}
                  <span className="text-slate-500">({entry.reason})</span>
                </div>
                <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                  {new Date(entry.createdAt).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {confirmGiftRow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => setConfirmGiftRow(null)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm AI Credit Gift"
            className="relative z-10 w-full max-w-md bg-white border border-slate-200 rounded-lg shadow-xl p-5 space-y-4"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
              <div>
                <h4 className="text-sm font-semibold text-slate-900">Confirm Veylo AI Request Gift</h4>
                <p className="text-xs text-slate-600 mt-1">
                  Grant purchased AI requests to <strong>{confirmGiftRow.email}</strong> in workspace{' '}
                  <span className="font-mono">{confirmGiftRow.workspaceId || confirmGiftRow.uid}</span>.
                </p>
              </div>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Request Count</label>
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={giftAmount}
                  onChange={(e) => setGiftAmount(Number(e.target.value))}
                  className="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Audit Reason</label>
                <input
                  type="text"
                  value={giftReason}
                  onChange={(e) => setGiftReason(e.target.value)}
                  placeholder="e.g., Customer goodwill credit"
                  className="w-full h-9 px-3 text-xs border border-slate-300 rounded-md"
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmGiftRow(null)}
                className="h-8 px-3 text-xs font-medium border border-slate-300 rounded-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(giftingWorkspaceId)}
                data-testid="master-gift-ai-confirm-btn"
                onClick={() => void handleConfirmGift()}
                className="h-8 px-3.5 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-md cursor-pointer disabled:opacity-50"
              >
                {giftingWorkspaceId ? 'Granting...' : `Confirm +${Math.max(1, Math.min(5000, Math.floor(Number(giftAmount) || 100)))}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
