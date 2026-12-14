import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CheckSquare,
  FileText,
  Kanban,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { NavSection } from '../types/crm';

export interface OnboardingWalkthroughModalProps {
  open: boolean;
  initialStep?: number;
  onClose: (markCompleted: boolean) => void;
  onJumpToSection: (section: NavSection) => void;
  onOpenAiCopilot: () => void;
}

interface WalkthroughStep {
  id: 'contacts' | 'pipeline' | 'quotes' | 'copilot' | 'tasks';
  title: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
  section?: NavSection;
  ctaLabel: string;
  howToAdd: string[];
  demoTitle: string;
}

const WALKTHROUGH_STEPS: WalkthroughStep[] = [
  {
    id: 'contacts',
    title: 'Contacts & Leads',
    subtitle: 'Centralize people, lead scores, and direct WhatsApp or email threads.',
    icon: Users,
    section: 'contacts',
    ctaLabel: 'Open Contacts',
    howToAdd: [
      'Click + New Contact in the Top Bar or inside Contacts to enter a single person.',
      'Use Import CSV in Contacts to validate headers and bulk-add spreadsheets.',
      'Click any contact row to open the Record Drawer, log notes, or message on WhatsApp.',
    ],
    demoTitle: 'Quick Contact Preview',
  },
  {
    id: 'pipeline',
    title: 'Pipeline Deals',
    subtitle: 'Track revenue opportunities across Kanban stages or virtualized table view.',
    icon: Kanban,
    section: 'pipeline',
    ctaLabel: 'Open Pipeline',
    howToAdd: [
      'Click + New Deal in the Top Bar or inside any pipeline stage column.',
      'Link a Company, Contact, expected close date, and deal value.',
      'Drag cards across stages or customize pipelines in Settings.',
    ],
    demoTitle: 'Mini Kanban Stage Demo',
  },
  {
    id: 'quotes',
    title: 'Quotes & Invoices',
    subtitle: 'Build line-item proposals, convert won quotes to invoices, and send reminders.',
    icon: FileText,
    section: 'quotes',
    ctaLabel: 'Open Quotes',
    howToAdd: [
      'Click + New Quote inside Quotes & Invoices or directly from a Deal drawer.',
      'Add line items, tax rate, and discount — totals calculate automatically.',
      'Use Send Payment Nudge to launch WhatsApp or your connected Email adapter.',
    ],
    demoTitle: 'Line-Item Proposal Demo',
  },
  {
    id: 'copilot',
    title: 'AI Copilot (BYOK)',
    subtitle: 'Turn pasted call notes, voice memos, or card photos into linked CRM records.',
    icon: Sparkles,
    ctaLabel: 'Open AI Copilot',
    howToAdd: [
      'Paste your own Gemini or Custom AI API key in AI Copilot or Settings (held in browser RAM only).',
      'Open AI Copilot from the Top Bar and pick Chat, Call Note, Voice, or Photo.',
      'Review the extracted Contact, Company, Deal, and Task before saving in 1 click.',
    ],
    demoTitle: 'BYOK Capture Workflow',
  },
  {
    id: 'tasks',
    title: 'Tasks & Daily Follow-Ups',
    subtitle: 'Stay ahead of overdue calls and wrap up your day in 60 seconds.',
    icon: CheckSquare,
    section: 'activities',
    ctaLabel: 'Open Tasks',
    howToAdd: [
      'Click + Task in the Top Bar or type directly into Today’s Follow-Ups quick-add.',
      'Link tasks to a Contact or Deal so reminders appear in Record Drawers.',
      'Run 60-Sec Wrap-Up from the dashboard to mark tasks done or push +2 days.',
    ],
    demoTitle: 'Daily Task Queue Demo',
  },
];

export const OnboardingWalkthroughModal: React.FC<OnboardingWalkthroughModalProps> = ({
  open,
  initialStep = 0,
  onClose,
  onJumpToSection,
  onOpenAiCopilot,
}) => {
  const [stepIndex, setStepIndex] = useState(initialStep);

  useEffect(() => {
    if (open) {
      const clamped = Math.max(0, Math.min(WALKTHROUGH_STEPS.length - 1, initialStep));
      setStepIndex(clamped);
    }
  }, [open, initialStep]);

  if (!open) return null;

  const current = WALKTHROUGH_STEPS[stepIndex];
  const Icon = current.icon;
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === WALKTHROUGH_STEPS.length - 1;

  const handleOpenFeature = () => {
    onClose(true);
    if (current.id === 'copilot') {
      onOpenAiCopilot();
    } else if (current.section) {
      onJumpToSection(current.section);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-slate-900/50"
        onClick={() => onClose(true)}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Veylo CRM Quick Tour"
        data-testid="onboarding-walkthrough-modal"
        className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-2xl bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        {/* Header */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
              <Icon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <span className="text-[11px] font-mono uppercase tracking-wider text-slate-500 block">
                Quick Tour · Step {stepIndex + 1} of {WALKTHROUGH_STEPS.length}
              </span>
              <h2 className="text-base font-semibold text-slate-900 font-display truncate">
                {current.title}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onClose(true)}
            aria-label="Close walkthrough"
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Indicator Bar */}
        <div className="shrink-0 px-5 sm:px-6 pt-3 pb-1 flex items-center gap-1.5 bg-white">
          {WALKTHROUGH_STEPS.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setStepIndex(idx)}
              aria-label={`Jump to step ${idx + 1}: ${s.title}`}
              className={`h-1.5 flex-1 rounded-full transition-colors cursor-pointer ${
                idx === stepIndex
                  ? 'bg-blue-600'
                  : idx < stepIndex
                    ? 'bg-emerald-500'
                    : 'bg-slate-200'
              }`}
            />
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
          <p className="text-sm text-slate-600">{current.subtitle}</p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            {/* How to add checklist */}
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                How to Add &amp; Use
              </h3>
              <ol className="space-y-2.5 text-xs text-slate-700">
                {current.howToAdd.map((tip, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="w-5 h-5 rounded-md bg-white border border-slate-200 font-mono text-[11px] font-semibold text-slate-700 flex items-center justify-center shrink-0">
                      {i + 1}
                    </span>
                    <span className="leading-relaxed">{tip}</span>
                  </li>
                ))}
              </ol>
            </div>

            {/* Feature Interactive Preview Demo */}
            <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-800">{current.demoTitle}</span>
                <span className="text-[11px] font-mono text-slate-400">Preview</span>
              </div>

              {current.id === 'contacts' && (
                <div className="space-y-2 text-xs">
                  <div className="p-2.5 border border-slate-200 rounded-lg bg-slate-50 flex items-center justify-between">
                    <div>
                      <p className="font-semibold text-slate-900">Maya Lin</p>
                      <p className="text-slate-500">Harbor Roasters · SQL · Score 84</p>
                    </div>
                    <span className="px-2 py-1 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded text-[11px] font-medium">
                      WhatsApp Ready
                    </span>
                  </div>
                  <div className="p-2.5 border border-dashed border-slate-300 rounded-lg text-slate-600 flex items-center justify-between">
                    <span>CSV Header Check</span>
                    <span className="font-mono text-[11px] text-emerald-700">Schema Validated</span>
                  </div>
                </div>
              )}

              {current.id === 'pipeline' && (
                <div className="grid grid-cols-3 gap-2 text-[11px]">
                  {[
                    { stage: 'Discovery', val: '$8,500', name: 'Harbor Portal' },
                    { stage: 'Proposal', val: '$14,500', name: 'Northstar Clinics' },
                    { stage: 'Closed Won', val: '$22,000', name: 'Atlas Logistics' },
                  ].map((col) => (
                    <div
                      key={col.stage}
                      className="p-2 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5"
                    >
                      <p className="font-semibold text-slate-700 truncate">{col.stage}</p>
                      <div className="p-1.5 bg-white border border-slate-200 rounded">
                        <p className="font-medium text-slate-900 truncate">{col.name}</p>
                        <p className="font-mono text-slate-500">{col.val}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {current.id === 'quotes' && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-slate-800">QT-1042</span>
                    <span className="px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 rounded text-[11px]">
                      Sent
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-slate-600">
                    <span>Annual Retainer (x1)</span>
                    <span className="font-mono font-semibold text-slate-900">$14,500</span>
                  </div>
                  <div className="pt-1.5 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-500">
                    <span>WhatsApp / Email Nudge</span>
                    <span className="text-emerald-700 font-medium">1-Click Ready</span>
                  </div>
                </div>
              )}

              {current.id === 'copilot' && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-xs">
                  <p className="text-slate-700 italic">
                    “Call with Maya @ Harbor Roasters — send $14,500 proposal by Thursday.”
                  </p>
                  <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Extracts Contact + Company + Deal + Task</span>
                  </div>
                  <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                    Customer BYOK: Enter your own Gemini or Custom AI key in browser RAM (never stored on disk).
                  </p>
                </div>
              )}

              {current.id === 'tasks' && (
                <div className="space-y-2 text-xs">
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between">
                    <div>
                      <p className="font-medium text-slate-900">Send revised proposal PDF</p>
                      <p className="text-[11px] text-amber-700 font-mono">Today · Maya Lin</p>
                    </div>
                    <span className="px-2 py-1 bg-white border border-slate-200 rounded text-[11px] text-emerald-700 font-medium">
                      Done
                    </span>
                  </div>
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between">
                    <div>
                      <p className="font-medium text-slate-900">Follow-up call on invoice</p>
                      <p className="text-[11px] text-slate-500 font-mono">+2 Days · Northstar</p>
                    </div>
                    <span className="px-2 py-1 bg-white border border-slate-200 rounded text-[11px] text-slate-600">
                      Push +2d
                    </span>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={handleOpenFeature}
                className="w-full h-8 px-3 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg cursor-pointer"
              >
                {current.ctaLabel}
              </button>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            data-testid="walkthrough-skip-button"
            onClick={() => onClose(true)}
            className="text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            Skip Tour
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="walkthrough-back-button"
              disabled={isFirst}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back</span>
            </button>

            {!isLast ? (
              <button
                type="button"
                data-testid="walkthrough-next-button"
                onClick={() => setStepIndex((i) => Math.min(WALKTHROUGH_STEPS.length - 1, i + 1))}
                className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <span>Next</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                data-testid="walkthrough-finish-button"
                onClick={() => onClose(true)}
                className="h-9 px-4 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Finish Tour</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
