import React, { useState } from 'react';
import {
  Building2,
  CalendarClock,
  CheckSquare,
  ClipboardList,
  CreditCard,
  FileText,
  FolderOpen,
  HelpCircle,
  History,
  Kanban,
  LayoutDashboard,
  LogIn,
  LogOut,
  Mail,
  MessageCircle,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Sliders,
  Sparkles,
  Sun,
  Users,
  UsersRound,
  X,
} from 'lucide-react';
import { InterfaceMode, NavSection, Workspace } from '../types/crm';
import {
  LEGACY_KESTREL_STORAGE_KEYS,
  readStorageWithLegacyFallback,
  VEYLO_STORAGE_KEYS,
  writeStorageKey,
} from '../lib/browserStorage';
import { getInitials } from '../utils/formatters';
import { BrandLogo } from './BrandLogo';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';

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
  onExportBackup?: () => void;
  onReplayWalkthrough?: () => void;
  onOpenAiCopilot?: () => void;
  isCompanyAdmin?: boolean;
  isDarkMode?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  unreadTeamNotifications?: number;
  isHydrating?: boolean;
}

const SIDEBAR_COLLAPSE_KEY = VEYLO_STORAGE_KEYS.sidebarCollapsed;
const LEGACY_SIDEBAR_COLLAPSE_KEY = LEGACY_KESTREL_STORAGE_KEYS.sidebarCollapsed;

const COMPLETE_NAV_GROUPS: {
  label: string;
  items: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[];
}[] = [
  {
    label: 'Overview',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'veylo-ai', label: 'Veylo AI', icon: Sparkles },
      { id: 'team-overview', label: 'Team Hub', icon: UsersRound },
    ],
  },
  {
    label: 'Sales CRM',
    items: [
      { id: 'pipeline', label: 'Pipeline', icon: Kanban },
      { id: 'contacts', label: 'Contacts & Leads', icon: Users },
      { id: 'companies', label: 'Companies', icon: Building2 },
      { id: 'quotes', label: 'Quotes & Invoices', icon: FileText },
      { id: 'activities', label: 'Activities', icon: CheckSquare },
      { id: 'files', label: 'Files', icon: FolderOpen },
    ],
  },
  {
    label: 'Outreach',
    items: [
      { id: 'outreach', label: 'Outreach', icon: Mail },
    ],
  },
  {
    label: 'Growth & Insights',
    items: [
      { id: 'campaigns', label: 'Lead Forms', icon: ClipboardList },
      { id: 'scheduler', label: 'Scheduler', icon: CalendarClock },
      { id: 'history', label: 'History', icon: History },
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
      { id: 'veylo-ai', label: 'Veylo AI', icon: Sparkles },
      { id: 'team-overview', label: 'Team Hub', icon: UsersRound },
      { id: 'pipeline', label: 'Deals', icon: Kanban },
      { id: 'contacts', label: 'Contacts & Leads', icon: Users },
      { id: 'companies', label: 'Companies', icon: Building2 },
      { id: 'quotes', label: 'Quotes & Bills', icon: FileText },
      { id: 'activities', label: 'Tasks', icon: CheckSquare },
      { id: 'campaigns', label: 'Lead Forms', icon: ClipboardList },
    ],
  },
  {
    label: 'Outreach',
    items: [
      { id: 'outreach', label: 'Outreach', icon: Mail },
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
  onExportBackup: _onExportBackup,
  onReplayWalkthrough,
  onOpenAiCopilot,
  isCompanyAdmin = true,
  isDarkMode = true,
  mobileOpen,
  onCloseMobile,
  unreadTeamNotifications = 0,
  isHydrating = false,
}) => {
  const mobileNavRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: Boolean(mobileOpen),
    onClose: onCloseMobile,
    returnFocusOnClose: true,
  });

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    return (
      readStorageWithLegacyFallback(
        'local',
        SIDEBAR_COLLAPSE_KEY,
        LEGACY_SIDEBAR_COLLAPSE_KEY
      ) === '1'
    );
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeStorageKey('local', SIDEBAR_COLLAPSE_KEY, next ? '1' : '0');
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

  const baseNavGroups = interfaceMode === 'simple' ? SIMPLE_NAV_GROUPS : COMPLETE_NAV_GROUPS;
  const navGroups = baseNavGroups.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      if (item.id === 'billing' && isAuthenticated && !isDemoMode && !isCompanyAdmin) {
        return false;
      }
      return true;
    }),
  }));
  const canUseTools = isDemoMode || !isAuthenticated || isPlanActive;

  const renderNavContent = (isMobileDrawer: boolean) => {
    const isRail = collapsed && !isMobileDrawer;
    const isCustomWorkspace = Boolean(isAuthenticated && !isDemoMode && workspace?.name?.trim());
    const brandWordmark = isCustomWorkspace ? workspace!.name.trim() : 'Veylo';
    const brandSubtitle = isCustomWorkspace
      ? workspace?.industry?.trim()
        ? `${workspace.industry.trim()} CRM`
        : 'Business Workspace'
      : isDemoMode
        ? 'Live Demo CRM'
        : 'Veylo Business CRM';

    return (
      <div
        data-testid={isMobileDrawer ? 'mobile-sidebar' : 'desktop-sidebar'}
        className={`h-full bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface flex flex-col border-r border-light-outline-variant dark:border-dark-outline-variant transition-[width] duration-100 select-none ${
          isRail ? 'w-16' : 'w-[240px]'
        }`}
      >
        {/* Top Brand + Collapse Row */}
        <div
          className={`h-14 sm:h-16 flex items-center border-b border-light-outline-variant dark:border-dark-outline-variant shrink-0 ${
            isRail ? 'justify-center px-1.5 gap-1' : 'justify-between px-3'
          }`}
        >
          {isRail ? (
            <BrandLogo
              theme={isDarkMode ? 'dark' : 'light'}
              size="sm"
              wordmarkText={brandWordmark}
              compact
            />
          ) : (
            <BrandLogo
              theme={isDarkMode ? 'dark' : 'light'}
              size="sm"
              wordmarkText={brandWordmark}
              subtitle={brandSubtitle}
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
              className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-white rounded-md cursor-pointer"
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
          {navGroups.map((group) => (
            <div key={group.label}>
              {!isRail && (
                <p className="px-2.5 mb-1 text-[10px] font-semibold tracking-wider text-light-on-surface-variant/75 dark:text-dark-on-surface-variant/75 uppercase font-headline">
                  {group.label}
                </p>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isTeamHubItem = item.id === 'team-overview';
                  const isActive =
                    activeSection === item.id ||
                    (isTeamHubItem && activeSection.startsWith('team-'));
                  const count = getCount(item.id);
                  const isReadOnlyItem =
                    isAuthenticated &&
                    !isDemoMode &&
                    !isPlanActive &&
                    item.id !== 'billing' &&
                    item.id !== 'feedback' &&
                    item.id !== 'settings';
                  const testId =
                    item.id === 'veylo-ai'
                      ? 'sidebar-nav-veylo-ai'
                      : isTeamHubItem
                        ? 'sidebar-nav-team-hub'
                        : `sidebar-nav-${item.id}`;

                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={testId}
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
                      } rounded-[8px] text-[13px] font-medium transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container font-semibold'
                          : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low hover:text-light-on-surface dark:hover:text-dark-on-surface'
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
                      {!isRail && isTeamHubItem && unreadTeamNotifications > 0 && (
                        <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-[6px] bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-semibold shrink-0">
                          {unreadTeamNotifications}
                        </span>
                      )}
                      {!isRail && !isTeamHubItem && count !== null && (
                        isHydrating ? (
                          <span
                            data-testid={`sidebar-count-skeleton-${item.id}`}
                            aria-label={`Loading ${item.label} count`}
                            className="inline-block w-5 h-4 rounded-[6px] bg-light-surface-container dark:bg-dark-surface-container animate-pulse shrink-0"
                          />
                        ) : (
                          <span
                            className={`text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-[6px] shrink-0 ${
                              isActive
                                ? 'bg-light-primary/10 dark:bg-dark-primary/20 text-light-primary dark:text-dark-primary font-semibold'
                                : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant'
                            }`}
                          >
                            {count}
                          </span>
                        )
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
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-md bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant">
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
                    aria-label="Quick Tour and Setup"
                    onClick={() => {
                      onReplayWalkthrough();
                      onCloseMobile();
                    }}
                    className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-primary dark:hover:text-dark-primary hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
                  >
                    <HelpCircle className="w-4 h-4" />
                  </button>
                )}
                {isAuthenticated ? (
                  <button
                    type="button"
                    title="Sign out"
                    aria-label="Sign out"
                    onClick={onSignOut}
                    className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-md transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                  </button>
                ) : (
                  <button
                    type="button"
                    title="Sign In"
                    aria-label="Sign In"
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
          <div
            ref={mobileNavRef}
            tabIndex={-1}
            className="relative z-10 h-full max-w-[85vw] sm:max-w-xs shadow-2xl flex flex-col outline-none"
          >
            {renderNavContent(true)}
          </div>
        </div>
      )}
    </>
  );
};
