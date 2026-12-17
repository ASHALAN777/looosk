import React, { useState } from 'react';
import {
  BarChart2,
  Building2,
  CalendarClock,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Download,
  FileText,
  FolderOpen,
  HelpCircle,
  Kanban,
  LayoutDashboard,
  LogIn,
  LogOut,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Send,
  Sliders,
  Sun,
  UserPlus,
  Users,
  UsersRound,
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
  unreadTeamNotifications?: number;
}

const SIDEBAR_COLLAPSE_KEY = 'kestrel_sidebar_collapsed';

const TEAM_HUB_SUBMENU: { id: NavSection; label: string }[] = [
  { id: 'team-overview', label: 'Team Overview' },
  { id: 'team-members', label: 'Members & Invitations' },
  { id: 'team-roles', label: 'Roles & Permissions' },
  { id: 'team-collaboration', label: 'Lead & Deal Collaboration' },
  { id: 'team-performance', label: 'Performance & Revenue' },
  { id: 'team-settings', label: 'Team Activity & Settings' },
];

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
      { id: 'outreach', label: 'Outreach & Forms', icon: Send },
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
      { id: 'outreach', label: 'Outreach & Forms', icon: Send },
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
  unreadTeamNotifications = 0,
}) => {
  const [teamHubExpanded, setTeamHubExpanded] = useState<boolean>(() =>
    activeSection.startsWith('team-')
  );

  React.useEffect(() => {
    if (activeSection.startsWith('team-')) {
      setTeamHubExpanded(true);
    }
  }, [activeSection]);

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    try {
      const stored = window.localStorage.getItem('veylo_dark_mode');
      if (stored !== null) return stored === '1';
      return true;
    } catch {
      return true;
    }
  });

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem('veylo_dark_mode', isDarkMode ? '1' : '0');
      if (isDarkMode) {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light');
      } else {
        document.documentElement.classList.remove('dark');
        document.documentElement.classList.add('light');
      }
    } catch {
      // ignore
    }
  }, [isDarkMode]);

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
        className={`h-full bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface flex flex-col border-r border-light-outline-variant dark:border-dark-outline-variant transition-[width] duration-100 select-none ${
          isRail ? 'w-16' : 'w-[220px]'
        }`}
      >
        {/* Top Brand + Collapse Row */}
        <div
          className={`h-14 sm:h-16 flex items-center border-b border-light-outline-variant dark:border-dark-outline-variant shrink-0 ${
            isRail ? 'justify-center px-1.5 gap-1' : 'justify-between px-3'
          }`}
        >
          {isRail ? (
            <BrandLogo theme={isDarkMode ? 'dark' : 'light'} size="sm" compact />
          ) : (
            <BrandLogo
              theme={isDarkMode ? 'dark' : 'light'}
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
              className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md transition-colors cursor-pointer shrink-0"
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

        {/* Navigation Links */}
        <nav
          className={`flex-1 min-h-0 px-2 py-2 overflow-y-auto ${
            isMobileDrawer ? 'space-y-3' : 'space-y-2'
          }`}
        >
          {/* Single Expandable Team Hub Entry (Identical 6 sub-items in Simple & Complete modes) */}
          {(() => {
            const isTeamHubActive = activeSection.startsWith('team-');
            return (
              <div className="mb-1">
                {!isRail && (
                  <p className="px-2 mb-1 text-[10px] font-semibold tracking-wider text-light-on-surface-variant/70 dark:text-dark-on-surface-variant/70 uppercase font-headline">
                    Collaboration
                  </p>
                )}
                <button
                  type="button"
                  data-testid="sidebar-team-hub-toggle"
                  aria-expanded={teamHubExpanded}
                  title={isRail ? 'Team Hub' : undefined}
                  onClick={() => {
                    if (isRail) {
                      onSelectSection('team-overview');
                      onCloseMobile();
                      return;
                    }
                    setTeamHubExpanded((prev) => !prev);
                  }}
                  className={`w-full flex items-center ${
                    isRail ? 'justify-center px-0 py-1.5' : 'justify-between gap-2 px-2.5 py-1.5'
                  } rounded-r-md rounded-l-xs text-[13px] font-medium transition-colors cursor-pointer ${
                    isTeamHubActive
                      ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container border-l-2 border-light-primary dark:border-dark-primary'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low hover:text-light-on-surface dark:hover:text-dark-on-surface border-l-2 border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <UsersRound
                      className={`w-4 h-4 shrink-0 ${
                        isTeamHubActive
                          ? 'text-light-primary dark:text-dark-primary'
                          : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
                      }`}
                    />
                    {!isRail && <span className="whitespace-nowrap truncate">Team Hub</span>}
                  </span>
                  {!isRail && (
                    <span className="flex items-center gap-1 shrink-0">
                      {unreadTeamNotifications > 0 && (
                        <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-sm bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-semibold">
                          {unreadTeamNotifications}
                        </span>
                      )}
                      {teamHubExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 opacity-75" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 opacity-75" />
                      )}
                    </span>
                  )}
                </button>

                {!isRail && teamHubExpanded && (
                  <div
                    data-testid="sidebar-team-hub-submenu"
                    className="mt-0.5 ml-3 pl-2.5 border-l border-light-outline-variant dark:border-dark-outline-variant space-y-0.5"
                  >
                    {TEAM_HUB_SUBMENU.map((sub) => {
                      const subActive = activeSection === sub.id;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          data-testid={`sidebar-nav-${sub.id}`}
                          onClick={() => {
                            onSelectSection(sub.id);
                            onCloseMobile();
                          }}
                          className={`w-full text-left px-2 py-1 rounded-md text-xs transition-colors truncate cursor-pointer ${
                            subActive
                              ? 'bg-light-primary-container/80 dark:bg-dark-primary-container/80 text-light-on-primary-container dark:text-dark-on-primary-container font-semibold'
                              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low hover:text-light-on-surface dark:hover:text-dark-on-surface'
                          }`}
                        >
                          {sub.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}

          {navGroups.map((group) => (
            <div key={group.label}>
              {!isRail && (
                <p className="px-2 mb-1 text-[10px] font-semibold tracking-wider text-light-on-surface-variant/70 dark:text-dark-on-surface-variant/70 uppercase font-headline">
                  {group.label}
                </p>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive =
                    activeSection === item.id ||
                    (item.id === 'outreach' && activeSection === 'campaigns');
                  const count = getCount(item.id);
                  const isReadOnlyItem =
                    isAuthenticated &&
                    !isDemoMode &&
                    !isPlanActive &&
                    item.id !== 'billing' &&
                    item.id !== 'feedback' &&
                    item.id !== 'settings';

                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={
                        isRail
                          ? `${item.label}${count !== null ? ` (${count})` : ''}${isReadOnlyItem ? ' · Read-only' : ''}`
                          : undefined
                      }
                      onClick={() => {
                        onSelectSection(item.id);
                        onCloseMobile();
                      }}
                      className={`w-full flex items-center ${
                        isRail ? 'justify-center px-0 py-1.5' : 'justify-between gap-2 px-2.5 py-1.5'
                      } rounded-r-md rounded-l-xs text-[13px] font-medium transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container border-l-2 border-light-primary dark:border-dark-primary'
                          : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low hover:text-light-on-surface dark:hover:text-dark-on-surface border-l-2 border-transparent'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            isActive
                              ? 'text-light-primary dark:text-dark-primary'
                              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
                          }`}
                        />
                        {!isRail && (
                          <span className="whitespace-nowrap truncate">{item.label}</span>
                        )}
                      </span>
                      {!isRail &&
                        count !== null && (
                          <span
                            className={`text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-sm shrink-0 ${
                              isActive
                                ? 'bg-light-primary/10 dark:bg-dark-primary/20 text-light-primary dark:text-dark-primary font-semibold'
                                : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant'
                            }`}
                          >
                            {count}
                          </span>
                        )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Bottom Single-Row Workspace / Account Card */}
        <div className="p-2 border-t border-light-outline-variant dark:border-dark-outline-variant shrink-0 bg-light-surface-container-low/50 dark:bg-dark-surface-container-lowest/50">
          {isAuthenticated && needsEmailVerification && !isRail && (
            <button
              type="button"
              onClick={() => {
                onOpenAuth('login');
                onCloseMobile();
              }}
              className="mb-1.5 w-full flex items-center justify-center px-2 py-1 text-[11px] font-medium text-amber-text dark:text-amber-dark-text bg-amber-soft dark:bg-amber-dark-soft border border-light-outline-variant dark:border-dark-outline-variant rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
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
                  className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-primary dark:hover:text-dark-primary hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md transition-colors cursor-pointer"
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
                  className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-emerald hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md transition-colors cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                title={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                onClick={() => setIsDarkMode((prev) => !prev)}
                className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-amber hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md transition-colors cursor-pointer"
              >
                <Sun className="w-4 h-4" />
              </button>
              {isAuthenticated ? (
                <button
                  type="button"
                  title={`Sign out (${userEmail})`}
                  onClick={onSignOut}
                  className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md transition-colors cursor-pointer"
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
                  className="p-1.5 text-light-primary dark:text-dark-primary hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-primary-container dark:hover:bg-dark-primary-container rounded-md transition-colors cursor-pointer"
                >
                  <LogIn className="w-4 h-4" />
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-md bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <div className="w-7 h-7 rounded-sm bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-center text-[11px] font-mono font-semibold text-light-on-surface dark:text-dark-on-surface shrink-0">
                  {getInitials(userName)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface truncate leading-tight">
                    {userName}
                  </p>
                  <p className="text-[10px] text-light-on-surface-variant dark:text-dark-on-surface-variant truncate leading-tight font-mono">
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
                    className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-primary dark:hover:text-dark-primary hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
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
                    className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-emerald hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  title={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                  onClick={() => setIsDarkMode((prev) => !prev)}
                  className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-amber hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
                >
                  <Sun className="w-3.5 h-3.5" />
                </button>
                {isAuthenticated ? (
                  <button
                    type="button"
                    title="Sign out"
                    onClick={onSignOut}
                    className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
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
                      className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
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
                      className="p-1.5 text-light-primary dark:text-dark-primary hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-primary-container dark:hover:bg-dark-primary-container rounded-md transition-colors cursor-pointer"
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
