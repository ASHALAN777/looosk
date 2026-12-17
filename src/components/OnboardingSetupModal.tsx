import React, { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Building2, Check, Cloud, CreditCard } from 'lucide-react';
import { getClientPlanCatalog } from '../lib/billingPlans';
import { StorageProviderId } from '../types/crm';

export interface OnboardingSetupResult {
  workspaceName: string;
  storageProvider?: StorageProviderId;
  selectedPlanTier?: string;
  goToBilling?: boolean;
}

interface OnboardingSetupModalProps {
  open: boolean;
  initialWorkspaceName: string;
  onComplete: (result: OnboardingSetupResult) => Promise<void>;
  onSkip: (partial?: { workspaceName?: string; storageProvider?: StorageProviderId }) => Promise<void>;
}

const STORAGE_CHOICES: Array<{
  id: StorageProviderId | 'later';
  title: string;
  subtitle: string;
  detail: string;
}> = [
  {
    id: 'google-drive',
    title: 'Google Drive',
    subtitle: 'App-folder isolation',
    detail: 'Auto-sync workspace snapshots inside your own Google Drive.',
  },
  {
    id: 'onedrive',
    title: 'Microsoft OneDrive',
    subtitle: 'Microsoft 365 AppFolder',
    detail: 'Store CRM snapshots in your Microsoft OneDrive App Folder.',
  },
  {
    id: 'dropbox',
    title: 'Dropbox',
    subtitle: 'Isolated App Folder',
    detail: 'Sync encrypted CRM snapshots directly into your Dropbox.',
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
  initialWorkspaceName,
  onComplete,
  onSkip,
}: OnboardingSetupModalProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [workspaceName, setWorkspaceName] = useState(initialWorkspaceName);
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
        storageProvider: selectedProvider,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to skip setup.');
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="onboarding-setup-modal"
      className="min-h-screen w-full overflow-y-auto overflow-x-hidden bg-[#F8FAFC] py-6 px-4 sm:px-6 flex flex-col items-center justify-start sm:justify-center"
    >
      <div className="studio-card studio-animate-in my-auto w-full max-w-3xl border border-[rgba(15,23,42,0.08)] rounded-2xl overflow-hidden">
        {/* Header + Skip CTA always visible */}
        <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-[rgba(15,23,42,0.08)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-mono tabular-nums text-[#2563EB] font-semibold">
              Step {step} of 3 · 30-Second Workspace Setup
            </p>
            <h1 className="text-xl font-semibold text-[#0F172A] font-display mt-0.5">
              {step === 1
                ? 'Name Your Workspace'
                : step === 2
                  ? 'Optional BYOS Storage Choice'
                  : 'Choose Your Workspace Pass'}
            </h1>
            <p className="text-xs text-[#64748B] mt-0.5">
              {step === 1
                ? 'Give your team workspace a recognizable name, or skip directly to your dashboard.'
                : step === 2
                  ? 'Select where your CRM snapshots stay stored under your own account (optional).'
                  : 'Compare our 30-Day Pass and 1–2 Year Multi-Year Passes — zero recurring lock-in.'}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            data-testid="onboarding-setup-skip"
            onClick={() => void handleSkipToDashboard()}
            className="studio-press min-h-[40px] px-4 bg-white border border-[rgba(15,23,42,0.12)] hover:bg-[#F4F7FA] text-[#0F172A] text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 transition-colors self-start sm:self-center"
          >
            Skip to Dashboard
          </button>
        </div>

        {/* Step Progress Strip */}
        <div className="px-5 sm:px-6 py-2.5 bg-[#F4F7FA] border-b border-[rgba(15,23,42,0.08)] grid grid-cols-3 gap-2 text-xs">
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
                onClick={() => setStep(item.num)}
                className={`py-1.5 px-2.5 rounded-[6px] text-left font-medium transition-colors truncate cursor-pointer ${
                  active
                    ? 'bg-white text-[#0B1120] border border-[rgba(15,23,42,0.08)] shadow-xs'
                    : done
                      ? 'text-[#059669] hover:bg-white/70'
                      : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {error && (
            <div className="p-3 bg-[#FEF2F2] border border-[#FCA5A5]/40 rounded-lg text-xs text-[#DC2626]">
              {error}
            </div>
          )}

          {/* STEP 1: Workspace Name */}
          {step === 1 && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="setup-workspace-name"
                  className="text-xs font-semibold text-[#0F172A] flex items-center gap-1.5"
                >
                  <Building2 className="w-3.5 h-3.5 text-[#64748B]" />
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
                  className="studio-input w-full h-11 px-3.5 text-sm text-[#0F172A]"
                />
                <p className="text-xs text-[#64748B]">
                  You can rename your workspace anytime inside Settings → General &amp; Workspace.
                </p>
              </div>
            </div>
          )}

          {/* STEP 2: Optional BYOS Storage Choice */}
          {step === 2 && (
            <div className="space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0F172A]">
                <Cloud className="w-3.5 h-3.5 text-[#2563EB]" />
                <span>Preferred Customer-Owned Storage Adapter (Optional)</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {STORAGE_CHOICES.map((opt) => {
                  const selected = storageChoice === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`onboarding-storage-${opt.id}`}
                      onClick={() => setStorageChoice(opt.id)}
                      className={`studio-press p-3.5 text-left border rounded-xl transition-colors cursor-pointer ${
                        selected
                          ? 'border-[#2563EB] bg-[#EFF6FF] text-[#0F172A]'
                          : 'border-[rgba(15,23,42,0.08)] bg-white hover:bg-[#F4F7FA] text-[#334155]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">{opt.title}</span>
                        {selected && <Check className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />}
                      </div>
                      <p className="text-xs text-[#64748B] mt-0.5">{opt.subtitle}</p>
                      <p className="text-xs text-[#334155] mt-1.5 leading-relaxed">{opt.detail}</p>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                data-testid="onboarding-storage-later"
                onClick={() => setStorageChoice('later')}
                className={`studio-press w-full p-3 text-left border rounded-xl text-xs transition-colors cursor-pointer ${
                  storageChoice === 'later'
                    ? 'border-[#2563EB] bg-[#EFF6FF] text-[#0F172A] font-semibold'
                    : 'border-[rgba(15,23,42,0.08)] bg-[#F4F7FA] text-[#64748B] hover:bg-[#E2E8F0]'
                }`}
              >
                Decide later — connect your own Drive or Folder anytime inside Settings → BYOS Storage
              </button>
            </div>
          )}

          {/* STEP 3: Plan Showcase (30-Day Pass & 1–2 Year Multi-Year Passes) */}
          {step === 3 && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#64748B]">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
                  <CreditCard className="w-3.5 h-3.5 text-[#2563EB]" />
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
                      data-testid={`onboarding-plan-${plan.id}`}
                      onClick={() => setSelectedPlanTier(plan.id)}
                      className={`studio-press p-4 text-left border rounded-xl transition-colors cursor-pointer flex flex-col justify-between gap-2 ${
                        selected
                          ? 'border-[#2563EB] bg-[#EFF6FF]'
                          : 'border-[rgba(15,23,42,0.08)] bg-white hover:bg-[#F4F7FA]'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-[#0F172A] font-display">
                            {plan.name}
                          </span>
                          {selected && <Check className="w-4 h-4 text-[#2563EB] shrink-0" />}
                        </div>
                        <p className="text-lg font-bold text-[#0F172A] font-mono tabular-nums">
                          ${plan.price}{' '}
                          <span className="text-xs font-normal text-[#64748B]">
                            / {plan.billingLabel}
                          </span>
                        </p>
                      </div>
                      <p className="text-xs text-[#64748B] font-mono tabular-nums">
                        You (Owner) + {plan.seats} Staff Invites · {plan.durationDays} days access
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Footer Navigation */}
          <div className="pt-3 border-t border-[rgba(15,23,42,0.06)] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {step > 1 && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                  className="studio-press h-10 px-3.5 text-xs font-medium text-[#334155] bg-white border border-[rgba(15,23,42,0.08)] hover:bg-[#F4F7FA] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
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
                  className="studio-press h-10 px-5 bg-[#0B1120] hover:bg-[#1E293B] text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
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
