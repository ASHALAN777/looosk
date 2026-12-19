import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Gift,
  Image as ImageIcon,
  MessageSquarePlus,
  RefreshCw,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { Workspace } from '../types/crm';

export interface ClientFeedbackReport {
  id: string;
  userId: string;
  userEmail: string;
  userDisplayName: string;
  workspaceId: string;
  module: string;
  description: string;
  status: 'under_review' | 'verified_gifted' | 'closed';
  hasScreenshot: boolean;
  screenshotMimeType: string | null;
  screenshotSizeBytes: number | null;
  screenshotUrl: string | null;
  adminReply: string | null;
  adminRead: boolean;
  bountyPassDays: number;
  bountyGrantedAt: string | null;
  reviewedByEmail: string | null;
  createdAt: string;
  updatedAt: string;
}

const FEEDBACK_MODULE_OPTIONS = [
  'Dashboard',
  'Contacts & Companies',
  'Deals Pipeline',
  'Activities & Tasks',
  'Quotes & Invoices',
  'Campaigns & Forms',
  'Reports & Analytics',
  'Pricing & Billing',
  'Settings & BYOS Storage',
  'Authentication & Team Invites',
  'Other',
] as const;

const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

interface FeedbackViewProps {
  user: User | null;
  workspace: Workspace | null;
  displayName: string;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName?: string) => void;
  onNavigateBilling?: () => void;
  onRefreshWorkspaceBilling?: () => Promise<void> | void;
}

function getStatusDisplay(status: ClientFeedbackReport['status']): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'verified_gifted':
      return {
        label: 'Verified & 30-Day Pass Gifted',
        toneClass: 'text-emerald-700',
      };
    case 'closed':
      return {
        label: 'Closed',
        toneClass: 'text-[#64748B]',
      };
    default:
      return {
        label: 'Under Review',
        toneClass: 'text-amber-700',
      };
  }
}

export const FeedbackView: React.FC<FeedbackViewProps> = ({
  user,
  workspace,
  displayName,
  isDemoMode = false,
  onRequireAuth,
  onNavigateBilling,
  onRefreshWorkspaceBilling,
}) => {
  const [reports, setReports] = useState<ClientFeedbackReport[]>([]);
  const [loadingReports, setLoadingReports] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedModule, setSelectedModule] = useState<string>(FEEDBACK_MODULE_OPTIONS[0]);
  const [description, setDescription] = useState('');
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(null);
  const [screenshotName, setScreenshotName] = useState<string | null>(null);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hasTriggeredBillingRefreshRef = useRef(false);

  const greetingName = useMemo(() => {
    const raw = (displayName || user?.displayName || user?.email?.split('@')[0] || 'there').trim();
    return raw || 'there';
  }, [displayName, user]);

  const giftedReports = useMemo(
    () => reports.filter((r) => r.status === 'verified_gifted'),
    [reports]
  );

  const loadReports = useCallback(async () => {
    if (!user || isDemoMode) {
      setReports([]);
      return;
    }
    setLoadingReports(true);
    setLoadError(null);
    try {
      const token = await user.getIdToken();
      const resp = await fetch('/api/feedback', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        reports?: ClientFeedbackReport[];
        error?: string;
      } | null;
      if (!resp.ok || !data) {
        setLoadError(data?.error || 'Unable to load your submitted bug reports.');
        return;
      }
      const nextReports = Array.isArray(data.reports) ? data.reports : [];
      setReports(nextReports);
      if (
        !hasTriggeredBillingRefreshRef.current &&
        nextReports.some((r) => r.status === 'verified_gifted') &&
        onRefreshWorkspaceBilling
      ) {
        hasTriggeredBillingRefreshRef.current = true;
        void onRefreshWorkspaceBilling();
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach feedback server.');
    } finally {
      setLoadingReports(false);
    }
  }, [user, isDemoMode, onRefreshWorkspaceBilling]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setScreenshotError(null);
    const file = e.target.files?.[0];
    if (!file) return;
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      setScreenshotError('Please choose a PNG, JPEG, or WebP screenshot.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_SCREENSHOT_BYTES) {
      setScreenshotError('Screenshot must be 3 MB or smaller.');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result) {
        setScreenshotError('Could not read the selected image.');
        return;
      }
      setScreenshotDataUrl(result);
      setScreenshotName(file.name);
    };
    reader.onerror = () => {
      setScreenshotError('Failed to read the selected screenshot.');
    };
    reader.readAsDataURL(file);
  };

  const clearScreenshot = () => {
    setScreenshotDataUrl(null);
    setScreenshotName(null);
    setScreenshotError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitNotice(null);
    if (isDemoMode || !user) {
      if (onRequireAuth) onRequireAuth();
      return;
    }
    const trimmed = description.trim();
    if (trimmed.length < 10) {
      setSubmitNotice({
        type: 'error',
        message: 'Please describe the issue in at least 10 characters so our team can reproduce it.',
      });
      return;
    }

    setSubmitting(true);
    try {
      const token = await user.getIdToken();
      const resp = await fetch('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(workspace?.id ? { workspaceId: workspace.id } : {}),
          module: selectedModule,
          description: trimmed,
          ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
        }),
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        report?: ClientFeedbackReport;
        error?: string;
      } | null;
      if (!resp.ok || !data?.report) {
        setSubmitNotice({
          type: 'error',
          message: data?.error || 'Could not submit your bug report. Please try again.',
        });
        return;
      }
      setReports((prev) => [data.report!, ...prev]);
      setDescription('');
      clearScreenshot();
      setSubmitNotice({
        type: 'success',
        message:
          'Thank you! Your report has been sent straight to the Veylo team for human review.',
      });
    } catch (err) {
      setSubmitNotice({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to send report right now.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenSavedScreenshot = async (report: ClientFeedbackReport) => {
    if (!user || !report.screenshotUrl) return;
    setLoadingPreview(true);
    try {
      const token = await user.getIdToken();
      const resp = await fetch(report.screenshotUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) return;
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      setPreviewUrl((prev) => {
        if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
        return url;
      });
    } finally {
      setLoadingPreview(false);
    }
  };

  return (
    <div className="w-full max-w-none space-y-4" data-testid="feedback-view">
      {/* Warm Personalized Greeting */}
      <div className="studio-card p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#1D4ED8] dark:text-blue-400">
              <MessageSquarePlus className="w-4 h-4" />
              <span>Bug Reports &amp; Feedback</span>
            </div>
            <h1 className="text-lg sm:text-xl font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em] leading-snug">
              Hey {greetingName}, if you find any bug, UI error, or glitch anywhere in Veylo CRM,
              please tell us where it happened and attach a screenshot if possible—it goes straight
              to our team.
            </h1>
          </div>
          {!isDemoMode && user && (
            <button
              type="button"
              onClick={() => void loadReports()}
              disabled={loadingReports}
              className="studio-press h-9 px-3 text-xs font-medium text-[#475569] dark:text-slate-200 bg-[#F4F7FA] dark:bg-[#161F30] hover:bg-slate-200/70 dark:hover:bg-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingReports ? 'animate-spin' : ''}`} />
              <span>Refresh Status</span>
            </button>
          )}
        </div>

        {/* Bug Bounty Reward Note */}
        <div className="mt-4 bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 rounded-xl p-4 flex items-start gap-3">
          <span className="w-8 h-8 rounded-lg bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300 flex items-center justify-center shrink-0">
            <Gift className="w-4 h-4" />
          </span>
          <div className="text-xs text-amber-950 dark:text-amber-200 leading-relaxed">
            <p className="font-semibold">Bug Bounty Appreciation</p>
            <p className="mt-0.5 text-amber-900 dark:text-amber-200/90">
              Note: Every report is reviewed manually by a human admin. If your bug report is
              verified as genuine and helps us fix a real issue, we&apos;ll thank you and gift a
              free 30-Day Pass to your workspace!
            </p>
          </div>
        </div>
      </div>

      {/* Reward Celebration Banner when verified & gifted */}
      {giftedReports.length > 0 && (
        <div
          data-testid="feedback-bounty-banner"
          className="bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <span className="w-9 h-9 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <Award className="w-5 h-5" />
            </span>
            <div>
              <p className="text-sm font-bold text-emerald-950 dark:text-emerald-100">
                Bug Bounty Awarded · Free 30-Day Pass Added!
              </p>
              <p className="text-xs text-emerald-900 dark:text-emerald-200/90 mt-0.5 leading-relaxed">
                Thank you for helping improve Veylo CRM! {giftedReports.length} of your bug
                reports was verified and rewarded with{' '}
                <span className="font-mono font-semibold">+30 Days</span> added to your workspace.
              </p>
            </div>
          </div>
          {onNavigateBilling && (
            <button
              type="button"
              onClick={onNavigateBilling}
              className="studio-press h-9 px-3.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              View Pass History
            </button>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Submit Report Form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-6 studio-card p-4 sm:p-5 space-y-4"
        >
          <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">Submit a Bug Report</h2>

          {submitNotice && (
            <div
              className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                submitNotice.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                  : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
              }`}
            >
              {submitNotice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-700 dark:text-red-400 shrink-0 mt-0.5" />
              )}
              <span>{submitNotice.message}</span>
            </div>
          )}

          <div>
            <label
              htmlFor="feedback-module"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Where did the problem happen?
            </label>
            <select
              id="feedback-module"
              value={selectedModule}
              onChange={(e) => setSelectedModule(e.target.value)}
              className="studio-input w-full h-9.5 px-3 text-xs"
            >
              {FEEDBACK_MODULE_OPTIONS.map((mod) => (
                <option key={mod} value={mod}>
                  {mod}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="feedback-description"
                className="block text-xs font-medium text-[#475569] dark:text-slate-300"
              >
                What happened? (Steps or error details)
              </label>
              <span className="text-[11px] font-mono tabular-nums text-[#94A3B8] dark:text-slate-400">
                {description.trim().length}/4000
              </span>
            </div>
            <textarea
              id="feedback-description"
              rows={5}
              required
              minLength={10}
              maxLength={4000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe what you clicked, what you expected to see, and what went wrong..."
              className="studio-input w-full p-3 text-xs resize-y"
            />
          </div>

          <div>
            <label
              htmlFor="feedback-screenshot"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Screenshot (Optional · PNG, JPEG, or WebP · Max 3 MB)
            </label>
            <div className="border border-dashed border-slate-300 dark:border-slate-700 rounded-xl p-3.5 bg-slate-50/70 dark:bg-slate-900/40 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="feedback-screenshot"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                  <span>{screenshotDataUrl ? 'Change Screenshot' : 'Attach Screenshot'}</span>
                </label>
                <input
                  ref={fileInputRef}
                  id="feedback-screenshot"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileChange}
                  className="sr-only"
                />
                {screenshotName && (
                  <button
                    type="button"
                    onClick={clearScreenshot}
                    className="inline-flex items-center gap-1 text-xs font-medium text-red-700 dark:text-red-400 hover:underline cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Remove ({screenshotName})</span>
                  </button>
                )}
              </div>

              {screenshotError && (
                <p className="text-[11px] font-medium text-red-700 dark:text-red-400">{screenshotError}</p>
              )}

              {screenshotDataUrl && (
                <div className="pt-1">
                  <img
                    src={screenshotDataUrl}
                    alt="Bug report screenshot preview"
                    className="max-h-40 rounded-lg border border-slate-200 dark:border-slate-700 object-contain bg-white dark:bg-slate-950"
                  />
                </div>
              )}

              <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span>
                  Stored strictly in our isolated admin review queue—never mixed with your BYOS
                  cloud folder.
                </span>
              </p>
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            data-testid="submit-feedback-btn"
            className="studio-press w-full h-10 px-4 text-xs font-semibold text-white bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 disabled:opacity-60 rounded-lg inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            <span>
              {isDemoMode || !user
                ? 'Sign In to Send Bug Report'
                : submitting
                  ? 'Submitting Report...'
                  : 'Send Bug Report to Veylo Team'}
            </span>
          </button>
        </form>

        {/* Submitted Reports Status List */}
        <div className="lg:col-span-6 studio-card overflow-hidden">
          <div className="px-5 py-4 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">Your Submitted Reports</h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                Track admin reviews, thank-you replies, and 30-Day Pass awards.
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-[#64748B] dark:text-slate-400">
              {reports.length} total
            </span>
          </div>

          {loadError && (
            <div className="m-4 p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-800 dark:text-red-200">
              {loadError}
            </div>
          )}

          {isDemoMode || !user ? (
            <div className="p-6 text-center space-y-1.5">
              <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100">Sign in to track bug reports</p>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Your submitted bug reports and 30-Day Pass rewards appear here once signed in.
              </p>
            </div>
          ) : reports.length === 0 ? (
            <div className="p-6 text-center space-y-1.5">
              <MessageSquarePlus className="w-6 h-6 text-[#94A3B8] dark:text-slate-500 mx-auto" />
              <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100">
                {loadingReports ? 'Loading your reports...' : 'No bug reports submitted yet'}
              </p>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Spot an issue anywhere in Veylo CRM? Use the form to report it directly to us.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] max-h-[600px] overflow-y-auto">
              {reports.map((rep) => {
                const statusMeta = getStatusDisplay(rep.status);
                return (
                  <div key={rep.id} className="p-4 sm:p-5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">{rep.module}</span>
                      <span
                        className={`text-xs font-semibold ${statusMeta.toneClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    <p className="text-xs text-[#475569] dark:text-slate-300 whitespace-pre-wrap leading-relaxed">
                      {rep.description}
                    </p>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B] dark:text-slate-400 font-mono tabular-nums">
                      <span>Submitted {new Date(rep.createdAt).toLocaleString()}</span>
                      {rep.hasScreenshot && rep.screenshotUrl && (
                        <button
                          type="button"
                          disabled={loadingPreview}
                          onClick={() => void handleOpenSavedScreenshot(rep)}
                          className="font-sans font-semibold text-[#1D4ED8] dark:text-blue-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          <ImageIcon className="w-3 h-3" />
                          <span>View Screenshot</span>
                        </button>
                      )}
                    </div>

                    {rep.adminReply && (
                      <div className="mt-2 p-3 studio-card-subtle text-xs space-y-1">
                        <p className="font-semibold text-[#0F172A] dark:text-slate-100">Veylo Admin Reply</p>
                        <p className="text-[#475569] dark:text-slate-300 whitespace-pre-wrap">{rep.adminReply}</p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Screenshot Lightbox Modal */}
      {previewUrl && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPreviewUrl(null)}
        >
          <div
            className="studio-modal studio-animate-in w-full max-w-3xl mx-4 max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Attached Screenshot</span>
              <button
                type="button"
                onClick={() => setPreviewUrl(null)}
                className="p-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={previewUrl}
              alt="Submitted bug report screenshot"
              className="w-full max-h-[75vh] object-contain rounded-lg bg-slate-100 dark:bg-slate-800"
            />
          </div>
        </div>
      )}
    </div>
  );
};
