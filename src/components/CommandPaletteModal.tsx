import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckSquare,
  Command,
  Download,
  FileText,
  Kanban,
  Layers,
  Lock,
  Phone,
  Plus,
  Search,
  Sparkles,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  Company,
  Contact,
  CurrencyCode,
  Deal,
  InterfaceMode,
  NavSection,
  Quote,
} from '../types/crm';
import { formatCurrency } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';

interface CommandPaletteModalProps {
  open: boolean;
  onClose: () => void;
  interfaceMode: InterfaceMode;
  currency: CurrencyCode;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  quotes: Quote[];
  onNavigate: (section: NavSection) => void;
  onChangeInterfaceMode: (mode: InterfaceMode) => void;
  onSelectRecord: (record: SelectedRecord) => void;
  onQuickCreate: (type: 'deal' | 'contact' | 'company' | 'activity') => void;
  onOpenAiCopilot: () => void;
  onOpenCallDock: () => void;
  onExportBackup: () => void;
  onOpenAuth?: (mode: 'login' | 'signup' | 'reset') => void;
}

interface PaletteItem {
  id: string;
  group: 'Quick Actions' | 'Views' | 'Contacts' | 'Deals' | 'Companies' | 'Quotes';
  title: string;
  subtitle: string;
  meta?: string;
  icon: React.ComponentType<{ className?: string }>;
  onRun: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  open,
  onClose,
  interfaceMode,
  currency,
  contacts,
  companies,
  deals,
  quotes,
  onNavigate,
  onChangeInterfaceMode,
  onSelectRecord,
  onQuickCreate,
  onOpenAiCopilot,
  onOpenCallDock,
  onExportBackup,
  onOpenAuth,
}) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    inputRef.current?.focus();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const handleWindowEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleWindowEscape);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleWindowEscape);
    };
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const matches = (text: string) => {
      if (!q) return true;
      const tokens = q.split(/\s+/).filter(Boolean);
      const hay = text.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    };

    const actionsList: PaletteItem[] = [
      {
        id: 'act_mode',
        group: 'Quick Actions',
        title: interfaceMode === 'simple' ? 'Switch to Complete Mode' : 'Switch to Simple Mode',
        subtitle:
          interfaceMode === 'simple'
            ? 'Unlock Companies, Automations, Reports, Scheduler & Blueprints'
            : 'Focus strictly on Today, Deals, Contacts, Quotes & Tasks',
        icon: Layers,
        onRun: () => {
          onChangeInterfaceMode(interfaceMode === 'simple' ? 'complete' : 'simple');
          onClose();
        },
      },
      {
        id: 'act_call_dock',
        group: 'Quick Actions',
        title: 'Open Live-Call Quick Log & Timer',
        subtitle: 'Jot call notes and time a call while browsing any screen',
        icon: Phone,
        onRun: () => {
          onOpenCallDock();
          onClose();
        },
      },
      {
        id: 'act_ai_paste',
        group: 'Quick Actions',
        title: 'Open AI Paste / Voice / Photo Snap',
        subtitle: 'Extract Contact, Company, Deal & Task automatically',
        icon: Sparkles,
        onRun: () => {
          onOpenAiCopilot();
          onClose();
        },
      },
      {
        id: 'act_new_deal',
        group: 'Quick Actions',
        title: 'Create New Deal',
        subtitle: 'Add a revenue opportunity to your pipeline',
        icon: Plus,
        onRun: () => {
          onQuickCreate('deal');
          onClose();
        },
      },
      {
        id: 'act_new_contact',
        group: 'Quick Actions',
        title: 'Create New Contact',
        subtitle: 'Add a person or lead to your directory',
        icon: Plus,
        onRun: () => {
          onQuickCreate('contact');
          onClose();
        },
      },
      {
        id: 'act_new_task',
        group: 'Quick Actions',
        title: 'Log Activity or Follow-Up Task',
        subtitle: 'Schedule a call, meeting, or follow-up reminder',
        icon: CheckSquare,
        onRun: () => {
          onQuickCreate('activity');
          onClose();
        },
      },
      {
        id: 'act_export_backup',
        group: 'Quick Actions',
        title: 'Export Full CRM Database Backup (.json)',
        subtitle: 'Download all deals, contacts, companies, activities & settings locally',
        icon: Download,
        onRun: () => {
          onExportBackup();
          onClose();
        },
      },
      ...(onOpenAuth
        ? [
            {
              id: 'act_auth_login',
              group: 'Quick Actions' as const,
              title: 'Sign In to Cloud Workspace',
              subtitle: 'Go to /login to sync via Google or Email & Password',
              icon: Lock,
              onRun: () => {
                onOpenAuth('login');
                onClose();
              },
            },
            {
              id: 'act_auth_signup',
              group: 'Quick Actions' as const,
              title: 'Create Account (Sign Up)',
              subtitle: 'Go to /signup to create a new Veylo CRM cloud workspace',
              icon: UserPlus,
              onRun: () => {
                onOpenAuth('signup');
                onClose();
              },
            },
            {
              id: 'act_auth_reset',
              group: 'Quick Actions' as const,
              title: 'Reset Password',
              subtitle: 'Go to /reset to send a secure password recovery link',
              icon: Lock,
              onRun: () => {
                onOpenAuth('reset');
                onClose();
              },
            },
          ]
        : []),
    ];

    const viewsList: Array<{ id: NavSection; title: string; subtitle: string; completeOnly?: boolean }> = [
      { id: 'dashboard', title: 'Go to Dashboard', subtitle: 'KPIs, pipeline health & daily priorities' },
      { id: 'pipeline', title: 'Go to Pipeline', subtitle: 'Kanban board & inline forecast table' },
      { id: 'contacts', title: 'Go to Contacts', subtitle: 'Directory, inline edit, CSV mapper & dedupe' },
      { id: 'quotes', title: 'Go to Quotes & Invoices', subtitle: '1-line AI quotes, PDF view & sign-off' },
      { id: 'activities', title: 'Go to Tasks & Activities', subtitle: 'Open queue, overdue alerts & call logs' },
      { id: 'outreach', title: 'Go to Outreach & Forms', subtitle: 'Outreach templates, batch queue & website lead forms' },
      { id: 'companies', title: 'Go to Companies', subtitle: 'Account hierarchy & revenue totals', completeOnly: true },
      { id: 'scheduler', title: 'Go to Meeting Scheduler', subtitle: 'Booking links & self-serve calendar', completeOnly: true },
      { id: 'files', title: 'Go to BYOS Files', subtitle: 'Browse, upload & preview PDFs & contracts in Drive, OneDrive, Dropbox or Local Folder', completeOnly: true },
      { id: 'reports', title: 'Go to Reports', subtitle: 'Win/loss, funnel conversion & quotas', completeOnly: true },
      { id: 'settings', title: 'Go to Settings & JSON Backup', subtitle: 'Drag builders, blueprints & 1-click export', completeOnly: true },
    ];

    const navItems: PaletteItem[] = viewsList
      .filter((v) => !v.completeOnly || interfaceMode === 'complete' || q.length > 0)
      .filter((v) => matches(`${v.title} ${v.subtitle}`))
      .map((v) => ({
        id: `view_${v.id}`,
        group: 'Views',
        title: v.title,
        subtitle:
          v.completeOnly && interfaceMode === 'simple'
            ? `${v.subtitle} (switches to Complete Mode)`
            : v.subtitle,
        icon: ArrowRight,
        onRun: () => {
          if (v.completeOnly && interfaceMode === 'simple') {
            onChangeInterfaceMode('complete');
          }
          onNavigate(v.id);
          onClose();
        },
      }));

    const contactItems: PaletteItem[] = contacts
      .filter((c) =>
        matches(`${c.firstName} ${c.lastName} ${c.email} ${c.phone} ${c.companyName} ${c.jobTitle}`)
      )
      .slice(0, q ? 8 : 3)
      .map((c) => ({
        id: `cnt_${c.id}`,
        group: 'Contacts',
        title: `${c.firstName} ${c.lastName}`,
        subtitle: [c.jobTitle, c.companyName, c.email].filter(Boolean).join(' · '),
        meta: c.lifecycleStage,
        icon: Users,
        onRun: () => {
          onNavigate('contacts');
          onSelectRecord({ kind: 'contact', id: c.id });
          onClose();
        },
      }));

    const dealItems: PaletteItem[] = deals
      .filter((d) => matches(`${d.title} ${d.companyName} ${d.contactName} ${d.stage}`))
      .slice(0, q ? 8 : 3)
      .map((d) => ({
        id: `deal_${d.id}`,
        group: 'Deals',
        title: d.title,
        subtitle: `${d.stage}${d.companyName ? ` · ${d.companyName}` : ''}`,
        meta: formatCurrency(d.value, d.currencyCode || currency),
        icon: Kanban,
        onRun: () => {
          onNavigate('pipeline');
          onSelectRecord({ kind: 'deal', id: d.id });
          onClose();
        },
      }));

    const companyItems: PaletteItem[] = companies
      .filter((c) => matches(`${c.name} ${c.domain} ${c.industry} ${c.city}`))
      .slice(0, q ? 6 : 2)
      .map((c) => ({
        id: `cmp_${c.id}`,
        group: 'Companies',
        title: c.name,
        subtitle: [c.industry, c.city].filter(Boolean).join(' · '),
        meta: c.accountType,
        icon: Building2,
        onRun: () => {
          if (interfaceMode === 'simple') onChangeInterfaceMode('complete');
          onNavigate('companies');
          onSelectRecord({ kind: 'company', id: c.id });
          onClose();
        },
      }));

    const quoteItems: PaletteItem[] = quotes
      .filter((qt) => matches(`${qt.number} ${qt.title} ${qt.companyName} ${qt.contactName}`))
      .slice(0, q ? 5 : 2)
      .map((qt) => ({
        id: `qt_${qt.id}`,
        group: 'Quotes',
        title: `${qt.number} · ${qt.title}`,
        subtitle: `${qt.kind} · ${qt.status}${qt.companyName ? ` · ${qt.companyName}` : ''}`,
        meta: formatCurrency(qt.total, qt.currencyCode || currency),
        icon: FileText,
        onRun: () => {
          onNavigate('quotes');
          onClose();
        },
      }));

    const matchedActions = actionsList.filter((a) => matches(`${a.title} ${a.subtitle}`));

    return [
      ...matchedActions,
      ...contactItems,
      ...dealItems,
      ...companyItems,
      ...quoteItems,
      ...navItems,
    ].slice(0, 18);
  }, [
    query,
    interfaceMode,
    currency,
    contacts,
    companies,
    deals,
    quotes,
    onNavigate,
    onChangeInterfaceMode,
    onSelectRecord,
    onQuickCreate,
    onOpenAiCopilot,
    onOpenCallDock,
    onExportBackup,
    onOpenAuth,
    onClose,
  ]);

  useEffect(() => {
    if (activeIdx >= items.length) {
      setActiveIdx(0);
    }
  }, [items.length, activeIdx]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((prev) => (prev + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((prev) => (prev - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      items[activeIdx]?.onRun();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] px-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-black/70"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={handleKeyDown}
        className="relative z-10 w-full max-w-2xl mx-4 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-slate-200 dark:border-[#1E293B] rounded-2xl shadow-2xl studio-modal studio-animate-in overflow-hidden flex flex-col max-h-[82vh]"
      >
        <div className="shrink-0 px-4 py-3 border-b border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623] flex items-center gap-3">
          <Search className="w-4 h-4 text-slate-400 dark:text-[#94A3B8] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="Jump to any contact, deal, view, or run a command..."
            className="flex-1 min-w-0 text-sm text-slate-900 dark:text-[#F8FAFC] placeholder:text-slate-400 dark:placeholder:text-[#94A3B8] focus:outline-none bg-transparent"
          />
          <kbd className="hidden sm:inline-block px-1.5 py-0.5 text-[11px] font-mono text-slate-500 dark:text-[#94A3B8] bg-slate-100 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded">
            ESC
          </kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-slate-100 dark:hover:bg-[#161F30] rounded-lg cursor-pointer studio-press"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1E293B] bg-white dark:bg-[#0F1623]">
          {items.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-500 dark:text-[#94A3B8]">
              No matching records or commands for &ldquo;{query}&rdquo;.
            </div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === activeIdx;
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              const showGroup = item.group !== prevGroup;

              return (
                <div key={item.id}>
                  {showGroup && (
                    <div className="px-4 py-1.5 bg-slate-50 dark:bg-[#161F30] text-[11px] font-semibold text-slate-500 dark:text-[#94A3B8]">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={item.onRun}
                    className={`w-full px-4 py-2.5 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer studio-press ${
                      active ? 'bg-blue-50/80 dark:bg-[#172554]/70' : 'hover:bg-slate-50 dark:hover:bg-[#161F30]/50'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 ${
                          active
                            ? 'bg-[#2563EB] text-white border-[#2563EB]'
                            : 'bg-slate-50 dark:bg-[#161F30] text-slate-600 dark:text-[#94A3B8] border-slate-200 dark:border-[#1E293B]'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 dark:text-[#F8FAFC] truncate">{item.title}</p>
                        <p className="text-xs text-slate-500 dark:text-[#94A3B8] truncate">{item.subtitle}</p>
                      </div>
                    </div>
                    {item.meta && (
                      <span className="text-xs font-mono tabular-nums font-medium text-slate-600 dark:text-[#94A3B8] shrink-0">
                        {item.meta}
                      </span>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="shrink-0 px-4 py-2.5 bg-slate-50 dark:bg-[#0F1623] border-t border-slate-200 dark:border-[#1E293B] flex items-center justify-between text-[11px] text-slate-500 dark:text-[#94A3B8]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1 py-0.5 font-mono bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-[#F8FAFC] rounded">↑↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1 py-0.5 font-mono bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-[#F8FAFC] rounded">↵</kbd>
              <span>Run</span>
            </span>
          </div>
          <span className="inline-flex items-center gap-1 font-mono">
            <Command className="w-3 h-3" />
            <span>K anywhere</span>
          </span>
        </div>
      </div>
    </div>
  );
};
