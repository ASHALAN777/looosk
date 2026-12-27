import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  Cloud,
  CreditCard,
  Loader2,
  Lock,
  RefreshCw,
  User,
} from 'lucide-react';
import { getClientPlanCatalog } from '../lib/billingPlans';
import {
  getStaffStepIndex,
  STAFF_PROVISIONING_STEPS,
  type StaffProvisioningStepId,
} from '../lib/onboardingState';
import { StorageProviderId } from '../types/crm';

export interface OnboardingSetupResult {
  workspaceName: string;
  displayName?: string;
  storageProvider?: StorageProviderId;
  skippedStorage?: boolean;
  selectedPlanTier?: string;
  goToBilling?: boolean;
}

interface OnboardingSetupModalProps {
  open: boolean;
  mode?: 'admin' | 'staff';
  initialWorkspaceName: string;
  initialDisplayName?: string;
  initialEmail?: string;
  staffProvisioningStatus?: 'not_started' | 'in_progress' | 'completed' | 'failed';
  staffProvisioningCheckpoint?: StaffProvisioningStepId | null;
  staffProvisioningError?: string | null;
  onRetryStaffProvisioning?: () => Promise<void>;
  onComplete: (result: OnboardingSetupResult) => Promise<void>;
  onSkip: (partial?: {
    workspaceName?: string;
    displayName?: string;
    storageProvider?: StorageProviderId;
    skippedStorage?: boolean;
  }) => Promise<void>;
}

const ADMIN_STORAGE_CHOICES: Array<{
  id: StorageProviderId | 'later';
  title: string;
  subtitle: string;
  detail: string;
}> = [
  {
    id: 'google-drive',
    title: 'Google Drive',
    subtitle: 'Canonical Veylo CRM folder',
    detail: 'Auto-sync workspace snapshots inside your own Google Drive.',
  },
  {
    id: 'local-folder',
    title: 'Local / Desktop Folder',
    subtitle: 'iCloud · Proton · Zoho',
    detail: 'Pick any folder on your computer synced with your preferred drive.',
  },
];

export function OnboardingSetupModal({
  open,
  mode = 'admin',
  initialWorkspaceName,
  initialDisplayName = '',
  initialEmail = '',
  staffProvisioningStatus = 'not_started',
  staffProvisioningCheckpoint = null,
  staffProvisioningError = null,
  onRetryStaffProvisioning,
  onComplete,
  onSkip,
}: OnboardingSetupModalProps) {
  const isStaffMode = mode === 'staff';
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [workspaceName, setWorkspaceName] = useState(initialWorkspaceName);
  const [displayName, setDisplayName] = useState(initialDisplayName);
  const [storageChoice, setStorageChoice] = useState<StorageProviderId | 'later'>('later');
  const [selectedPlanTier, setSelectedPlanTier] = useState<string>('team');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const catalog = useMemo(() => getClientPlanCatalog(), []);
  const passShowcase = useMemo(() => {
    const thirtyDay = catalog.plans.find((p) => p.id === 'custom');
    const multiYear = catalog.plans.filter(
      (p) => p.id === 'starter' || p.id === 'team' || p.id === 'growth' || p.id === 'enterprise'
    );
    const list = [thirtyDay, ...multiYear].filter(
      (p): p is NonNullable<typeof thirtyDay> => Boolean(p)
    );
    return list.length > 0 ? list : catalog.plans.slice(0, 4);
  }, [catalog.plans]);

  if (!open) return null;

  const selectedProvider: StorageProviderId | undefined =
    storageChoice === 'later' ? undefined : storageChoice;

  const handleFinishStaff = async () => {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await onComplete({
        workspaceName: initialWorkspaceName,
        displayName: displayName.trim() || initialDisplayName || undefined,
        goToBilling: false,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to finish workspace activation.');
      setSubmitting(false);
    }
  };

  const handleRetryStaff = async () => {
    if (submitting || !onRetryStaffProvisioning) return;
    setError(null);
    setSubmitting(true);
    try {
      await onRetryStaffProvisioning();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleFinishToBilling = async () => {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await onComplete({
        workspaceName: workspaceName.trim(),
        storageProvider: selectedProvider,
        selectedPlanTier,
        goToBilling: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save setup preferences.');
      setSubmitting(false);
    }
  };

  const handleSkipToDashboard = async () => {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await onSkip({
        workspaceName: workspaceName.trim() || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to skip setup.');
      setSubmitting(false);
    }
  };

  // Dedicated Staff onboarding view: NO Drive connection, NO workspace creation, NO billing
  if (isStaffMode) {
    const activeIndex = getStaffStepIndex(staffProvisioningCheckpoint);
    const isFailed = staffProvisioningStatus === 'failed' || Boolean(staffProvisioningError);
    const isInProgress = staffProvisioningStatus === 'in_progress' || submitting;
    const isReady = staffProvisioningStatus === 'completed';

    return (
      <div
        data-testid="staff-onboarding-modal"
        className="min-h-screen w-full overflow-y-auto overflow-x-hidden bg-[#F8FAFC] dark:bg-[#090D16] py-6 px-4 sm:px-6 flex flex-col items-center justify-start sm:justify-center"
      >
        <div className="studio-card studio-animate-in my-auto w-full max-w-2xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-2xl overflow-hidden">
          <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
            <p className="text-xs font-mono tabular-nums text-[#2563EB] dark:text-blue-400 font-semibold">
              Team Member Invitation Setup
            </p>
            <h1 className="text-xl font-semibold text-[#0F172A] dark:text-slate-100 font-display mt-0.5">
              Joining {initialWorkspaceName || 'Team Workspace'}
            </h1>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
              Your personal folder inside the company&apos;s Veylo CRM Google Drive root is provisioned automatically by your workspace. You do not need to connect your own Drive or choose a plan.
            </p>
          </div>

          <div className="p-5 sm:p-6 space-y-5">
            {(error || staffProvisioningError) && (
              <div
                role="alert"
                data-testid="staff-provisioning-error"
                className="p-3.5 bg-[#FEF2F2] dark:bg-rose-950/40 border border-[#FCA5A5]/40 dark:border-rose-800/60 rounded-lg text-xs text-[#DC2626] dark:text-rose-300 flex items-start gap-2.5"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-semibold">Workspace folder setup paused</p>
                  <p>{error || staffProvisioningError}</p>
                  <p className="text-[#991B1B] dark:text-rose-200/80">
                    Your invitation is safely preserved and CRM access stays inactive until verification succeeds.
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
                  <span>Workspace (Managed by Admin)</span>
                </label>
                <div
                  data-testid="staff-onboarding-locked-workspace"
                  className="w-full h-11 px-3.5 rounded-lg border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-sm font-medium text-[#0F172A] dark:text-slate-100 flex items-center justify-between gap-2"
                >
                  <span className="truncate">{initialWorkspaceName || 'Team Workspace'}</span>
                  <span className="text-[11px] font-medium text-[#64748B] dark:text-slate-400 shrink-0">
                    Read-only
                  </span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="staff-display-name"
                  className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 flex items-center gap-1.5"
                >
                  <User className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
                  <span>Your Display Name</span>
                </label>
                <input
                  id="staff-display-name"
                  data-testid="staff-onboarding-display-name"
                  type="text"
                  maxLength={120}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. Jordan Rivera"
                  className="studio-input w-full h-11 px-3.5 text-sm text-[#0F172A] dark:text-slate-100 dark:bg-[#161F30] dark:border-[#1E293B] dark:placeholder:text-slate-500"
                />
                {initialEmail && (
                  <p className="text-xs text-[#64748B] dark:text-slate-400">
                    Signed in as <span className="font-medium">{initialEmail}</span>
                  </p>
                )}
              </div>
            </div>

            {/* Live Step-by-Step Provisioning Progress */}
            <div
              data-testid="staff-provisioning-steps"
              className="border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]"
            >
              {STAFF_PROVISIONING_STEPS.map((s, idx) => {
                const isDone = isReady || (activeIndex > idx);
                const isCurrent = !isReady && activeIndex === idx;
                const isStepFailed = isFailed && isCurrent;
                return (
                  <div
                    key={s.id}
                    data-step-id={s.id}
                    className="px-4 py-3 flex items-center gap-3 bg-white dark:bg-[#0F1623]"
                  >
                    <div
                      className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 border text-xs font-semibold ${
                        isDone
                          ? 'bg-[#059669]/10 border-[#059669]/40 text-[#059669] dark:text-emerald-400'
                          : isStepFailed
                            ? 'bg-[#DC2626]/10 border-[#DC2626]/40 text-[#DC2626] dark:text-rose-400'
                            : isCurrent && isInProgress
                              ? 'bg-[#2563EB]/10 border-[#2563EB]/40 text-[#2563EB] dark:text-blue-400'
                              : 'bg-[#F8FAFC] dark:bg-[#161F30] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-[#64748B] dark:text-slate-400'
                      }`}
                    >
                      {isDone ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : isStepFailed ? (
                        <AlertTriangle className="w-3.5 h-3.5" />
                      ) : isCurrent && isInProgress ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <span className="font-mono tabular-nums">{idx + 1}</span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                        {s.label}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                        {s.description}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="pt-3 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex flex-wrap items-center justify-end gap-2.5">
              {isFailed && onRetryStaffProvisioning ? (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="staff-provisioning-retry"
                  onClick={() => void handleRetryStaff()}
                  className="studio-press h-10 px-5 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${submitting ? 'animate-spin' : ''}`} />
                  <span>{submitting ? 'Retrying setup...' : 'Retry Setup'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="staff-onboarding-enter-crm"
                  onClick={() => void handleFinishStaff()}
                  className="studio-press h-10 px-5 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {isInProgress && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isReady ? 'Enter CRM' : isInProgress ? 'Setting up folder...' : 'Complete Setup & Enter CRM'}</span>
                  {!isInProgress && <ArrowRight className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="onboarding-setup-modal"
      className="min-h-screen w-full overflow-y-auto overflow-x-hidden bg-[#F8FAFC] dark:bg-[#090D16] py-6 px-4 sm:px-6 flex flex-col items-center justify-start sm:justify-center"
    >
      <div className="studio-card studio-animate-in my-auto w-full max-w-3xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-2xl overflow-hidden">
        <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-mono tabular-nums text-[#2563EB] dark:text-blue-400 font-semibold">
              Step {step} of 3 · 30-Second Workspace Setup
            </p>
            <h1 className="text-xl font-semibold text-[#0F172A] dark:text-slate-100 font-display mt-0.5">
              {step === 1
                ? 'Name Your Workspace'
                : step === 2
                  ? 'Optional BYOS Storage Choice'
                  : 'Choose Your Workspace Pass'}
            </h1>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
              {step === 1
                ? 'Give your team workspace a recognizable name, or skip directly to your dashboard.'
                : step === 2
                  ? 'Select where your CRM snapshots stay stored under your own Google Drive account.'
                  : 'Compare our 30-Day Pass and 1–2 Year Multi-Year Passes — zero recurring lock-in.'}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            data-testid="onboarding-setup-skip"
            onClick={() => void handleSkipToDashboard()}
            className="studio-press min-h-[40px] px-4 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] text-[#0F172A] dark:text-slate-100 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 transition-colors self-start sm:self-center"
          >
            Skip to Dashboard
          </button>
        </div>

        <div className="px-5 sm:px-6 py-2.5 bg-[#F4F7FA] dark:bg-[#161F30] border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] grid grid-cols-3 gap-2 text-xs">
          {[
            { num: 1 as const, label: '01. Workspace Name' },
            { num: 2 as const, label: '02. Optional Storage' },
            { num: 3 as const, label: '03. Plan Showcase' },
          ].map((item) => {
            const active = step === item.num;
            const done = step > item.num;
            return (
              <button
                key={item.num}
                type="button"
                aria-current={active ? 'step' : undefined}
                onClick={() => setStep(item.num)}
                className={`py-1.5 px-2.5 rounded-[6px] text-left font-medium transition-colors truncate cursor-pointer ${
                  active
                    ? 'bg-white dark:bg-[#0F1623] text-[#0B1120] dark:text-slate-100 border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] shadow-xs'
                    : done
                      ? 'text-[#059669] dark:text-emerald-400 hover:bg-white/70 dark:hover:bg-[#0F1623]/70'
                      : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {error && (
            <div
              role="alert"
              className="p-3 bg-[#FEF2F2] dark:bg-rose-950/40 border border-[#FCA5A5]/40 dark:border-rose-800/60 rounded-lg text-xs text-[#DC2626] dark:text-rose-300"
            >
              {error}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="setup-workspace-name"
                  className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 flex items-center gap-1.5"
                >
                  <Building2 className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
                  <span>Workspace or Company Name (Optional)</span>
                </label>
                <input
                  id="setup-workspace-name"
                  data-testid="onboarding-workspace-name-input"
                  type="text"
                  maxLength={120}
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  placeholder="e.g. Northstar Roofing or Acme Digital"
                  className="studio-input w-full h-11 px-3.5 text-sm text-[#0F172A] dark:text-slate-100 dark:bg-[#161F30] dark:border-[#1E293B] dark:placeholder:text-slate-500"
                />
                <p className="text-xs text-[#64748B] dark:text-slate-400">
                  You can rename your workspace anytime inside Settings → General &amp; Workspace.
                </p>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                <Cloud className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400" />
                <span>Preferred Customer-Owned Storage Adapter (Optional)</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {ADMIN_STORAGE_CHOICES.map((opt) => {
                  const selected = storageChoice === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`onboarding-storage-${opt.id}`}
                      onClick={() => setStorageChoice(opt.id)}
                      className={`studio-press p-3.5 text-left border rounded-xl transition-colors cursor-pointer ${
                        selected
                          ? 'border-[#2563EB] dark:border-blue-500 bg-[#EFF6FF] dark:bg-blue-950/40 text-[#0F172A] dark:text-slate-100'
                          : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-white dark:bg-[#161F30]/60 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] text-[#334155] dark:text-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">{opt.title}</span>
                        {selected && <Check className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400 shrink-0" />}
                      </div>
                      <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">{opt.subtitle}</p>
                      <p className="text-xs text-[#334155] dark:text-slate-300 mt-1.5 leading-relaxed">{opt.detail}</p>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                aria-pressed={storageChoice === 'later'}
                data-testid="onboarding-storage-later"
                onClick={() => setStorageChoice('later')}
                className={`studio-press w-full p-3 text-left border rounded-xl text-xs transition-colors cursor-pointer ${
                  storageChoice === 'later'
                    ? 'border-[#2563EB] dark:border-blue-500 bg-[#EFF6FF] dark:bg-blue-950/40 text-[#0F172A] dark:text-slate-100 font-semibold'
                    : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#161F30] text-[#64748B] dark:text-slate-400 hover:bg-[#E2E8F0] dark:hover:bg-[#1E293B]'
                }`}
              >
                Decide later — connect your own Drive or Folder anytime inside Settings → BYOS Storage
              </button>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#64748B] dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A] dark:text-slate-100">
                  <CreditCard className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400" />
                  <span>30-Day Pass &amp; 1–2 Year Multi-Year Passes</span>
                </span>
                <span>All passes include full CRM suite · Owner excluded from staff seat count</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {passShowcase.map((plan) => {
                  const selected = selectedPlanTier === plan.id;
                  return (
                    <button
                      key={plan.id}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`onboarding-plan-${plan.id}`}
                      onClick={() => setSelectedPlanTier(plan.id)}
                      className={`studio-press p-4 text-left border rounded-xl transition-colors cursor-pointer flex flex-col justify-between gap-2 ${
                        selected
                          ? 'border-[#2563EB] dark:border-blue-500 bg-[#EFF6FF] dark:bg-blue-950/40'
                          : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-white dark:bg-[#161F30]/60 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                            {plan.name}
                          </span>
                          {selected && <Check className="w-4 h-4 text-[#2563EB] dark:text-blue-400 shrink-0" />}
                        </div>
                        <p className="text-lg font-bold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                          ${plan.price}{' '}
                          <span className="text-xs font-normal text-[#64748B] dark:text-slate-400">
                            / {plan.billingLabel}
                          </span>
                        </p>
                      </div>
                      <p className="text-xs text-[#64748B] dark:text-slate-400 font-mono tabular-nums">
                        You (Owner) + {plan.seats} Staff Invites · {plan.durationDays} days access
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="pt-3 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {step > 1 && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                  className="studio-press h-10 px-3.5 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Back</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {step < 3 ? (
                <button
                  type="button"
                  data-testid="onboarding-setup-next"
                  onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                  className="studio-press h-10 px-5 bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-500 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>{step === 1 ? 'Next: BYOS Storage' : 'Next: Plan Showcase'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="onboarding-setup-continue"
                  onClick={() => void handleFinishToBilling()}
                  className="studio-press h-10 px-5 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>{submitting ? 'Saving...' : 'Go to Pricing & Billing'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
