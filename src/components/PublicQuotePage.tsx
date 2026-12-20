import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Loader2,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { buildQuoteOrInvoicePdf, downloadQuoteOrInvoicePdf } from '../lib/pdfExport';
import { Quote, QuoteApprovalEvent } from '../types/crm';
import { formatCurrency, formatShortDate } from '../utils/formatters';

interface PublicQuoteSnapshot {
  workspaceId: string;
  quoteId: string;
  number: string;
  title: string;
  kind: 'Quote' | 'Invoice';
  workspaceName: string;
  currency: string;
  issueDate: string;
  dueDate: string;
  clientName: string;
  companyName: string;
  contactName: string;
  items: Array<{
    id: string;
    description: string;
    quantity: number;
    unitPrice: number;
  }>;
  taxRate: number;
  discount: number;
  total: number;
  notes: string;
  version: number;
  status: 'active' | 'accepted' | 'rejected' | 'revoked' | 'superseded' | 'expired';
  expiresAt: string;
  lastApprovalEvent: QuoteApprovalEvent | null;
}

interface PublicQuotePageProps {
  workspaceId: string;
  token: string;
}

export const PublicQuotePage: React.FC<PublicQuotePageProps> = ({ workspaceId, token }) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quote, setQuote] = useState<PublicQuoteSnapshot | null>(null);

  // Sign & approve state
  const [signerName, setSignerName] = useState('');
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Decline state
  const [showDeclineModal, setShowDeclineModal] = useState(false);
  const [rejectionReason, setRejectionReason] = useState('');

  // PDF downloading
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  useEffect(() => {
    let active = true;
    const fetchQuote = async () => {
      setLoading(true);
      setError(null);
      try {
        const resp = await fetch(
          `/api/public/quotes/${encodeURIComponent(workspaceId)}/${encodeURIComponent(token)}`
        );
        if (!resp.ok) {
          const body = (await resp.json().catch(() => ({}))) as { error?: string };
          if (active) {
            setError(body.error || 'This quote proposal is unavailable or invalid.');
            setLoading(false);
          }
          return;
        }
        const data = (await resp.json()) as { ok: boolean; quote: PublicQuoteSnapshot };
        if (active) {
          setQuote(data.quote);
          setLoading(false);
        }
      } catch {
        if (active) {
          setError('Unable to load proposal due to a network error. Please refresh.');
          setLoading(false);
        }
      }
    };

    void fetchQuote();
    return () => {
      active = false;
    };
  }, [workspaceId, token]);

  const handleApprove = async () => {
    if (!signerName.trim() || signerName.trim().length < 2) {
      setActionError('Please enter your full legal name to approve this proposal.');
      return;
    }
    if (!consentConfirmed) {
      setActionError('Please confirm your documented approval before proceeding.');
      return;
    }

    setSubmitting(true);
    setActionError(null);
    try {
      const resp = await fetch(
        `/api/public/quotes/${encodeURIComponent(workspaceId)}/${encodeURIComponent(token)}/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'accept',
            signerName: signerName.trim(),
            consentConfirmed: true,
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        quote?: PublicQuoteSnapshot;
        approvalEvent?: QuoteApprovalEvent;
      };
      if (!resp.ok) {
        setActionError(data.error || 'Failed to record approval. Please check your details.');
        return;
      }

      setActionSuccess('Proposal approved successfully. A copy has been recorded.');
      if (quote) {
        setQuote({
          ...quote,
          status: 'accepted',
          lastApprovalEvent: data.approvalEvent || {
            id: 'evt_now',
            action: 'accepted',
            signerName: signerName.trim(),
            timestamp: new Date().toISOString(),
          },
        });
      }
    } catch {
      setActionError('Network error while recording approval. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecline = async () => {
    setSubmitting(true);
    setActionError(null);
    try {
      const resp = await fetch(
        `/api/public/quotes/${encodeURIComponent(workspaceId)}/${encodeURIComponent(token)}/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'reject',
            rejectionReason: rejectionReason.trim() || undefined,
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        approvalEvent?: QuoteApprovalEvent;
      };
      if (!resp.ok) {
        setActionError(data.error || 'Failed to record response. Please retry.');
        return;
      }

      setShowDeclineModal(false);
      setActionSuccess('You have declined this proposal. The sender has been notified.');
      if (quote) {
        setQuote({
          ...quote,
          status: 'rejected',
          lastApprovalEvent: data.approvalEvent || {
            id: 'evt_now',
            action: 'rejected',
            rejectionReason: rejectionReason.trim(),
            timestamp: new Date().toISOString(),
          },
        });
      }
    } catch {
      setActionError('Network error while declining proposal. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!quote || downloadingPdf) return;
    setDownloadingPdf(true);
    try {
      const mockQuoteObj: Quote = {
        id: quote.quoteId,
        ownerId: '',
        ownerName: quote.workspaceName,
        number: quote.number,
        kind: quote.kind,
        title: quote.title,
        dealId: '',
        dealTitle: '',
        companyId: '',
        companyName: quote.companyName,
        contactId: '',
        contactName: quote.contactName,
        status: quote.status === 'accepted' ? 'Accepted' : quote.status === 'rejected' ? 'Draft' : 'Sent',
        issueDate: quote.issueDate,
        dueDate: quote.dueDate,
        taxRate: quote.taxRate,
        discount: quote.discount,
        items: quote.items,
        total: quote.total,
        currencyCode: quote.currency,
        notes: quote.notes,
        createdAt: new Date(quote.issueDate),
        updatedAt: new Date(),
      };

      await downloadQuoteOrInvoicePdf({
        quote: mockQuoteObj,
        workspaceName: quote.workspaceName,
        baseCurrency: quote.currency,
        contact: quote.contactName ? { firstName: quote.contactName, lastName: '', email: '' } as any : undefined,
        company: quote.companyName ? { name: quote.companyName } as any : undefined,
      });
    } finally {
      setDownloadingPdf(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col items-center justify-center p-4">
        <div className="p-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl flex flex-col items-center gap-3 text-slate-600 dark:text-slate-300">
          <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
          <p className="text-sm font-medium">Loading proposal...</p>
        </div>
      </div>
    );
  }

  if (error || !quote) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md p-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl text-center space-y-3">
          <div className="w-12 h-12 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 flex items-center justify-center mx-auto text-rose-600">
            <AlertCircle className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">
            Proposal Unavailable
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {error || 'This link may have expired or been revoked.'}
          </p>
        </div>
      </div>
    );
  }

  const isAccepted = quote.status === 'accepted';
  const isRejected = quote.status === 'rejected';
  const isExpired = quote.status === 'expired';
  const isRevoked = quote.status === 'revoked';
  const isSuperseded = quote.status === 'superseded';
  const isActive = quote.status === 'active';

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100 py-8 px-4 sm:px-6">
      <div className="max-w-3xl mx-auto space-y-6">
        {/* Status Alert Banner */}
        {isAccepted && (
          <div className="p-4 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-xl flex items-start gap-3 text-emerald-900 dark:text-emerald-200 text-sm">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Proposal Approved &amp; Documented</p>
              <p className="text-xs text-emerald-800 dark:text-emerald-300 mt-0.5">
                Approved by{' '}
                <strong>{quote.lastApprovalEvent?.signerName || 'Customer'}</strong> on{' '}
                {quote.lastApprovalEvent?.timestamp
                  ? new Date(quote.lastApprovalEvent.timestamp).toLocaleString()
                  : 'recently'}
                .
              </p>
            </div>
          </div>
        )}

        {isRejected && (
          <div className="p-4 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-xl flex items-start gap-3 text-rose-900 dark:text-rose-200 text-sm">
            <XCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Proposal Declined</p>
              <p className="text-xs text-rose-800 dark:text-rose-300 mt-0.5">
                This proposal was declined on{' '}
                {quote.lastApprovalEvent?.timestamp
                  ? new Date(quote.lastApprovalEvent.timestamp).toLocaleDateString()
                  : 'file'}
                .
                {quote.lastApprovalEvent?.rejectionReason
                  ? ` Note: "${quote.lastApprovalEvent.rejectionReason}"`
                  : ''}
              </p>
            </div>
          </div>
        )}

        {isExpired && (
          <div className="p-4 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-xl flex items-start gap-3 text-amber-900 dark:text-amber-200 text-sm">
            <Clock className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Proposal Expired</p>
              <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                This quote expired on {formatShortDate(quote.expiresAt)}. Please contact{' '}
                {quote.workspaceName} for an updated proposal.
              </p>
            </div>
          </div>
        )}

        {isRevoked && (
          <div className="p-4 bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-800 rounded-xl flex items-start gap-3 text-slate-800 dark:text-slate-200 text-sm">
            <ShieldAlert className="w-5 h-5 text-slate-500 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Proposal Link Revoked</p>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                This link was cancelled by {quote.workspaceName}.
              </p>
            </div>
          </div>
        )}

        {isSuperseded && (
          <div className="p-4 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-xl flex items-start gap-3 text-blue-900 dark:text-blue-200 text-sm">
            <Clock className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Newer Version Available</p>
              <p className="text-xs text-blue-800 dark:text-blue-300 mt-0.5">
                This version has been superseded by a newer quote. Please check your inbox or
                request the updated link.
              </p>
            </div>
          </div>
        )}

        {/* Main Document Card */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl overflow-hidden">
          {/* Header */}
          <div className="p-6 sm:p-8 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wider">
                {quote.kind}
              </span>
              <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-display mt-0.5">
                {quote.workspaceName}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{quote.title}</p>
            </div>

            <div className="flex flex-col sm:items-end gap-2 text-xs">
              <span className="font-mono font-bold text-base text-slate-900 dark:text-slate-100">
                {quote.number}
              </span>
              <div className="flex items-center gap-3 text-slate-500 dark:text-slate-400 font-mono">
                <span>Issued: {formatShortDate(quote.issueDate)}</span>
                <span>Due: {formatShortDate(quote.dueDate)}</span>
              </div>
              <button
                type="button"
                onClick={handleDownloadPdf}
                disabled={downloadingPdf}
                className="mt-1 h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{downloadingPdf ? 'Building PDF...' : 'Download PDF'}</span>
              </button>
            </div>
          </div>

          {/* Client Details */}
          <div className="p-6 sm:p-8 bg-slate-50/70 dark:bg-slate-950/40 border-b border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <span className="text-slate-500 dark:text-slate-400 block font-medium">Prepared For:</span>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                {quote.companyName || quote.contactName || quote.clientName}
              </p>
              {quote.contactName && quote.companyName && (
                <p className="text-slate-600 dark:text-slate-400 mt-0.5">{quote.contactName}</p>
              )}
            </div>
            <div className="sm:text-right">
              <span className="text-slate-500 dark:text-slate-400 block font-medium">Expires On:</span>
              <p className="text-sm font-semibold text-slate-800 dark:text-slate-200 mt-0.5 font-mono">
                {formatShortDate(quote.expiresAt)}
              </p>
            </div>
          </div>

          {/* Line Items Table */}
          <div className="p-6 sm:p-8 overflow-x-auto">
            <table className="w-full min-w-[500px] text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-semibold">
                  <th className="py-2.5 px-3">Description</th>
                  <th className="py-2.5 px-3 text-right">Qty</th>
                  <th className="py-2.5 px-3 text-right">Unit Price</th>
                  <th className="py-2.5 px-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {quote.items.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30">
                    <td className="py-3 px-3 font-medium text-slate-900 dark:text-slate-100">
                      {item.description}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      {item.quantity}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      {formatCurrency(item.unitPrice, quote.currency)}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatCurrency(item.quantity * item.unitPrice, quote.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* Totals Summary */}
            <div className="mt-6 flex justify-end">
              <div className="w-72 space-y-2 text-xs">
                {quote.discount > 0 && (
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Discount</span>
                    <span className="font-mono tabular-nums">
                      -{formatCurrency(quote.discount, quote.currency)}
                    </span>
                  </div>
                )}
                {quote.taxRate > 0 && (
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Tax ({quote.taxRate}%)</span>
                    <span className="font-mono tabular-nums">Included</span>
                  </div>
                )}
                <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex justify-between items-baseline">
                  <span className="font-bold text-sm text-slate-900 dark:text-slate-100">
                    Total Due
                  </span>
                  <span className="text-xl font-bold font-mono text-slate-900 dark:text-slate-100">
                    {formatCurrency(quote.total, quote.currency)}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Notes */}
          {quote.notes && (
            <div className="px-6 sm:px-8 pb-6 text-xs text-slate-600 dark:text-slate-400 border-t border-slate-100 dark:border-slate-800/80 pt-4">
              <span className="font-semibold text-slate-900 dark:text-slate-200 block mb-1">
                Terms &amp; Notes
              </span>
              <p className="whitespace-pre-wrap leading-relaxed">{quote.notes}</p>
            </div>
          )}

          {/* Action Footer */}
          {isActive && (
            <div className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Accept &amp; Approve Proposal
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                  Provide your full legal name below to confirm documented customer approval.
                </p>
              </div>

              {actionError && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg text-xs font-medium text-rose-800 dark:text-rose-200">
                  {actionError}
                </div>
              )}

              {actionSuccess && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-200">
                  {actionSuccess}
                </div>
              )}

              <div className="space-y-3">
                <input
                  type="text"
                  required
                  placeholder="Your Full Legal Name (Signer) *"
                  value={signerName}
                  onChange={(e) => setSignerName(e.target.value)}
                  className="w-full h-10 px-3.5 text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600"
                />

                <label className="flex items-start gap-2.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={consentConfirmed}
                    onChange={(e) => setConsentConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="leading-relaxed">
                    I confirm my documented customer approval of this proposal and its line items.
                    (Note: This is a commercial approval record and commercial authorization, not a legally certified digital signature).
                  </span>
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowDeclineModal(true)}
                  className="h-10 px-4 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg border border-rose-200 dark:border-rose-800 cursor-pointer"
                >
                  Decline Proposal
                </button>

                <button
                  type="button"
                  disabled={submitting || !signerName.trim() || !consentConfirmed}
                  onClick={handleApprove}
                  className="h-10 px-5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-2 cursor-pointer shadow-sm"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Recording Approval...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Approve Proposal</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Decline Modal */}
        {showDeclineModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60">
            <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-6 space-y-4">
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                Decline Proposal
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Please let {quote.workspaceName} know why you are declining so they can adjust the
                scope or budget.
              </p>
              <textarea
                rows={3}
                placeholder="Optional feedback or reason for declining..."
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
                className="w-full p-3 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600"
              />
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowDeclineModal(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleDecline}
                  className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {submitting ? 'Declining...' : 'Confirm Decline'}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="text-center text-[11px] text-slate-400">
          Powered by{' '}
          <a
            href="https://veylocrm.com"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:underline text-slate-500 font-medium"
          >
            Veylo CRM
          </a>
        </div>
      </div>
    </div>
  );
};
