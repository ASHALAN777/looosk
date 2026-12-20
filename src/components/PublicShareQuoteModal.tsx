import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Globe,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { auth, isFirebaseConfigured } from '../lib/firebase';
import { getActiveWorkspaceHeaderId } from '../lib/authHeaders';
import type { CrmActions } from '../hooks/useCrmData';
import type { Quote, QuotePublicShareLink } from '../types/crm';
import { AccessibleDialog } from './AccessibleDialog';

export interface PublicShareQuoteModalProps {
  quote: Quote | null;
  workspaceId: string;
  workspaceName: string;
  currency: string;
  actions: CrmActions;
  onClose: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
}

export const PublicShareQuoteModal: React.FC<PublicShareQuoteModalProps> = ({
  quote,
  workspaceId,
  workspaceName,
  currency,
  actions,
  onClose,
  isDemoMode = false,
  onRequireAuth,
}) => {
  const [expiresInDays, setExpiresInDays] = useState<number>(14);
  const [notifyEmail, setNotifyEmail] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  if (!quote) return null;

  const publicShare = quote.publicShare;
  const isExpired = publicShare && new Date(publicShare.expiresAt).getTime() <= Date.now();
  const currentStatus = isExpired ? 'expired' : publicShare?.status || 'unshared';

  const shareUrl = publicShare?.token
    ? `${typeof window !== 'undefined' ? window.location.origin : ''}/q/${workspaceId}/${publicShare.token}`
    : '';

  const handleCopyLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Ignored
    }
  };

  const getAuthToken = async (): Promise<string | null> => {
    if (isFirebaseConfigured && auth?.currentUser) {
      return auth.currentUser.getIdToken();
    }
    return null;
  };

  const handleCreateOrRotateShare = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Public Quote Proposals');
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const token = await getAuthToken();
      const wsId = getActiveWorkspaceHeaderId() || workspaceId;
      const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/quotes/${encodeURIComponent(quote.id)}/share`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(wsId ? { 'X-Workspace-Id': wsId } : {}),
        },
        body: JSON.stringify({
          quoteSnapshot: quote,
          expiresInDays,
          workspaceName,
          currency,
          notifyEmail: notifyEmail.trim() || undefined,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        share?: QuotePublicShareLink;
        error?: string;
      };

      if (!res.ok || !data.share) {
        throw new Error(data.error || 'Failed to generate public proposal link.');
      }

      await actions.updateQuote(quote.id, {
        publicShare: data.share,
        version: (quote.version || 1) + 1,
      });

      setSuccessMsg('Active proposal share link generated! Previous versions were auto-invalidated.');
      setTimeout(() => setSuccessMsg(null), 4000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to share quote.');
    } finally {
      setLoading(false);
    }
  };

  const handleRevokeShare = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Public Quote Proposals');
      return;
    }
    setLoading(true);
    setErrorMsg(null);

    try {
      const token = await getAuthToken();
      const wsId = getActiveWorkspaceHeaderId() || workspaceId;
      const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/quotes/${encodeURIComponent(quote.id)}/revoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(wsId ? { 'X-Workspace-Id': wsId } : {}),
        },
      });

      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to revoke proposal share link.');
      }

      if (quote.publicShare) {
        await actions.updateQuote(quote.id, {
          publicShare: { ...quote.publicShare, status: 'revoked' },
        });
      }
      setSuccessMsg('Proposal share link has been revoked.');
      setTimeout(() => setSuccessMsg(null), 3500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to revoke share link.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <AccessibleDialog
      isOpen={Boolean(quote)}
      onClose={onClose}
      title={`Share Proposal: ${quote.title}`}
      maxWidthClassName="max-w-xl"
    >
      <div className="space-y-4 text-xs">
        {/* Status Pill Strip */}
        <div className="flex items-center justify-between p-3 bg-slate-50 dark:bg-[#161F30] rounded-xl border border-slate-200 dark:border-[#1E293B]">
          <div className="space-y-0.5">
            <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Quote Number</span>
            <span className="font-bold text-slate-900 dark:text-slate-100 font-mono">
              {quote.number || quote.id}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">Proposal Status:</span>
            {currentStatus === 'active' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                Active Link (v{quote.version || 1})
              </span>
            )}
            {currentStatus === 'accepted' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                <Check className="w-3 h-3" /> Approved by Customer
              </span>
            )}
            {currentStatus === 'rejected' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 flex items-center gap-1">
                <XCircle className="w-3 h-3" /> Declined by Customer
              </span>
            )}
            {currentStatus === 'revoked' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                Revoked
              </span>
            )}
            {currentStatus === 'expired' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                Expired
              </span>
            )}
            {currentStatus === 'unshared' && (
              <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-500">
                Not Shared Yet
              </span>
            )}
          </div>
        </div>

        {/* Feedback messages */}
        {errorMsg && (
          <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
        {successMsg && (
          <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Public Share Link Card */}
        {shareUrl && currentStatus === 'active' && (
          <div className="space-y-2 p-3 bg-white dark:bg-slate-900 rounded-xl border border-blue-200 dark:border-blue-900/60 shadow-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                Live Customer Proposal URL
              </span>
              <span className="text-slate-500 font-mono">
                Expires: {publicShare?.expiresAt ? new Date(publicShare.expiresAt).toLocaleDateString() : 'Never'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                value={shareUrl}
                className="flex-1 h-9 px-3 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-800 dark:text-slate-200 font-mono select-all"
              />
              <button
                type="button"
                onClick={() => void handleCopyLink()}
                className="h-9 px-3 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-lg inline-flex items-center gap-1 cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? 'Copied!' : 'Copy'}</span>
              </button>
              <a
                href={shareUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-9 px-3 text-xs font-semibold border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg inline-flex items-center gap-1"
                title="Preview Proposal as Customer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        )}

        {/* Expiry & Configuration */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
          <div>
            <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400 block mb-1">
              Link Expiration Window
            </label>
            <select
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(Number(e.target.value))}
              className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-800 dark:text-slate-200"
            >
              <option value={7}>7 Days</option>
              <option value={14}>14 Days (Default)</option>
              <option value={30}>30 Days</option>
              <option value={60}>60 Days</option>
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400 block mb-1">
              Notification Email (On Acceptance)
            </label>
            <input
              type="email"
              value={notifyEmail}
              onChange={(e) => setNotifyEmail(e.target.value)}
              placeholder="team@example.com"
              className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-800 dark:text-slate-200"
            />
          </div>
        </div>

        {/* Customer Approval Audit Trail */}
        {quote.approvalAudit && quote.approvalAudit.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-[#1E293B]">
            <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider block flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Customer Approval Audit Trail</span>
            </span>

            <div className="divide-y divide-slate-100 dark:divide-[#1E293B] border border-slate-200 dark:border-[#1E293B] rounded-lg overflow-hidden bg-white dark:bg-slate-900">
              {quote.approvalAudit.map((evt, i) => (
                <div key={i} className="p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {evt.signerName} {evt.signerEmail ? `(${evt.signerEmail})` : ''}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded font-semibold text-[10px] ${
                        evt.action === 'accepted'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200'
                          : 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200'
                      }`}
                    >
                      {evt.action === 'accepted' ? 'ACCEPTED' : 'DECLINED'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono flex items-center justify-between">
                    <span>{new Date(evt.timestamp).toLocaleString()}</span>
                    <span>IP Hash: {evt.ipHash?.slice(0, 16)}...</span>
                  </div>
                  {evt.notes && (
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 italic">
                      Notes: &ldquo;{evt.notes}&rdquo;
                    </p>
                  )}
                  {evt.documentConsentNotice && (
                    <p className="text-[10px] text-slate-400 dark:text-slate-500 pt-0.5">
                      {evt.documentConsentNotice}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Buttons Bar */}
        <div className="flex items-center justify-between pt-3 border-t border-slate-100 dark:border-[#1E293B]">
          {publicShare && currentStatus === 'active' ? (
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleRevokeShare()}
              className="px-3 py-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg cursor-pointer"
            >
              Revoke Link
            </button>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleCreateOrRotateShare()}
              className="px-4 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{publicShare ? 'Regenerate Link (v+1)' : 'Create Public Share Link'}</span>
            </button>
          </div>
        </div>
      </div>
    </AccessibleDialog>
  );
};
