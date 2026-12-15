import React, { useState } from 'react';
import {
  BarChart2,
  Building2,
  CalendarClock,
  CheckSquare,
  CreditCard,
  Download,
  FileText,
  FolderOpen,
  HelpCircle,
  Kanban,
  LayoutDashboard,
  Lock,
  LogIn,
  LogOut,
  Mail,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Sliders,
  Sun,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { InterfaceMode, NavSection, Workspace } from '../types/crm';
import { getInitials } from '../utils/formatters';
import { BrandLogo } from './BrandLogo';

interface SidebarProps {
  activeSection: NavSection;
  interfaceMode: InterfaceMode;
  onSelectSection: (section: NavSection) => void;
  workspace: Workspace | null;
  counts: {
    openDeals: number;
    contacts: number;
    companies: number;
    openTasks: number;
    openQuotes?: number;
    filesCount?: number;
  };
  isAuthenticated: boolean;
  isDemoMode?: boolean;
  isPlanActive?: boolean;
  needsEmailVerification?: boolean;
  userEmail: string;
  userName: string;
  onOpenAuth: (mode?: 'login' | 'signup' | 'reset') => void;
  onSignOut: () => Promise<void>;
  onExportBackup: () => void;
  onReplayWalkthrough?: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const SIDEBAR_COLLAPSE_KEY = 'kestrel_sidebar_collapsed';

const COMPLETE_NAV_GROUPS: {
  label: string;
  items: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[];
}[] = [
  {
    label: 'Overview',
    items: [{ id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard }],
  },
  {
    label: 'Sales CRM',
    items: [
      { id: 'pipeline', label: 'Pipeline', icon: Kanban },
      { id: 'contacts', label: 'Contacts', icon: Users },
      { id: 'companies', label: 'Companies', icon: Building2 },
      { id: 'quotes', label: 'Quotes & Invoices', icon: FileText },
      { id: 'activities', label: 'Activities', icon: CheckSquare },
      { id: 'files', label: 'Files', icon: FolderOpen },
    ],
  },
  {
    label: 'Growth & Insights',
    items: [
      { id: 'campaigns', label: 'Outreach & Forms', icon: Mail },
      { id: 'scheduler', label: 'Scheduler', icon: CalendarClock },
      { id: 'reports', label: 'Reports', icon: BarChart2 },
    ],
  },
  {
    label: 'Workspace',
    items: [
      { id: 'billing', label: 'Pricing & Billing', icon: CreditCard },
      { id: 'feedback', label: 'Feedback', icon: MessageSquarePlus },
      { id: 'settings', label: 'Settings', icon: Sliders },
    ],
  },
];

const SIMPLE_NAV_GROUPS: {
  label: string;
  items: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[];
}[] = [
  {
    label: 'Daily CRM',
    items: [
      { id: 'dashboard', label: 'Today', icon: Sun },
      { id: 'pipeline', label: 'Deals', icon: Kanban },
      { id: 'contacts', label: 'Contacts', icon: Users },
      { id: 'quotes', label: 'Quotes & Bills', icon: FileText },
      { id: 'activities', label: 'Tasks', icon: CheckSquare },
    ],
  },
  {
    label: 'Workspace',
    items: [
      { id: 'billing', label: 'Pricing & Billing', icon: CreditCard },
      { id: 'feedback', label: 'Feedback', icon: MessageSquarePlus },
      { id: 'settings', label: 'Settings', icon: Sliders },
    ],
  },
];

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  interfaceMode,
  onSelectSection,
  workspace,
  counts,
  isAuthenticated,
  isDemoMode = false,
  isPlanActive = true,
  needsEmailVerification = false,
  userEmail,
  userName,
  onOpenAuth,
  onSignOut,
  onExportBackup,
  onReplayWalkthrough,
  mobileOpen,
  onCloseMobile,
}) => {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(SIDEBAR_COLLAPSE_KEY, next ? '1' : '0');
        } catch {
          // Ignore storage error
        }
      }
      return next;
    });
  };

  const getCount = (id: NavSection): number | null => {
    if (id === 'pipeline') return counts.openDeals;
    if (id === 'contacts') return counts.contacts;
    if (id === 'companies') return counts.companies;
    if (id === 'quotes') return counts.openQuotes ?? null;
    if (id === 'activities') return counts.openTasks;
    if (id === 'files') return counts.filesCount ?? null;
    return null;
  };

  const navGroups = interfaceMode === 'simple' ? SIMPLE_NAV_GROUPS : COMPLETE_NAV_GROUPS;
  const canUseTools = isDemoMode || !isAuthenticated || isPlanActive;

  const renderNavContent = (isMobileDrawer: boolean) => {
    const isRail = collapsed && !isMobileDrawer;

    return (
      <div
        data-testid={isMobileDrawer ? 'mobile-sidebar' : 'desktop-sidebar'}
        className={`h-full bg-[#0F172A] text-slate-100 flex flex-col border-r border-slate-800/90 transition-[width] duration-200 select-none ${
          isRail ? 'w-16' : 'w-60'
        }`}
      >
        {/* Top Brand + Collapse Row */}
        <div
          className={`h-13 flex items-center border-b border-slate-800/80 shrink-0 ${
            isRail ? 'justify-center px-1.5 gap-1' : 'justify-between px-3.5'
          }`}
        >
          {isRail ? (
            <BrandLogo theme="dark" size="sm" compact />
          ) : (
            <BrandLogo
              theme="dark"
              size="sm"
              wordmarkText="Veylo"
              subtitle={workspace?.name || 'Business Workspace'}
              className="min-w-0 flex-1 pr-2"
            />
          )}

          {!isMobileDrawer && (
            <button
              type="button"
              data-testid="sidebar-collapse-toggle"
              onClick={toggleCollapsed}
              title={isRail ? 'Expand sidebar' : 'Collapse sidebar (64px rail)'}
              aria-label={isRail ? 'Expand sidebar' : 'Collapse sidebar'}
              className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-md transition-colors cursor-pointer shrink-0"
            >
              {isRail ? (
                <PanelLeftOpen className="w-4 h-4" />
              ) : (
                <PanelLeftClose className="w-4 h-4" />
              )}
            </button>
          )}

          {isMobileDrawer && (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close navigation"
              className="p-1.5 text-slate-400 hover:text-white rounded-md cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Navigation Links (Zero-Scrollbar on Desktop) */}
        <nav
          className={`flex-1 min-h-0 px-2 py-2 ${
            isMobileDrawer ? 'overflow-y-auto space-y-3' : 'lg:overflow-y-hidden overflow-y-auto space-y-2'
          }`}
        >
          {navGroups.map((group) => (
            <div key={group.label}>
              {!isRail && (
                <p className="px-2 mb-0.5 text-[10px] font-semibold tracking-wider text-slate-500 uppercase">
                  {group.label}
                </p>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  const count = getCount(item.id);
                  const isLockedItem =
                    isAuthenticated &&
                    !isDemoMode &&
                    !isPlanActive &&
                    item.id !== 'dashboard' &&
                    item.id !== 'billing' &&
                    item.id !== 'feedback' &&
                    item.id !== 'settings';

                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={
                        isRail
                          ? `${item.label}${count !== null ? ` (${count})` : ''}`
                          : undefined
                      }
                      onClick={() => {
                        onSelectSection(isLockedItem ? 'billing' : item.id);
                        onCloseMobile();
                      }}
                      className={`w-full flex items-center ${
                        isRail ? 'justify-center px-0 py-1.5' : 'justify-between gap-2 px-2.5 py-1.5'
                      } rounded-r-md rounded-l-xs text-[13px] font-medium transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-blue-600/15 text-blue-400 border-l-2 border-blue-500'
                          : isLockedItem
                            ? 'text-slate-500 hover:bg-slate-800/60 hover:text-slate-300 border-l-2 border-transparent'
                            : 'text-slate-300 hover:bg-slate-800/70 hover:text-white border-l-2 border-transparent'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            isActive ? 'text-blue-400' : 'text-slate-400'
                          }`}
                        />
                        {!isRail && (
                          <span className="whitespace-nowrap truncate">{item.label}</span>
                        )}
                      </span>
                      {!isRail && (
                        <>
                          {isLockedItem ? (
                            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          ) : (
                            count !== null && (
                              <span
                                className={`text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded shrink-0 ${
                                  isActive
                                    ? 'bg-blue-500/20 text-blue-300'
                                    : 'bg-slate-800/80 text-slate-400'
                                }`}
                              >
                                {count}
                              </span>
                            )
                          )}
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Bottom Single-Row Workspace / Account Card */}
        <div className="p-2 border-t border-slate-800/80 shrink-0 bg-slate-950/40">
          {isAuthenticated && needsEmailVerification && !isRail && (
            <button
              type="button"
              onClick={() => {
                onOpenAuth('login');
                onCloseMobile();
              }}
              className="mb-1.5 w-full flex items-center justify-center px-2 py-1 text-[11px] font-medium text-amber-200 bg-amber-900/50 hover:bg-amber-900/70 border border-amber-700/60 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Verify Email for Cloud Sync
            </button>
          )}

          {isRail ? (
            <div className="flex flex-col items-center gap-1.5 py-0.5">
              {onReplayWalkthrough && canUseTools && (
                <button
                  type="button"
                  data-testid="sidebar-quick-tour"
                  title="Quick Tour & Setup"
                  onClick={() => {
                    onReplayWalkthrough();
                    onCloseMobile();
                  }}
                  className="p-1.5 text-slate-400 hover:text-blue-400 hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                >
                  <HelpCircle className="w-4 h-4" />
                </button>
              )}
              {canUseTools && (
                <button
                  type="button"
                  title="Backup Database (.json)"
                  onClick={() => {
                    onExportBackup();
                    onCloseMobile();
                  }}
                  className="p-1.5 text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                </button>
              )}
              {isAuthenticated ? (
                <button
                  type="button"
                  title={`Sign out (${userEmail})`}
                  onClick={onSignOut}
                  className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  title="Sign In"
                  onClick={() => {
                    onOpenAuth('login');
                    onCloseMobile();
                  }}
                  className="p-1.5 text-blue-400 hover:text-white hover:bg-blue-600/20 rounded-md transition-colors cursor-pointer"
                >
                  <LogIn className="w-4 h-4" />
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg bg-slate-900/80 border border-slate-800/80">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <div className="w-7 h-7 rounded-md bg-slate-800 border border-slate-700 flex items-center justify-center text-[11px] font-semibold text-slate-200 shrink-0">
                  {getInitials(userName)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-slate-100 truncate leading-tight">
                    {userName}
                  </p>
                  <p className="text-[10px] text-slate-400 truncate leading-tight">
                    {isAuthenticated ? userEmail : isDemoMode ? 'Live Demo' : 'Local Mode'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-0.5 shrink-0">
                {onReplayWalkthrough && canUseTools && (
                  <button
                    type="button"
                    data-testid="sidebar-quick-tour"
                    title="Quick Tour & Setup"
                    onClick={() => {
                      onReplayWalkthrough();
                      onCloseMobile();
                    }}
                    className="p-1.5 text-slate-400 hover:text-blue-400 hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                  >
                    <HelpCircle className="w-3.5 h-3.5" />
                  </button>
                )}
                {canUseTools && (
                  <button
                    type="button"
                    title="Backup Database (.json)"
                    onClick={() => {
                      onExportBackup();
                      onCloseMobile();
                    }}
                    className="p-1.5 text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                )}
                {isAuthenticated ? (
                  <button
                    type="button"
                    title="Sign out"
                    onClick={onSignOut}
                    className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      title="Sign In"
                      onClick={() => {
                        onOpenAuth('login');
                        onCloseMobile();
                      }}
                      className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                    >
                      <LogIn className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Sign Up"
                      onClick={() => {
                        onOpenAuth('signup');
                        onCloseMobile();
                      }}
                      className="p-1.5 text-blue-400 hover:text-white hover:bg-blue-600/30 rounded-md transition-colors cursor-pointer"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      <aside className="hidden lg:block shrink-0 h-screen sticky top-0 self-start overflow-y-hidden">
        {renderNavContent(false)}
      </aside>

      {mobileOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Navigation sidebar"
          className="fixed inset-0 z-50 lg:hidden flex"
        >
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs transition-opacity"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full max-w-[85vw] sm:max-w-xs shadow-2xl flex flex-col">
            {renderNavContent(true)}
          </div>
        </div>
      )}
    </>
  );
};
