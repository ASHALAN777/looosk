import React, { useEffect, useRef, useState } from 'react';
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
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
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
    title: 'Veylo AI Copilot',
    subtitle: 'Turn pasted call notes, voice memos, or card photos into linked CRM records.',
    icon: Sparkles,
    ctaLabel: 'Open Veylo AI',
    howToAdd: [
      'No API key setup needed — Veylo AI runs out of the box using your workspace credits.',
      'Open Veylo AI from the Top Bar and pick Chat, Call Note, Voice, or Photo.',
      'Review the extracted Contact, Company, Deal, and Task before saving in 1 click.',
    ],
    demoTitle: 'Managed Veylo AI Workflow',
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
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open,
    containerRef: dialogRef,
    onClose: () => onClose(true),
  });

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
        className="fixed inset-0 bg-black/60 backdrop-blur-sm"
        onClick={() => onClose(true)}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-walkthrough-title"
        tabIndex={-1}
        data-testid="onboarding-walkthrough-modal"
        className="studio-modal studio-animate-in relative z-10 w-full max-w-2xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] focus:outline-none"
      >
        {/* Header */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#EFF6FF] dark:bg-blue-950/60 border border-[#BFDBFE] dark:border-blue-800 text-[#2563EB] dark:text-blue-400 flex items-center justify-center shrink-0">
              <Icon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 block">
                Quick Tour · Step {stepIndex + 1} of {WALKTHROUGH_STEPS.length}
              </span>
              <h2 id="onboarding-walkthrough-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
                {current.title}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onClose(true)}
            aria-label="Close walkthrough"
            className="studio-press p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Indicator Bar */}
        <div className="shrink-0 px-5 sm:px-6 pt-3 pb-1 flex items-center gap-1.5 bg-white dark:bg-slate-900">
          {WALKTHROUGH_STEPS.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              aria-current={idx === stepIndex ? 'step' : undefined}
              onClick={() => setStepIndex(idx)}
              aria-label={`Jump to step ${idx + 1}: ${s.title}`}
              className={`h-1.5 flex-1 rounded-full transition-colors cursor-pointer ${
                idx === stepIndex
                  ? 'bg-[#2563EB]'
                  : idx < stepIndex
                    ? 'bg-[#059669]'
                    : 'bg-[#E2E8F0] dark:bg-[#1E293B]'
              }`}
            />
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5 bg-[#F8FAFC] dark:bg-[#090D16]">
          <p className="text-sm text-[#475569] dark:text-slate-300">{current.subtitle}</p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            {/* How to add checklist */}
            <div className="p-4 studio-card-subtle dark:bg-[#0F1623] dark:border-[#1E293B] space-y-3">
              <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                How to Add &amp; Use
              </h3>
              <ol className="space-y-2.5 text-xs text-[#334155] dark:text-slate-300">
                {current.howToAdd.map((tip, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="w-5 h-5 rounded-md bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] font-mono text-[11px] font-semibold text-[#0F172A] dark:text-slate-100 flex items-center justify-center shrink-0">
                      {i + 1}
                    </span>
                    <span className="leading-relaxed">{tip}</span>
                  </li>
                ))}
              </ol>
            </div>

            {/* Feature Interactive Preview Demo */}
            <div className="p-4 studio-card dark:bg-[#0F1623] dark:border-[#1E293B] space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">{current.demoTitle}</span>
                <span className="text-[11px] font-mono text-[#94A3B8] dark:text-slate-400">Preview</span>
              </div>

              {current.id === 'contacts' && (
                <div className="space-y-2 text-xs">
                  <div className="p-2.5 border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] flex items-center justify-between">
                    <div>
                      <p className="font-semibold text-[#0F172A] dark:text-slate-100">Maya Lin</p>
                      <p className="text-[#64748B] dark:text-slate-400">Harbor Roasters · SQL · Score 84</p>
                    </div>
                    <span className="text-[11px] font-medium text-[#059669] dark:text-emerald-400">
                      · WhatsApp Ready
                    </span>
                  </div>
                  <div className="p-2.5 border border-dashed border-[rgba(15,23,42,0.15)] dark:border-[#1E293B] rounded-lg text-[#475569] dark:text-slate-300 flex items-center justify-between">
                    <span>CSV Header Check</span>
                    <span className="font-mono text-[11px] text-[#059669] dark:text-emerald-400">· Schema Validated</span>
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
                      className="p-2 bg-[#F8FAFC] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg space-y-1.5"
                    >
                      <p className="font-semibold text-[#334155] dark:text-slate-300 truncate">{col.stage}</p>
                      <div className="p-1.5 bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded">
                        <p className="font-medium text-[#0F172A] dark:text-slate-100 truncate">{col.name}</p>
                        <p className="font-mono text-[#64748B] dark:text-slate-400">{col.val}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {current.id === 'quotes' && (
                <div className="p-3 bg-[#F8FAFC] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-[#0F172A] dark:text-slate-100">QT-1042</span>
                    <span className="text-[11px] font-medium text-[#2563EB] dark:text-blue-400">
                      · Sent
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[#475569] dark:text-slate-300">
                    <span>Annual Retainer (x1)</span>
                    <span className="font-mono font-semibold text-[#0F172A] dark:text-slate-100">$14,500</span>
                  </div>
                  <div className="pt-1.5 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex items-center justify-between text-[11px] text-[#64748B] dark:text-slate-400">
                    <span>WhatsApp / Email Nudge</span>
                    <span className="text-[#059669] dark:text-emerald-400 font-medium">· 1-Click Ready</span>
                  </div>
                </div>
              )}

              {current.id === 'copilot' && (
                <div className="p-3 bg-[#F8FAFC] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg space-y-2 text-xs">
                  <p className="text-[#334155] dark:text-slate-300 italic">
                    “Call with Maya @ Harbor Roasters — send $14,500 proposal by Thursday.”
                  </p>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#059669] dark:text-emerald-400 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Extracts Contact + Company + Deal + Task</span>
                  </div>
                  <p className="text-[11px] text-blue-900 dark:text-blue-200 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/60 rounded-lg p-2">
                    Powered by Veylo AI: Company Admins receive 5 lifetime starter requests; add request packs anytime for your team.
                  </p>
                </div>
              )}

              {current.id === 'tasks' && (
                <div className="space-y-2 text-xs">
                  <div className="p-2.5 bg-[#F8FAFC] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg flex items-center justify-between">
                    <div>
                      <p className="font-medium text-[#0F172A] dark:text-slate-100">Send revised proposal PDF</p>
                      <p className="text-[11px] text-amber-700 dark:text-amber-400 font-mono">Today · Maya Lin</p>
                    </div>
                    <span className="text-[11px] text-[#059669] dark:text-emerald-400 font-medium">
                      · Done
                    </span>
                  </div>
                  <div className="p-2.5 bg-[#F8FAFC] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg flex items-center justify-between">
                    <div>
                      <p className="font-medium text-[#0F172A] dark:text-slate-100">Follow-up call on invoice</p>
                      <p className="text-[11px] text-[#64748B] dark:text-slate-400 font-mono">+2 Days · Northstar</p>
                    </div>
                    <span className="text-[11px] text-[#64748B] dark:text-slate-400">
                      · Push +2d
                    </span>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={handleOpenFeature}
                className="studio-press w-full h-8 px-3 text-xs font-medium text-[#2563EB] dark:text-blue-300 bg-[#EFF6FF] dark:bg-blue-950/50 hover:bg-[#DBEAFE] dark:hover:bg-blue-900/50 border border-[#BFDBFE] dark:border-blue-800/70 rounded-lg cursor-pointer"
              >
                {current.ctaLabel}
              </button>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#0F1623] flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            data-testid="walkthrough-skip-button"
            onClick={() => onClose(true)}
            className="studio-press text-xs font-medium text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100 cursor-pointer"
          >
            Skip Tour
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="walkthrough-back-button"
              disabled={isFirst}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="studio-press h-9 px-3 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back</span>
            </button>

            {!isLast ? (
              <button
                type="button"
                data-testid="walkthrough-next-button"
                onClick={() => setStepIndex((i) => Math.min(WALKTHROUGH_STEPS.length - 1, i + 1))}
                className="studio-press h-9 px-4 text-xs font-medium text-white bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-500 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <span>Next</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                data-testid="walkthrough-finish-button"
                onClick={() => onClose(true)}
                className="studio-press h-9 px-4 text-xs font-medium text-white bg-[#059669] hover:bg-[#047857] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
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
