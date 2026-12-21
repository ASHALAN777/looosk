import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  History,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import {
  AiCreditPackPublic,
  AiPersonalLedgerEntry,
  allocateAiCreditsToStaff,
  executeWorkspaceLegacyMigration,
  fetchAiPersonalLedger,
  fetchWorkspaceMigrationAudit,
} from '../lib/aiJobClient';
import { WorkspaceMember } from '../types/crm';
import { AiTopUpModal } from './AiTopUpModal';

interface WalletRow {
  uid: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  purchasedRemaining: number;
  allocatedRemaining: number;
  totalPurchased: number;
  totalUsed: number;
  aiAccessEnabled: boolean;
  aiRefundHold?: boolean;
  shortfallCredits?: number;
}

interface TeamAiAllocationPanelProps {
  workspaceId: string;
  isAdmin: boolean;
  currentUid: string;
  workspaceMembers: WorkspaceMember[];
  refreshTrigger?: number;
  onAccessUpdated?: () => void;
}

export const TeamAiAllocationPanel: React.FC<TeamAiAllocationPanelProps> = ({
  workspaceId,
  isAdmin,
  currentUid,
  workspaceMembers,
  refreshTrigger = 0,
  onAccessUpdated,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [freeRemaining, setFreeRemaining] = useState(0);
  const [freeTotalGranted, setFreeTotalGranted] = useState(0);
  const [ownWallet, setOwnWallet] = useState<WalletRow | null>(null);
  const [ownLedger, setOwnLedger] = useState<AiPersonalLedgerEntry[]>([]);
  const [wallets, setWallets] = useState<WalletRow[]>([]);
  const [packs, setPacks] = useState<AiCreditPackPublic[]>([]);
  const [buyForUid, setBuyForUid] = useState<string | null>(null);
  const [busyUid, setBusyUid] = useState<string | null>(null);

  // Allocate from Admin's own purchased balance to an active Staff member
  const [allocOpen, setAllocOpen] = useState(false);
  const [allocTargetUid, setAllocTargetUid] = useState('');
  const [allocAmount, setAllocAmount] = useState('5');
  const [allocReason, setAllocReason] = useState('');
  const [allocSubmitting, setAllocSubmitting] = useState(false);
  const [allocError, setAllocError] = useState<string | null>(null);

  // Audited full departure / reassignment dialog
  const [reassignSource, setReassignSource] = useState<WalletRow | null>(null);
  const [reassignTargetUid, setReassignTargetUid] = useState('');
  const [reassignReason, setReassignReason] = useState('');
  const [reassignError, setReassignError] = useState<string | null>(null);

  // Ledger modal (Admin inspecting a member)
  const [ledgerFor, setLedgerFor] = useState<WalletRow | null>(null);
  const [ledgerRows, setLedgerRows] = useState<AiPersonalLedgerEntry[]>([]);
  const [ledgerLoading, setLedgerLoading] = useState(false);

  // Read-only legacy migration audit & explicit execution
  const [migrationAudit, setMigrationAudit] = useState<Record<string, unknown> | null>(null);
  const [migrationLoading, setMigrationLoading] = useState(false);

  const allocDialogRef = useRef<HTMLFormElement | null>(null);
  const reassignDialogRef = useRef<HTMLFormElement | null>(null);
  const ledgerDialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: allocOpen,
    containerRef: allocDialogRef,
    onClose: () => setAllocOpen(false),
  });
  useAccessibleDialog({
    open: Boolean(reassignSource),
    containerRef: reassignDialogRef,
    onClose: () => setReassignSource(null),
  });
  useAccessibleDialog({
    open: Boolean(ledgerFor),
    containerRef: ledgerDialogRef,
    onClose: () => setLedgerFor(null),
  });

  const loadData = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      const headers = await getAuthRequestHeaders();
      if (isAdmin) {
        const memberUidsParam = workspaceMembers
          .map((m) => m.uid)
          .filter(Boolean)
          .join(',');
        const wsUrl = memberUidsParam
          ? `/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets?memberUids=${encodeURIComponent(memberUidsParam)}`
          : `/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets`;
        const [wsRes, statusRes] = await Promise.all([
          fetch(wsUrl, { headers }),
          fetch('/api/ai/status', { headers }),
        ]);
        const wsData = await wsRes.json().catch(() => ({}));
        const statusData = await statusRes.json().catch(() => ({}));
        if (!wsRes.ok) {
          throw new Error(wsData?.error || 'Unable to load workspace AI wallets.');
        }
        setFreeRemaining(
          Number(statusData.freeRemaining ?? wsData.starterRemaining ?? statusData.starterRemaining ?? 0)
        );
        setFreeTotalGranted(
          Number(
            statusData.freeTotalGranted ??
              wsData.starterTotalGranted ??
              statusData.starterTotalGranted ??
              0
          )
        );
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
            allocatedRemaining: Number(w.allocatedRemaining || 0),
            totalPurchased: Number(w.totalPurchased || 0),
            totalUsed: Number(w.totalUsed || 0),
            aiAccessEnabled: w.aiAccessEnabled !== false,
            aiRefundHold: w.aiRefundHold === true,
            shortfallCredits: Number(w.shortfallCredits || 0),
          };
        });
        setWallets(merged);
        setOwnWallet(merged.find((row) => row.uid === currentUid) || null);
      } else {
        const [statusRes, personalLedger] = await Promise.all([
          fetch('/api/ai/status', { headers }),
          fetchAiPersonalLedger().catch(() => ({ uid: currentUid, wallet: {}, entries: [] })),
        ]);
        const data = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) throw new Error(data?.error || 'Unable to load your AI balance.');
        setOwnWallet({
          uid: currentUid,
          email: 'Your account',
          displayName: 'Your account',
          role: 'company_staff',
          status: 'active',
          purchasedRemaining: Number(data.purchasedRemaining || 0),
          allocatedRemaining: Number(data.allocatedRemaining || 0),
          totalPurchased: Number(data.totalPurchased || 0),
          totalUsed: Number(data.totalUsed || 0),
          aiAccessEnabled: data.memberAiAccessEnabled !== false,
          aiRefundHold: data.aiRefundHold === true,
          shortfallCredits: Number(data.shortfallCredits || 0),
        });
        setOwnLedger(personalLedger.entries || []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load AI credit details.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, isAdmin, currentUid, workspaceMembers]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshTrigger]);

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
      onAccessUpdated?.();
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

  const handleAllocateFromAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocTargetUid || allocSubmitting) return;
    const amount = Math.max(1, Math.floor(Number(allocAmount) || 0));
    setAllocSubmitting(true);
    setAllocError(null);
    setNotice(null);
    try {
      const idempotencyKey = `alloc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await allocateAiCreditsToStaff(workspaceId, {
        staffUid: allocTargetUid,
        amount,
        reason: allocReason.trim() || 'Admin balance allocation to staff member',
        idempotencyKey,
      });
      setAllocOpen(false);
      setAllocReason('');
      setNotice(`Allocated ${amount} purchased AI credits to team member.`);
      await loadData();
    } catch (err) {
      setAllocError(err instanceof Error ? err.message : 'Unable to allocate AI credits.');
    } finally {
      setAllocSubmitting(false);
    }
  };

  const handleReassign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reassignSource || !reassignTargetUid || !reassignReason.trim()) {
      setReassignError('Select a recipient and enter an audit reason.');
      return;
    }
    setReassignError(null);
    setNotice(null);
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
            reason: reassignReason.trim(),
            operationId: `ho_panel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReassignError(data?.error || 'Could not transfer AI requests.');
        return;
      }
      setReassignSource(null);
      setReassignReason('');
      setNotice(`Transferred ${data?.transferredCredits ?? 0} unused AI credits cleanly.`);
      await loadData();
    } catch {
      setReassignError('Network error transferring AI requests.');
    }
  };

  const handleRunMigrationAudit = async () => {
    setMigrationLoading(true);
    setError(null);
    try {
      const res = await fetchWorkspaceMigrationAudit(workspaceId);
      setMigrationAudit(res.audit);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to audit legacy wallets.');
    } finally {
      setMigrationLoading(false);
    }
  };

  const handleApplyMigration = async () => {
    setMigrationLoading(true);
    setError(null);
    try {
      const res = await executeWorkspaceLegacyMigration(workspaceId);
      setMigrationAudit((res.audit as Record<string, unknown>) || null);
      setNotice('Legacy wallet migration applied.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to migrate legacy wallets.');
    } finally {
      setMigrationLoading(false);
    }
  };

  if (!isAdmin) {
    const staffTotalAvailable =
      (ownWallet?.purchasedRemaining ?? 0) + (ownWallet?.allocatedRemaining ?? 0);
    return (
      <div
        data-testid="staff-ai-wallet-panel"
        className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
              <span>Your Personal Veylo AI Wallet</span>
            </h3>
            <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
              Personal AI balance assigned to your account. Only your Company Admin can purchase or allocate AI requests. Free subscription requests do not apply to Staff accounts.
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

        {ownWallet?.aiRefundHold && (
          <div className="p-3 rounded-[6px] border border-[#E11D48]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              AI usage is temporarily paused due to a payment refund or dispute shortfall ({ownWallet.shortfallCredits || 0} credits). Contact your Company Admin.
            </span>
          </div>
        )}

        {error && <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{error}</p>}

        {loading ? (
          <p className="text-xs text-[#475569] dark:text-[#94A3B8]">Loading wallet…</p>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Available Requests</p>
                <p className="text-xl font-semibold font-mono tabular-nums mt-1">
                  {staffTotalAvailable}
                </p>
              </div>
              <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Admin-Assigned / Transferred</p>
                <p className="text-xl font-semibold font-mono tabular-nums mt-1">
                  {ownWallet?.allocatedRemaining ?? 0}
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
                  {ownWallet?.aiRefundHold
                    ? 'Paused (Refund Hold)'
                    : ownWallet?.aiAccessEnabled
                      ? 'Enabled'
                      : 'Disabled by Admin'}
                </p>
              </div>
            </div>

            <div className="space-y-2 pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
              <h4 className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
                Your Personal AI Credit History
              </h4>
              {ownLedger.length === 0 ? (
                <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
                  No AI credit events recorded on your personal wallet yet.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto">
                  {ownLedger.map((entry) => (
                    <div
                      key={entry.id}
                      className="p-2.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] flex items-center justify-between gap-2 text-xs"
                    >
                      <div>
                        <p className="font-medium capitalize">
                          {(entry.ledgerType || entry.type).replace(/_/g, ' ')}
                        </p>
                        <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                          {entry.reason || entry.bucket}
                        </p>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <p
                          className={
                            entry.delta >= 0
                              ? 'text-[#059669] dark:text-[#10B981]'
                              : 'text-slate-800 dark:text-[#F8FAFC]'
                          }
                        >
                          {entry.delta >= 0 ? `+${entry.delta}` : entry.delta}
                        </p>
                        <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                          Bal: {entry.balanceAfter}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  const adminOwnPaidBalance =
    (ownWallet?.purchasedRemaining ?? 0) + (ownWallet?.allocatedRemaining ?? 0);
  const activeStaffMembers = workspaceMembers.filter(
    (m) => m.status === 'active' && m.uid !== currentUid
  );

  return (
    <div
      data-testid="admin-ai-allocation-panel"
      className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
            <span>Individual AI Wallets &amp; Admin Allocation</span>
          </h3>
          <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
            Every user has a completely isolated personal AI wallet. Purchasing a paid subscription grants the Admin 5 one-time lifetime free requests; Staff receive 0 free requests and use Admin-purchased or allocated credits.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="h-8 px-2.5 text-xs rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
          {activeStaffMembers.length > 0 && (
            <button
              type="button"
              data-testid="admin-allocate-credits-btn"
              disabled={adminOwnPaidBalance <= 0}
              onClick={() => {
                setAllocTargetUid(activeStaffMembers[0]?.uid || '');
                setAllocAmount(String(Math.min(10, Math.max(1, adminOwnPaidBalance))));
                setAllocError(null);
                setAllocOpen(true);
              }}
              className="h-8 px-3 text-xs font-medium rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] hover:border-[#2563EB] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5 text-[#2563EB]" />
              <span>Allocate from Balance</span>
            </button>
          )}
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

      {/* Purchasing Admin's personal 5 lifetime free requests readout */}
      <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-slate-800 dark:text-[#F8FAFC]">
          Your Admin Lifetime Free Subscription Requests (Non-transferable)
        </span>
        <span className="font-mono tabular-nums font-semibold text-[#2563EB] dark:text-[#93C5FD]">
          {freeRemaining} / {freeTotalGranted || freeRemaining} remaining
        </span>
      </div>

      {notice && (
        <div className="p-2.5 rounded-[6px] border border-[#059669]/30 bg-emerald-50 dark:bg-emerald-950/30 text-xs text-[#059669] dark:text-[#10B981]">
          {notice}
        </div>
      )}
      {error && <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{error}</p>}

      <div className="overflow-x-auto border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px]">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-[11px] uppercase tracking-[0.05em] text-[#475569] dark:text-[#94A3B8]">
              <th className="py-2.5 px-3">Member</th>
              <th className="py-2.5 px-3">Role</th>
              <th className="py-2.5 px-3 text-right">Purchased / Assigned</th>
              <th className="py-2.5 px-3 text-right">Used</th>
              <th className="py-2.5 px-3">Access</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
            {loading ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-[#475569] dark:text-[#94A3B8]">
                  Loading individual wallets…
                </td>
              </tr>
            ) : (
              wallets.map((w) => {
                const totalPaidRem = w.purchasedRemaining + w.allocatedRemaining;
                return (
                  <tr key={w.uid} className="hover:bg-[#F1F5F9]/60 dark:hover:bg-[#161F30]/60">
                    <td className="py-2.5 px-3">
                      <p className="font-medium text-slate-900 dark:text-[#F8FAFC]">{w.displayName}</p>
                      <p className="text-[11px] text-[#475569] dark:text-[#94A3B8]">{w.email}</p>
                    </td>
                    <td className="py-2.5 px-3 text-[#475569] dark:text-[#94A3B8]">
                      {w.role === 'company_admin' ? 'Admin' : 'Staff'}
                      {w.status !== 'active' ? ` (${w.status})` : ''}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      <span className="font-semibold">{totalPaidRem}</span>
                      {w.allocatedRemaining > 0 && w.purchasedRemaining > 0 && (
                        <span className="block text-[10px] text-[#475569] dark:text-[#94A3B8]">
                          {w.purchasedRemaining} direct · {w.allocatedRemaining} alloc
                        </span>
                      )}
                      {w.aiRefundHold && (
                        <span className="block text-[10px] text-[#E11D48] dark:text-[#FB7185]">
                          Hold ({w.shortfallCredits || 0} shortfall)
                        </span>
                      )}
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
                        {totalPaidRem > 0 && w.uid !== currentUid && (
                          <button
                            type="button"
                            onClick={() => {
                              setReassignSource(w);
                              const candidate = workspaceMembers.find(
                                (m) => m.status === 'active' && m.uid !== w.uid
                              );
                              setReassignTargetUid(candidate?.uid || currentUid);
                            }}
                            className="p-1.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer"
                            title="Transfer eligible credits on staff handover (audited)"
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
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Legacy wallet migration audit */}
      <div className="p-3 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#090D16] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-[#475569] dark:text-[#94A3B8]">
          <ShieldCheck className="w-4 h-4 text-[#2563EB] shrink-0" />
          <span>
            {migrationAudit
              ? `Migration audit status: ${String(migrationAudit.status || 'checked')} (${Array.isArray(migrationAudit.findings) ? migrationAudit.findings.length : 0} item(s))`
              : 'Verify workspace wallet isolation & audit any legacy shared workspace balances.'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={migrationLoading}
            onClick={() => void handleRunMigrationAudit()}
            className="h-7 px-2.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] text-[11px] font-medium cursor-pointer disabled:opacity-50"
          >
            {migrationLoading ? 'Checking…' : 'Audit Legacy Wallets'}
          </button>
          {migrationAudit && migrationAudit.status === 'pending' && (
            <button
              type="button"
              disabled={migrationLoading}
              onClick={() => void handleApplyMigration()}
              className="h-7 px-2.5 rounded-[6px] bg-[#2563EB] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
            >
              Apply Safe Migration
            </button>
          )}
        </div>
      </div>

      {buyForUid && (
        <AiTopUpModal
          workspaceId={workspaceId}
          isAdmin={isAdmin}
          currentUid={currentUid}
          members={workspaceMembers}
          packs={packs}
          defaultRecipientUid={buyForUid}
          onClose={() => {
            setBuyForUid(null);
            void loadData();
          }}
        />
      )}

      {allocOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setAllocOpen(false)} aria-hidden="true" />
          <form
            ref={allocDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="alloc-ai-credits-title"
            tabIndex={-1}
            onSubmit={handleAllocateFromAdmin}
            className="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 space-y-3 text-xs shadow-2xl focus:outline-none"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 id="alloc-ai-credits-title" className="text-sm font-semibold font-display">
                Allocate Purchased AI Credits to Staff
              </h4>
              <button
                type="button"
                aria-label="Close allocate AI credits dialog"
                onClick={() => setAllocOpen(false)}
                className="p-1 rounded-[6px] text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[#475569] dark:text-[#94A3B8]">
              Available in your Admin purchased balance: <strong className="font-mono">{adminOwnPaidBalance}</strong>. Lifetime free requests cannot be allocated to Staff.
            </p>
            <select
              aria-label="Target staff member"
              value={allocTargetUid}
              onChange={(e) => setAllocTargetUid(e.target.value)}
              className="w-full h-9 px-2.5 studio-input rounded-[6px]"
            >
              {activeStaffMembers.map((m) => (
                <option key={m.uid} value={m.uid}>
                  {m.displayName || m.email}
                </option>
              ))}
            </select>
            <input
              type="number"
              aria-label="Credits to allocate"
              min={1}
              max={Math.max(1, adminOwnPaidBalance)}
              value={allocAmount}
              onChange={(e) => setAllocAmount(e.target.value)}
              className="w-full h-9 px-2.5 font-mono tabular-nums studio-input rounded-[6px]"
              placeholder="Credits to allocate"
            />
            <input
              aria-label="Allocation note"
              value={allocReason}
              onChange={(e) => setAllocReason(e.target.value)}
              className="w-full h-9 px-2.5 studio-input rounded-[6px]"
              placeholder="Allocation note (optional)"
            />
            {allocError && (
              <p role="alert" className="text-[#E11D48] dark:text-[#FB7185]">
                {allocError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAllocOpen(false)}
                className="px-3 py-1.5 rounded-[6px] text-slate-600 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={allocSubmitting || !allocTargetUid}
                className="px-3.5 py-1.5 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
              >
                {allocSubmitting ? 'Allocating…' : 'Allocate Credits'}
              </button>
            </div>
          </form>
        </div>
      )}

      {reassignSource && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setReassignSource(null)} aria-hidden="true" />
          <form
            ref={reassignDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="reassign-ai-credits-title"
            tabIndex={-1}
            onSubmit={handleReassign}
            className="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 space-y-3 text-xs shadow-2xl focus:outline-none"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 id="reassign-ai-credits-title" className="text-sm font-semibold font-display">
                Transfer Staff Purchased AI Credits
              </h4>
              <button
                type="button"
                aria-label="Close transfer staff AI credits dialog"
                onClick={() => setReassignSource(null)}
                className="p-1 rounded-[6px] text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[#475569] dark:text-[#94A3B8]">
              Transfers <strong>{reassignSource.displayName}</strong>&apos;s entire eligible balance (<strong>{reassignSource.purchasedRemaining + reassignSource.allocatedRemaining}</strong> credits) to an active replacement while preserving purchase provenance and disabling source AI access. For full employee resignation with CRM record handover, use the Team Departure Wizard below.
            </p>
            <select
              aria-label="Replacement team member"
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
              required
              aria-label="Audit reason"
              value={reassignReason}
              onChange={(e) => setReassignReason(e.target.value)}
              className="w-full h-9 px-2.5 studio-input rounded-[6px]"
              placeholder="Audit reason (e.g. Role handover)"
            />
            {reassignError && (
              <p role="alert" className="text-[#E11D48] dark:text-[#FB7185]">
                {reassignError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReassignSource(null)}
                className="px-3 py-1.5 rounded-[6px] text-slate-600 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer"
              >
                Confirm Credit Transfer
              </button>
            </div>
          </form>
        </div>
      )}

      {ledgerFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setLedgerFor(null)} aria-hidden="true" />
          <div
            ref={ledgerDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="ai-credit-ledger-title"
            tabIndex={-1}
            className="relative z-10 w-full max-w-lg max-h-[80vh] flex flex-col bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] overflow-hidden text-xs shadow-2xl focus:outline-none"
          >
            <div className="px-4 py-3 border-b border-[#E2E8F0] dark:border-[#1E293B] flex items-center justify-between gap-2">
              <h4 id="ai-credit-ledger-title" className="font-semibold font-display">
                AI Credit Ledger · {ledgerFor.displayName}
              </h4>
              <button
                type="button"
                aria-label="Close AI credit ledger dialog"
                onClick={() => setLedgerFor(null)}
                className="p-1 rounded-[6px] text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] cursor-pointer"
              >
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
                      <p className="font-medium capitalize">
                        {(entry.ledgerType || entry.type).replace(/_/g, ' ')}
                      </p>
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
