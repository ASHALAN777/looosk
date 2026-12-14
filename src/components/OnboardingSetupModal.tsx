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
  const [storageChoice, setStorageChoice] = useState<StorageProviderId | 'later'>('google-drive');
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
      className="min-h-screen w-full overflow-y-auto overflow-x-hidden bg-slate-50 py-6 px-4 sm:px-6 flex flex-col items-center justify-start sm:justify-center"
    >
      <div className="my-auto w-full max-w-3xl bg-white border border-slate-200 rounded-xl overflow-hidden">
        {/* Header + Skip CTA always visible */}
        <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-mono tabular-nums text-blue-700 font-semibold">
              Step {step} of 3 · 30-Second Workspace Setup
            </p>
            <h1 className="text-xl font-semibold text-slate-900 font-display mt-0.5">
              {step === 1
                ? 'Name Your Workspace'
                : step === 2
                  ? 'Optional BYOS Storage Choice'
                  : 'Choose Your Workspace Pass'}
            </h1>
            <p className="text-xs text-slate-600 mt-0.5">
              {step === 1
                ? 'Give your team workspace a recognizable name, or skip directly to your dashboard.'
                : step === 2
                  ? 'Select where your CRM snapshots stay stored under your own account (optional).'
                  : 'Compare our 30-Day Pass and 1–4 Year Multi-Year Passes — zero recurring lock-in.'}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            data-testid="onboarding-setup-skip"
            onClick={() => void handleSkipToDashboard()}
            className="min-h-[40px] px-4 bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 transition-colors self-start sm:self-center"
          >
            Skip to Dashboard
          </button>
        </div>

        {/* Step Progress Strip */}
        <div className="px-5 sm:px-6 py-2.5 bg-slate-50 border-b border-slate-200 grid grid-cols-3 gap-2 text-xs">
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
                className={`py-1.5 px-2.5 rounded-md text-left font-medium transition-colors truncate cursor-pointer ${
                  active
                    ? 'bg-white text-slate-900 border border-slate-200'
                    : done
                      ? 'text-emerald-700 hover:bg-white/70'
                      : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
              {error}
            </div>
          )}

          {/* STEP 1: Workspace Name */}
          {step === 1 && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="setup-workspace-name"
                  className="text-xs font-semibold text-slate-800 flex items-center gap-1.5"
                >
                  <Building2 className="w-3.5 h-3.5 text-slate-500" />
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
                  className="w-full h-11 px-3.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
                <p className="text-xs text-slate-500">
                  You can rename your workspace anytime inside Settings → General &amp; Workspace.
                </p>
              </div>
            </div>
          )}

          {/* STEP 2: Optional BYOS Storage Choice */}
          {step === 2 && (
            <div className="space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <Cloud className="w-3.5 h-3.5 text-blue-600" />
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
                      className={`p-3.5 text-left border rounded-xl transition-colors cursor-pointer ${
                        selected
                          ? 'border-blue-600 bg-blue-50/40 text-slate-900'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">{opt.title}</span>
                        {selected && <Check className="w-3.5 h-3.5 text-blue-600 shrink-0" />}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">{opt.subtitle}</p>
                      <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">{opt.detail}</p>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                data-testid="onboarding-storage-later"
                onClick={() => setStorageChoice('later')}
                className={`w-full p-3 text-left border rounded-xl text-xs transition-colors cursor-pointer ${
                  storageChoice === 'later'
                    ? 'border-blue-600 bg-blue-50/40 text-slate-900 font-semibold'
                    : 'border-slate-200 bg-slate-50/60 text-slate-600 hover:bg-slate-100'
                }`}
              >
                Decide later — connect your own Drive or Folder anytime inside Settings → BYOS Storage
              </button>
            </div>
          )}

          {/* STEP 3: Plan Showcase (30-Day Pass & 1–4 Year Multi-Year Passes) */}
          {step === 3 && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                  <CreditCard className="w-3.5 h-3.5 text-blue-600" />
                  <span>30-Day Pass &amp; 1–4 Year Multi-Year Passes</span>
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
                      className={`p-4 text-left border rounded-xl transition-colors cursor-pointer flex flex-col justify-between gap-2 ${
                        selected
                          ? 'border-blue-600 bg-blue-50/40'
                          : 'border-slate-200 bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900 font-display">
                            {plan.name}
                          </span>
                          {selected && <Check className="w-4 h-4 text-blue-600 shrink-0" />}
                        </div>
                        <p className="text-lg font-bold text-slate-900 font-mono tabular-nums">
                          ${plan.price}{' '}
                          <span className="text-xs font-normal text-slate-500">
                            / {plan.billingLabel}
                          </span>
                        </p>
                      </div>
                      <p className="text-xs text-slate-600 font-mono tabular-nums">
                        You (Owner) + {plan.seats} Staff Invites · {plan.durationDays} days access
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Footer Navigation */}
          <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {step > 1 && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                  className="h-10 px-3.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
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
                  className="h-10 px-5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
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
                  className="h-10 px-5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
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
