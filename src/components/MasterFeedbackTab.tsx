import React, { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  CheckCircle2,
  Gift,
  Image as ImageIcon,
  MessageSquare,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import type { ClientFeedbackReport } from './FeedbackView';

interface MasterFeedbackTabProps {
  authUser: User | null;
  reports: ClientFeedbackReport[];
  unreadCount: number;
  loading: boolean;
  searchQuery: string;
  onRefresh: () => Promise<void> | void;
  onActionSuccess: (message: string, giftedPass?: boolean) => Promise<void> | void;
  onActionError: (message: string) => void;
}

export const MasterFeedbackTab: React.FC<MasterFeedbackTabProps> = ({
  authUser,
  reports,
  unreadCount,
  loading,
  searchQuery,
  onRefresh,
  onActionSuccess,
  onActionError,
}) => {
  const [statusFilter, setStatusFilter] = useState<'all' | 'under_review' | 'verified_gifted' | 'closed'>('all');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyReportId, setBusyReportId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  const filteredReports = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return reports.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!q) return true;
      const hay = `${r.userDisplayName} ${r.userEmail} ${r.workspaceId} ${r.module} ${r.description}`.toLowerCase();
      return hay.includes(q);
    });
  }, [reports, statusFilter, searchQuery]);

  const runAction = async (
    report: ClientFeedbackReport,
    action: 'reply' | 'close' | 'verify_and_gift_30d'
  ) => {
    if (!authUser || busyReportId) return;
    const draft = (replyDrafts[report.id] ?? report.adminReply ?? '').trim();
    if (action === 'reply' && !draft) {
      onActionError('Please enter a thank-you or response message before saving.');
      return;
    }
    setBusyReportId(report.id);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch(`/api/master/feedback/${encodeURIComponent(report.id)}/action`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action,
          ...(draft ? { adminReply: draft } : {}),
        }),
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (!resp.ok || !data?.ok) {
        onActionError(data?.error || 'Unable to process feedback action.');
        return;
      }
      if (action === 'verify_and_gift_30d') {
        await onActionSuccess(
          `Verified bug report from ${report.userEmail} and gifted a 30-Day Pass to workspace ${report.workspaceId}.`,
          true
        );
      } else if (action === 'close') {
        await onActionSuccess(`Closed bug report ${report.id}.`, false);
      } else {
        await onActionSuccess(`Saved admin reply for ${report.userEmail}.`, false);
      }
    } catch (err) {
      onActionError(err instanceof Error ? err.message : 'Unable to reach Master feedback API.');
    } finally {
      setBusyReportId(null);
    }
  };

  const handleOpenScreenshot = async (report: ClientFeedbackReport) => {
    if (!authUser || !report.screenshotUrl) return;
    setLoadingPreview(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch(report.screenshotUrl, {
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        onActionError('Unable to load attached screenshot.');
        return;
      }
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      setPreviewUrl((prev) => {
        if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
        return objUrl;
      });
    } finally {
      setLoadingPreview(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="master-feedback-tab">
      <div className="bg-white border border-slate-200/90 rounded-xl px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {(
            [
              { id: 'all', label: `All Reports (${reports.length})` },
              { id: 'under_review', label: `Unread / Review (${unreadCount})` },
              { id: 'verified_gifted', label: 'Verified & 30d Gifted' },
              { id: 'closed', label: 'Closed' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setStatusFilter(f.id)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap shrink-0 ${
                statusFilter === f.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={loading}
          className="h-8.5 px-3 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh Inbox</span>
        </button>
      </div>

      {filteredReports.length === 0 ? (
        <div className="bg-white border border-slate-200/90 rounded-xl p-10 text-center shadow-xs space-y-1.5">
          <MessageSquare className="w-6 h-6 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-900">
            {loading ? 'Loading user feedback reports...' : 'No matching bug reports'}
          </p>
          <p className="text-xs text-slate-500">
            Customer bug reports and attached screenshots appear here for manual review and 1-click
            30-Day Pass rewards.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredReports.map((rep) => {
            const isBusy = busyReportId === rep.id;
            const currentReply = replyDrafts[rep.id] ?? rep.adminReply ?? '';
            const statusClass =
              rep.status === 'verified_gifted'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : rep.status === 'closed'
                  ? 'bg-slate-100 text-slate-700 border-slate-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200';
            const statusLabel =
              rep.status === 'verified_gifted'
                ? 'Verified & 30-Day Pass Gifted'
                : rep.status === 'closed'
                  ? 'Closed'
                  : 'Under Review';

            return (
              <div
                key={rep.id}
                data-testid={`master-feedback-item-${rep.id}`}
                className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-xs space-y-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">
                        {rep.userDisplayName}
                      </span>
                      <span className="text-xs text-slate-500">{rep.userEmail}</span>
                      <span className="text-slate-300">·</span>
                      <span className="text-xs font-mono text-slate-600">
                        WS: {rep.workspaceId}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-blue-700">{rep.module}</span>
                      <span className="text-slate-300">·</span>
                      <span className="font-mono tabular-nums text-slate-500">
                        {new Date(rep.createdAt).toLocaleString()}
                      </span>
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center px-2.5 py-1 rounded-md border text-xs font-semibold shrink-0 ${statusClass}`}
                  >
                    {statusLabel}
                  </span>
                </div>

                <div className="bg-slate-50 border border-slate-200/80 rounded-lg p-3.5 text-xs text-slate-800 whitespace-pre-wrap leading-relaxed">
                  {rep.description}
                </div>

                {rep.hasScreenshot && rep.screenshotUrl && (
                  <div>
                    <button
                      type="button"
                      disabled={loadingPreview}
                      onClick={() => void handleOpenScreenshot(rep)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>
                        Preview Attached Screenshot (
                        {rep.screenshotSizeBytes
                          ? `${Math.max(1, Math.round(rep.screenshotSizeBytes / 1024))} KB`
                          : 'Image'}
                        )
                      </span>
                    </button>
                  </div>
                )}

                <div className="pt-2 border-t border-slate-100 space-y-2.5">
                  <label
                    htmlFor={`reply-${rep.id}`}
                    className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
                  >
                    Admin Thank-You / Status Reply
                  </label>
                  <textarea
                    id={`reply-${rep.id}`}
                    rows={2}
                    maxLength={2000}
                    value={currentReply}
                    onChange={(e) =>
                      setReplyDrafts((prev) => ({ ...prev, [rep.id]: e.target.value }))
                    }
                    placeholder="Write a thank-you note or troubleshooting update visible to the customer..."
                    className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(rep, 'reply')}
                        className="h-8.5 px-3 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Save Reply</span>
                      </button>

                      {rep.status === 'under_review' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runAction(rep, 'close')}
                          className="h-8.5 px-3 text-xs font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 disabled:opacity-50 rounded-lg cursor-pointer"
                        >
                          Close Report
                        </button>
                      )}
                    </div>

                    {rep.status === 'verified_gifted' ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>
                          +30 Days Gifted{' '}
                          {rep.bountyGrantedAt
                            ? `(${new Date(rep.bountyGrantedAt).toLocaleDateString()})`
                            : ''}
                        </span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`verify-gift-btn-${rep.id}`}
                        onClick={() => void runAction(rep, 'verify_and_gift_30d')}
                        className="h-9 px-3.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
                      >
                        <Gift className="w-3.5 h-3.5" />
                        <span>{isBusy ? 'Applying Reward...' : 'Verify & Gift 30-Day Pass'}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {previewUrl && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
          onClick={() => setPreviewUrl(null)}
        >
          <div
            className="bg-white rounded-xl border border-slate-200 max-w-4xl w-full p-3 space-y-2 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-semibold text-slate-800">
                Customer Bug Screenshot
              </span>
              <button
                type="button"
                onClick={() => setPreviewUrl(null)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={previewUrl}
              alt="Customer bug report screenshot preview"
              className="w-full max-h-[80vh] object-contain rounded-lg bg-slate-50"
            />
          </div>
        </div>
      )}
    </div>
  );
};
