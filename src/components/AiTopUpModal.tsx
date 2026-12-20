import React, { useMemo, useRef, useState } from 'react';
import { Check, CreditCard, ShieldAlert, Sparkles, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import { AiCreditPackPublic } from '../lib/aiJobClient';
import { WorkspaceMember } from '../types/crm';
import { getClientAiCreditPacks } from '../lib/billingPlans';
import { validateDodoCheckoutUrl } from '../lib/checkoutUrlSecurity';

interface AiTopUpModalProps {
  workspaceId?: string;
  isAdmin: boolean;
  currentUid: string;
  members?: WorkspaceMember[];
  packs?: AiCreditPackPublic[];
  defaultRecipientUid?: string;
  onClose: () => void;
}

export const AiTopUpModal: React.FC<AiTopUpModalProps> = ({
  workspaceId,
  isAdmin,
  currentUid,
  members = [],
  packs,
  defaultRecipientUid,
  onClose,
}) => {
  const availablePacks = useMemo(() => {
    const fallback = getClientAiCreditPacks();
    if (!packs || packs.length === 0) return fallback;
    return packs.map((p) => {
      const envPack = fallback.find((f) => f.id === p.id);
      return {
        ...p,
        requests: p.requests,
        bonusRequests: 0,
        priceUsd: envPack ? envPack.priceUsd : p.priceUsd,
      };
    });
  }, [packs]);
  const activeMembers = useMemo(() => {
    const filtered = members.filter((m) => m.status === 'active');
    if (filtered.length > 0) return filtered;
    return [
      {
        uid: currentUid,
        email: 'Your account',
        displayName: 'Your account',
        role: isAdmin ? 'company_admin' : 'company_staff',
        status: 'active',
        seatAssigned: true,
        invitedAt: '',
      } as unknown as WorkspaceMember,
    ];
  }, [members, currentUid, isAdmin]);

  const [selectedPackId, setSelectedPackId] = useState<'ai_5' | 'ai_10' | 'ai_15'>('ai_10');
  const [recipientUid, setRecipientUid] = useState<string>(
    defaultRecipientUid || currentUid || activeMembers[0]?.uid || ''
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: true,
    containerRef: dialogRef,
    onClose,
    closeOnEscape: !submitting,
  });

  const selectedPack = availablePacks.find((p) => p.id === selectedPackId) || availablePacks[0];

  const handleCheckout = async () => {
    if (!isAdmin || submitting) return;
    const resolvedWorkspaceId = (workspaceId || '').trim();
    if (!resolvedWorkspaceId) {
      setError('Workspace context is missing. Please reload the page and try again.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/billing/create-checkout', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          workspaceId: resolvedWorkspaceId,
          addonType: 'ai_credits',
          aiPackId: selectedPack.id,
          targetUserId: recipientUid || currentUid,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.checkoutUrl) {
        setError(data?.error || 'Unable to start AI credit checkout right now.');
        return;
      }
      let safeCheckoutUrl: string;
      try {
        safeCheckoutUrl = validateDodoCheckoutUrl(data.checkoutUrl);
      } catch {
        setError('Payment provider returned an untrusted checkout URL. Redirect blocked.');
        return;
      }
      window.location.href = safeCheckoutUrl;
    } catch {
      setError('Network error starting checkout. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 overflow-y-auto">
      <div className="fixed inset-0 bg-black/70" onClick={onClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-topup-modal-title"
        tabIndex={-1}
        data-testid="ai-topup-modal"
        className="relative z-10 w-full max-w-xl bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] studio-modal studio-animate-in overflow-hidden focus:outline-none"
      >
        <div className="px-5 py-4 border-b border-[#E2E8F0] dark:border-[#1E293B] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
            <h2 id="ai-topup-modal-title" className="text-base font-semibold font-display tracking-[-0.02em] truncate">
              {isAdmin ? 'Buy Veylo AI Request Pack' : 'Veylo AI Request Balance'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close AI top-up dialog"
            className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] rounded-[6px] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {!isAdmin ? (
            <div className="p-4 rounded-[8px] bg-[#F1F5F9] dark:bg-[#161F30] border border-[#E2E8F0] dark:border-[#1E293B] flex items-start gap-3">
              <ShieldAlert className="w-5 h-5 text-[#2563EB] dark:text-[#3B82F6] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-slate-900 dark:text-[#F8FAFC]">
                  Managed by your Company Admin
                </p>
                <p className="text-xs text-[#475569] dark:text-[#94A3B8] leading-relaxed">
                  Only your Company Admin can purchase AI request packs or allocate credits to Staff accounts. Ask your Company Admin to purchase or assign AI requests to your personal AI wallet.
                </p>
              </div>
            </div>
          ) : (
            <>
              <p className="text-xs text-[#475569] dark:text-[#94A3B8] leading-relaxed">
                One-time Veylo AI request packs never expire and are credited directly to the selected member&apos;s individual AI wallet. No recurring subscription is added.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {availablePacks.map((pack) => {
                  const total = pack.requests;
                  const active = pack.id === selectedPackId;
                  return (
                    <button
                      key={pack.id}
                      type="button"
                      aria-pressed={active}
                      data-testid={`ai-pack-${pack.id}`}
                      onClick={() => setSelectedPackId(pack.id)}
                      className={`text-left p-3.5 rounded-[8px] border transition-colors cursor-pointer space-y-1.5 ${
                        active
                          ? 'bg-blue-50/70 dark:bg-[#172554] border-[#2563EB] dark:border-[#3B82F6]'
                          : 'bg-white dark:bg-[#161F30] border-[#E2E8F0] dark:border-[#1E293B] hover:border-slate-300 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
                          {pack.name.replace(/^AI\s+/, '')}
                        </span>
                        {active && (
                          <Check className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#3B82F6]" />
                        )}
                      </div>
                      <p className="text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-[#F8FAFC]">
                        ${pack.priceUsd}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#94A3B8]">
                        {total} requests
                      </p>
                    </button>
                  );
                })}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="ai-topup-recipient"
                  className="block text-xs font-medium text-slate-700 dark:text-[#F8FAFC]"
                >
                  Assign credits to team member
                </label>
                <select
                  id="ai-topup-recipient"
                  data-testid="ai-topup-recipient"
                  value={recipientUid}
                  onChange={(e) => setRecipientUid(e.target.value)}
                  className="w-full h-9 px-3 text-xs studio-input rounded-[6px]"
                >
                  {activeMembers.map((m) => (
                    <option key={m.uid} value={m.uid}>
                      {m.displayName || m.email}
                      {m.uid === currentUid ? ' (You)' : ''} ·{' '}
                      {m.role === 'company_admin' ? 'Admin' : 'Staff'}
                    </option>
                  ))}
                </select>
              </div>

              {error && (
                <div
                  role="alert"
                  data-testid="ai-topup-error"
                  className="p-2.5 rounded-[6px] border border-[#E11D48]/30 dark:border-[#FB7185]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185]"
                >
                  {error}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-2 text-xs font-medium text-[#475569] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] rounded-[6px] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleCheckout()}
                  data-testid="ai-topup-checkout-btn"
                  className="px-4 py-2 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] dark:bg-[#3B82F6] dark:hover:bg-[#2563EB] rounded-[6px] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <CreditCard className="w-3.5 h-3.5" />
                  <span>
                    {submitting
                      ? 'Opening Checkout…'
                      : `Buy ${selectedPack.requests} Requests · $${selectedPack.priceUsd}`}
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
