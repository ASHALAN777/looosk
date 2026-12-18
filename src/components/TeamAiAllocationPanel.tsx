import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, History, RefreshCw, Sparkles, X } from 'lucide-react';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import { AiCreditPackPublic } from '../lib/aiJobClient';
import { WorkspaceMember } from '../types/crm';
import { AiTopUpModal } from './AiTopUpModal';

interface WalletRow {
  uid: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  purchasedRemaining: number;
  totalPurchased: number;
  totalUsed: number;
  aiAccessEnabled: boolean;
}

interface LedgerRow {
  id: string;
  type: string;
  bucket: string;
  delta: number;
  balanceAfter: number;
  reason?: string;
  createdAtMs: number;
}

interface TeamAiAllocationPanelProps {
  workspaceId: string;
  isAdmin: boolean;
  currentUid: string;
  workspaceMembers: WorkspaceMember[];
}

export const TeamAiAllocationPanel: React.FC<TeamAiAllocationPanelProps> = ({
  workspaceId,
  isAdmin,
  currentUid,
  workspaceMembers,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [starterRemaining, setStarterRemaining] = useState(0);
  const [starterTotal, setStarterTotal] = useState(0);
  const [ownWallet, setOwnWallet] = useState<WalletRow | null>(null);
  const [wallets, setWallets] = useState<WalletRow[]>([]);
  const [packs, setPacks] = useState<AiCreditPackPublic[]>([]);
  const [buyForUid, setBuyForUid] = useState<string | null>(null);
  const [busyUid, setBusyUid] = useState<string | null>(null);

  const [reassignSource, setReassignSource] = useState<WalletRow | null>(null);
  const [reassignTargetUid, setReassignTargetUid] = useState('');
  const [reassignAmount, setReassignAmount] = useState('1');
  const [reassignReason, setReassignReason] = useState('');
  const [reassignError, setReassignError] = useState<string | null>(null);

  const [ledgerFor, setLedgerFor] = useState<WalletRow | null>(null);
  const [ledgerRows, setLedgerRows] = useState<LedgerRow[]>([]);
  const [ledgerLoading, setLedgerLoading] = useState(false);

  const loadData = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      const headers = await getAuthRequestHeaders();
      if (isAdmin) {
        const [wsRes, statusRes] = await Promise.all([
          fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets`, { headers }),
          fetch('/api/ai/status', { headers }),
        ]);
        const wsData = await wsRes.json().catch(() => ({}));
        const statusData = await statusRes.json().catch(() => ({}));
        if (!wsRes.ok) {
          throw new Error(wsData?.error || 'Unable to load workspace AI wallets.');
        }
        setStarterRemaining(Number(wsData.starterRemaining ?? statusData.starterRemaining ?? 0));
        setStarterTotal(Number(wsData.starterTotalGranted ?? statusData.starterTotalGranted ?? 0));
        setPacks(Array.isArray(statusData.packs) ? statusData.packs : []);
        const rawWallets = Array.isArray(wsData.wallets) ? wsData.wallets : [];
        const walletMap = new Map<string, Record<string, unknown>>(
          rawWallets.map((w: Record<string, unknown>) => [String(w.uid || ''), w])
        );
        const merged: WalletRow[] = workspaceMembers.map((m) => {
          const w = walletMap.get(m.uid) || {};
          return {
            uid: m.uid,
            email: m.email,
            displayName: m.displayName || m.email,
            role: m.role,
            status: m.status,
            purchasedRemaining: Number(w.purchasedRemaining || 0),
            totalPurchased: Number(w.totalPurchased || 0),
            totalUsed: Number(w.totalUsed || 0),
            aiAccessEnabled: w.aiAccessEnabled !== false,
          };
        });
        setWallets(merged);
      } else {
        const res = await fetch('/api/ai/status', { headers });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || 'Unable to load your AI balance.');
        setOwnWallet({
          uid: currentUid,
          email: 'Your account',
          displayName: 'Your account',
          role: 'company_staff',
          status: 'active',
          purchasedRemaining: Number(data.purchasedRemaining || 0),
          totalPurchased: Number(data.totalPurchased || 0),
          totalUsed: Number(data.totalUsed || 0),
          aiAccessEnabled: data.memberAiAccessEnabled !== false,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load AI credit details.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, isAdmin, currentUid, workspaceMembers]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleToggleAccess = async (row: WalletRow) => {
    if (!isAdmin || busyUid) return;
    setBusyUid(row.uid);
    try {
      const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets/${encodeURIComponent(row.uid)}/access`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ aiAccessEnabled: !row.aiAccessEnabled }),
        }
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data?.error || 'Unable to update AI access.');
        return;
      }
      await loadData();
    } finally {
      setBusyUid(null);
    }
  };

  const handleOpenLedger = async (row: WalletRow) => {
    setLedgerFor(row);
    setLedgerLoading(true);
    try {
      const headers = await getAuthRequestHeaders();
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets/${encodeURIComponent(row.uid)}/ledger`,
        { headers }
      );
      const data = await res.json().catch(() => ({}));
      setLedgerRows(Array.isArray(data.entries) ? data.entries : []);
    } finally {
      setLedgerLoading(false);
    }
  };

  const handleReassign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reassignSource || !reassignTargetUid || !reassignReason.trim()) {
      setReassignError('Select a recipient and enter an audit reason.');
      return;
    }
    setReassignError(null);
    const amount = Math.max(1, Math.floor(Number(reassignAmount) || 0));
    try {
      const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets/reassign`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sourceUid: reassignSource.uid,
            recipientUid: reassignTargetUid,
            amount,
            reason: reassignReason.trim(),
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReassignError(data?.error || 'Could not reassign AI requests.');
        return;
      }
      setReassignSource(null);
      setReassignReason('');
      await loadData();
    } catch {
      setReassignError('Network error reassigning AI requests.');
    }
  };

  if (!isAdmin) {
    return (
      <div
        data-testid="staff-ai-wallet-panel"
        className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
              <span>Your Veylo AI Wallet</span>
            </h3>
            <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
              Purchased AI requests assigned to your account. Contact your Company Admin if you need additional requests.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            className="h-8 px-2.5 text-xs rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
        {error && <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{error}</p>}
        {loading ? (
          <p className="text-xs text-[#475569] dark:text-[#94A3B8]">Loading wallet…</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
              <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Remaining Requests</p>
              <p className="text-xl font-semibold font-mono tabular-nums mt-1">
                {ownWallet?.purchasedRemaining ?? 0}
              </p>
            </div>
            <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
              <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Total Used</p>
              <p className="text-xl font-semibold font-mono tabular-nums mt-1">
                {ownWallet?.totalUsed ?? 0}
              </p>
            </div>
            <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
              <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Access Status</p>
              <p className="text-sm font-semibold mt-2">
                {ownWallet?.aiAccessEnabled ? 'Enabled' : 'Disabled by Admin'}
              </p>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="admin-ai-allocation-panel"
      className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
            <span>AI Access &amp; Allocation</span>
          </h3>
          <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
            One-time lifetime workspace starter pool is exclusively for the Company Admin. Staff members start at 0 and use individually assigned purchased packs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="h-8 px-2.5 text-xs rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setBuyForUid(currentUid)}
            className="h-8 px-3 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-[6px] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Buy AI Pack</span>
          </button>
        </div>
      </div>

      {/* Workspace lifetime starter grant readout */}
      <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-slate-800 dark:text-[#F8FAFC]">
          Workspace Lifetime Starter Allowance (Company Admin Only)
        </span>
        <span className="font-mono tabular-nums font-semibold text-[#2563EB] dark:text-[#93C5FD]">
          {starterRemaining} / {starterTotal || starterRemaining} remaining
        </span>
      </div>

      {error && <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{error}</p>}

      <div className="overflow-x-auto border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px]">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-[11px] uppercase tracking-[0.05em] text-[#475569] dark:text-[#94A3B8]">
              <th className="py-2.5 px-3">Member</th>
              <th className="py-2.5 px-3">Role</th>
              <th className="py-2.5 px-3 text-right">Remaining</th>
              <th className="py-2.5 px-3 text-right">Used</th>
              <th className="py-2.5 px-3">Access</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
            {loading ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-[#475569] dark:text-[#94A3B8]">
                  Loading wallets…
                </td>
              </tr>
            ) : (
              wallets.map((w) => (
                <tr key={w.uid} className="hover:bg-[#F1F5F9]/60 dark:hover:bg-[#161F30]/60">
                  <td className="py-2.5 px-3">
                    <p className="font-medium text-slate-900 dark:text-[#F8FAFC]">{w.displayName}</p>
                    <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">{w.email}</p>
                  </td>
                  <td className="py-2.5 px-3 text-[#475569] dark:text-[#94A3B8]">
                    {w.role === 'company_admin' ? 'Admin' : 'Staff'}
                    {w.status !== 'active' ? ` (${w.status})` : ''}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">
                    {w.purchasedRemaining}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#475569] dark:text-[#94A3B8]">
                    {w.totalUsed}
                  </td>
                  <td className="py-2.5 px-3">
                    {w.role === 'company_admin' ? (
                      <span className="text-[11px] text-[#059669] dark:text-[#10B981] font-medium">
                        Always on
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={busyUid === w.uid}
                        onClick={() => void handleToggleAccess(w)}
                        className={`px-2 py-1 rounded-[6px] text-[11px] font-medium border cursor-pointer ${
                          w.aiAccessEnabled
                            ? 'border-[#059669]/30 text-[#059669] dark:text-[#10B981] bg-emerald-50/50 dark:bg-emerald-950/30'
                            : 'border-[#E2E8F0] dark:border-[#1E293B] text-[#475569] dark:text-[#94A3B8]'
                        }`}
                      >
                        {w.aiAccessEnabled ? 'Enabled' : 'Disabled'}
                      </button>
                    )}
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="flex items-center justify-end gap-1.5">
                      {w.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => setBuyForUid(w.uid)}
                          className="px-2 py-1 text-[11px] font-medium rounded-[6px] bg-[#2563EB] text-white cursor-pointer"
                        >
                          Buy Pack
                        </button>
                      )}
                      {w.purchasedRemaining > 0 && w.uid !== currentUid && (
                        <button
                          type="button"
                          onClick={() => {
                            setReassignSource(w);
                            setReassignAmount(String(w.purchasedRemaining));
                            const candidate = workspaceMembers.find(
                              (m) => m.status === 'active' && m.uid !== w.uid
                            );
                            setReassignTargetUid(candidate?.uid || currentUid);
                          }}
                          className="p-1.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer"
                          title="Reassign credits (audited)"
                        >
                          <ArrowRightLeft className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleOpenLedger(w)}
                        className="p-1.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer"
                        title="View credit ledger"
                      >
                        <History className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {buyForUid && (
        <AiTopUpModal
          isAdmin={isAdmin}
          currentUid={currentUid}
          members={workspaceMembers}
          packs={packs}
          defaultRecipientUid={buyForUid}
          onClose={() => setBuyForUid(null)}
        />
      )}

      {reassignSource && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setReassignSource(null)} />
          <form
            onSubmit={handleReassign}
            className="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold font-display">Reassign Purchased AI Credits</h4>
              <button type="button" onClick={() => setReassignSource(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[#475569] dark:text-[#94A3B8]">
              From <strong>{reassignSource.displayName}</strong> ({reassignSource.purchasedRemaining} available). Disables workspace AI access for the source wallet and records an audit log entry.
            </p>
            <select
              value={reassignTargetUid}
              onChange={(e) => setReassignTargetUid(e.target.value)}
              className="w-full h-9 px-2.5 studio-input rounded-[6px]"
            >
              {workspaceMembers
                .filter((m) => m.status === 'active' && m.uid !== reassignSource.uid)
                .map((m) => (
                  <option key={m.uid} value={m.uid}>
                    {m.displayName || m.email}
                  </option>
                ))}
            </select>
            <input
              type="number"
              min={1}
              max={reassignSource.purchasedRemaining}
              value={reassignAmount}
              onChange={(e) => setReassignAmount(e.target.value)}
              className="w-full h-9 px-2.5 font-mono tabular-nums studio-input rounded-[6px]"
              placeholder="Amount"
            />
            <input
              required
              value={reassignReason}
              onChange={(e) => setReassignReason(e.target.value)}
              className="w-full h-9 px-2.5 studio-input rounded-[6px]"
              placeholder="Audit reason (e.g. Member offboarding transfer)"
            />
            {reassignError && <p className="text-[#E11D48] dark:text-[#FB7185]">{reassignError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setReassignSource(null)} className="px-3 py-1.5 cursor-pointer">
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer"
              >
                Confirm Reassignment
              </button>
            </div>
          </form>
        </div>
      )}

      {ledgerFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setLedgerFor(null)} />
          <div className="relative z-10 w-full max-w-lg max-h-[80vh] flex flex-col bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] overflow-hidden text-xs">
            <div className="px-4 py-3 border-b border-[#E2E8F0] dark:border-[#1E293B] flex items-center justify-between">
              <h4 className="font-semibold font-display">AI Credit Ledger · {ledgerFor.displayName}</h4>
              <button type="button" onClick={() => setLedgerFor(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto space-y-2">
              {ledgerLoading ? (
                <p className="text-[#475569] dark:text-[#94A3B8]">Loading ledger…</p>
              ) : ledgerRows.length === 0 ? (
                <p className="text-[#475569] dark:text-[#94A3B8]">No credit ledger entries yet.</p>
              ) : (
                ledgerRows.map((entry) => (
                  <div
                    key={entry.id}
                    className="p-2.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] flex items-center justify-between gap-2"
                  >
                    <div>
                      <p className="font-medium capitalize">{entry.type.replace('_', ' ')}</p>
                      <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                        {entry.reason || entry.bucket}
                      </p>
                    </div>
                    <div className="text-right font-mono tabular-nums">
                      <p className={entry.delta >= 0 ? 'text-[#059669] dark:text-[#10B981]' : 'text-slate-800 dark:text-[#F8FAFC]'}>
                        {entry.delta >= 0 ? `+${entry.delta}` : entry.delta}
                      </p>
                      <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                        Bal: {entry.balanceAfter}
                      </p>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
