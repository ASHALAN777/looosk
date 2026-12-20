import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Cloud,
  CloudOff,
  Command,
  CreditCard,
  HardDrive,
  Layers,
  LayoutGrid,
  LogIn,
  Menu,
  Moon,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
} from 'lucide-react';
import type { WorkspaceBillingSummary } from '../lib/billingPlans';
import {
  Company,
  Contact,
  CurrencyCode,
  Deal,
  InterfaceMode,
  NavSection,
  StorageProviderId,
  SyncStatus,
} from '../types/crm';
import { formatCurrency } from '../utils/formatters';

interface TopBarProps {
  activeSection: NavSection;
  interfaceMode: InterfaceMode;
  onChangeInterfaceMode: (mode: InterfaceMode) => void;
  workspaceName: string;
  currency: CurrencyCode;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  isAuthenticated?: boolean;
  needsEmailVerification?: boolean;
  onOpenAuth?: (mode?: 'login' | 'signup' | 'reset') => void;
  onOpenMobileMenu: () => void;
  onQuickCreate: (type: 'deal' | 'contact' | 'company' | 'activity') => void;
  onOpenAiCopilot: () => void;
  onOpenCommandPalette: () => void;
  onJumpToContact: (contactId: string) => void;
  onJumpToCompany: (companyId: string) => void;
  onJumpToDeal: (dealId: string) => void;
  syncStatus?: SyncStatus;
  syncTarget?: 'byos' | 'firestore';
  hasUnsyncedChanges?: boolean;
  storageProvider?: StorageProviderId;
  storageConnected?: boolean;
  onReconnectStorage?: () => void;
  billingSummary?: WorkspaceBillingSummary;
  isCompanyAdmin?: boolean;
  isPlanLocked?: boolean;
  onOpenUpgradeModal?: () => void;
  onNavigateBilling?: () => void;
  isDarkMode?: boolean;
  onToggleTheme?: () => void;
  callDockOpen?: boolean;
  onToggleCallDock?: () => void;
}

const COMPLETE_TITLES: Record<NavSection, string> = {
  dashboard: 'Executive Overview',
  'veylo-ai': 'Veylo AI Workspace',
  pipeline: 'Sales & Delivery Pipelines',
  contacts: 'Contacts & Leads',
  companies: 'Companies & Accounts',
  quotes: 'Quotes, Proposals & Invoices',
  activities: 'Tasks & Activity Queue',
  outreach: 'Outreach & Forms',
  campaigns: 'Outreach & Forms',
  scheduler: 'Meeting Scheduler',
  files: 'BYOS Files & Contracts',
  history: 'CRM Record History',
  reports: 'Sales & Funnel Reports',
  'team-overview': 'Team Hub · Overview',
  'team-members': 'Team Hub · Members & Invites',
  'team-roles': 'Team Hub · Roles & Permissions',
  'team-collaboration': 'Team Hub · Lead & Deal Collaboration',
  'team-performance': 'Team Hub · Performance & Revenue',
  feedback: 'User Feedback & Bug Bounty',
  billing: 'Pricing & Billing',
  settings: 'Settings',
};

const SIMPLE_TITLES: Record<NavSection, string> = {
  dashboard: "Today's Workspace",
  'veylo-ai': 'Veylo AI',
  pipeline: 'Deals',
  contacts: 'Contacts & Leads',
  companies: 'Companies',
  quotes: 'Quotes & Bills',
  activities: 'Tasks',
  outreach: 'Outreach & Forms',
  campaigns: 'Outreach & Forms',
  scheduler: 'Scheduler',
  files: 'Files',
  history: 'CRM Record History',
  reports: 'Reports',
  'team-overview': 'Team Overview',
  'team-members': 'Members & Invites',
  'team-roles': 'Roles & Permissions',
  'team-collaboration': 'Team Collaboration',
  'team-performance': 'Performance',
  feedback: 'Feedback',
  billing: 'Pricing & Billing',
  settings: 'Settings',
};

export const TopBar: React.FC<TopBarProps> = ({
  activeSection,
  interfaceMode,
  onChangeInterfaceMode,
  workspaceName,
  currency,
  contacts,
  companies,
  deals,
  isAuthenticated = false,
  needsEmailVerification = false,
  onOpenAuth,
  onOpenMobileMenu,
  onQuickCreate,
  onOpenAiCopilot,
  onOpenCommandPalette,
  onJumpToContact,
  onJumpToCompany,
  onJumpToDeal,
  syncStatus,
  syncTarget: _syncTarget = 'byos',
  hasUnsyncedChanges = false,
  storageProvider = 'none',
  storageConnected = false,
  onReconnectStorage,
  billingSummary,
  isCompanyAdmin = false,
  isPlanLocked = false,
  onOpenUpgradeModal,
  onNavigateBilling,
  isDarkMode = true,
  onToggleTheme,
  callDockOpen = false,
  onToggleCallDock,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { contacts: [], companies: [], deals: [] };
    return {
      contacts: contacts
        .filter((c) =>
          `${c.firstName} ${c.lastName} ${c.email} ${c.companyName}`.toLowerCase().includes(q)
        )
        .slice(0, 4),
      companies: companies
        .filter((c) => `${c.name} ${c.domain} ${c.industry}`.toLowerCase().includes(q))
        .slice(0, 4),
      deals: deals
        .filter((d) => `${d.title} ${d.companyName} ${d.contactName}`.toLowerCase().includes(q))
        .slice(0, 4),
    };
  }, [searchQuery, contacts, companies, deals]);

  const hasResults =
    searchResults.contacts.length > 0 ||
    searchResults.companies.length > 0 ||
    searchResults.deals.length > 0;

  const title =
    interfaceMode === 'simple' ? SIMPLE_TITLES[activeSection] : COMPLETE_TITLES[activeSection];

  return (
    <header className="min-h-14 sm:h-16 w-full max-w-full overflow-x-clip bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border-b border-light-outline-variant dark:border-dark-outline-variant px-2.5 sm:px-5 xl:px-6 py-2 sm:py-0 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 gap-y-2 sm:gap-3 sticky top-0 z-30 min-w-0">
      {/* Left: Mobile Drawer Trigger & Page Title */}
      <div className="order-1 flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation"
          className="lg:hidden h-7 w-7 sm:h-8 sm:w-8 -ml-0.5 flex items-center justify-center text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Menu className="w-4 h-4 sm:w-5 sm:h-5" />
        </button>
        <h1 className="font-semibold text-light-on-surface dark:text-dark-on-surface font-headline truncate text-sm md:text-[15px] min-w-0">
          {title}
        </h1>
      </div>

      {/* Center (Row 2 on <sm so full title stays readable at 390px) */}
      <div className="order-3 sm:order-2 w-full sm:w-auto flex items-center justify-between sm:justify-center gap-2">
        <div
          role="tablist"
          aria-label="CRM interface complexity"
          className="inline-flex items-center p-0.5 sm:p-1 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-[8px] shrink-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={interfaceMode === 'simple'}
            onClick={() => onChangeInterfaceMode('simple')}
            className={`px-2 sm:px-2.5 py-1 text-[11px] sm:text-xs font-semibold rounded-[6px] inline-flex items-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              interfaceMode === 'simple'
                ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
            }`}
          >
            <LayoutGrid className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-light-primary dark:text-dark-primary shrink-0" />
            <span>Simple</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={interfaceMode === 'complete'}
            onClick={() => onChangeInterfaceMode('complete')}
            className={`px-2 sm:px-2.5 py-1 text-[11px] sm:text-xs font-semibold rounded-[6px] inline-flex items-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              interfaceMode === 'complete'
                ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
            }`}
          >
            <Layers className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-light-on-surface dark:text-dark-on-surface shrink-0" />
            <span>Complete</span>
          </button>
        </div>

        {/* Mobile Auth / Verify actions sit cleanly on Row 2 alongside switcher */}
        {onOpenAuth && isAuthenticated && needsEmailVerification && (
          <button
            type="button"
            onClick={() => onOpenAuth('login')}
            className="sm:hidden h-7 px-2 text-[11px] font-medium rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer bg-amber-soft dark:bg-amber-dark-soft border border-light-outline-variant dark:border-dark-outline-variant text-amber-text dark:text-amber-dark-text"
          >
            <LogIn className="w-3 h-3 shrink-0" />
            <span>Verify</span>
          </button>
        )}

        {onOpenAuth && !isAuthenticated && (
          <div className="flex sm:hidden items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => onOpenAuth('login')}
              className="h-7 px-2 text-[11px] font-medium rounded-md inline-flex items-center whitespace-nowrap shrink-0 cursor-pointer bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => onOpenAuth('signup')}
              className="h-7 px-2.5 text-[11px] font-semibold rounded-md inline-flex items-center whitespace-nowrap shrink-0 cursor-pointer bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary"
            >
              Sign Up
            </button>
          </div>
        )}
      </div>

      {/* Right: Search & Quick Operations */}
      <div className="order-2 sm:order-3 flex items-center justify-end gap-1 sm:gap-1.5 xl:gap-2 shrink-0">
            {/* Compact Mobile Search Button (<640px) triggers Command Palette directly */}
            <button
              type="button"
              onClick={onOpenCommandPalette}
              title="Search (⌘K)"
              aria-label="Open search and command palette"
              className="sm:hidden h-7 w-7 min-[375px]:h-8 min-[375px]:w-8 flex items-center justify-center bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-lowest dark:hover:bg-dark-surface-container-lowest text-light-on-surface-variant dark:text-dark-on-surface-variant rounded-md shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <Search className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0" />
            </button>

            {/* Bounded Desktop Search Bar (>=640px) with embedded ⌘K trigger */}
            <div
              ref={searchRef}
              className="relative hidden sm:block w-44 md:w-48 lg:w-52 xl:w-52 2xl:w-60 min-[1700px]:w-64 shrink-0"
            >
              <Search className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 sm:left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setSearchOpen(true);
                }}
                placeholder={interfaceMode === 'simple' ? 'Search...' : 'Search CRM...'}
                className="w-full min-w-0 h-8 sm:h-9 pl-8 sm:pl-9 pr-3 xl:pr-12 text-xs sm:text-sm bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60 dark:placeholder:text-dark-on-surface-variant/60 focus:outline-none focus:bg-light-surface-container-lowest dark:focus:bg-dark-surface-container-lowest focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30"
              />
              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="hidden xl:inline-flex items-center gap-0.5 px-1.5 py-0.5 bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface-variant dark:text-dark-on-surface-variant text-[11px] font-mono font-medium rounded-sm absolute right-1.5 top-1/2 -translate-y-1/2 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                title="Open Command Palette (Cmd+K / Ctrl+K)"
                aria-label="Open Command Palette"
              >
                <Command className="w-3 h-3 shrink-0" />
                <span>K</span>
              </button>

              {searchOpen && searchQuery.trim().length > 0 && (
                <div className="absolute right-0 mt-1.5 w-80 sm:w-96 max-w-[calc(100vw-2rem)] bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md shadow-lg overflow-hidden z-50">
                  {!hasResults ? (
                    <div className="p-4 text-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      No records match &ldquo;{searchQuery}&rdquo;.
                    </div>
                  ) : (
                    <div className="max-h-96 overflow-y-auto divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                      {searchResults.contacts.length > 0 && (
                        <div className="p-2">
                          <p className="px-2 py-1 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">Contacts</p>
                          {searchResults.contacts.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => {
                                onJumpToContact(c.id);
                                setSearchOpen(false);
                                setSearchQuery('');
                              }}
                              className="w-full text-left px-2 py-1.5 rounded hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <span className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                                {c.firstName} {c.lastName}
                              </span>
                              <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">
                                {c.companyName || c.lifecycleStage}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}

                      {searchResults.companies.length > 0 && (
                        <div className="p-2">
                          <p className="px-2 py-1 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">Companies</p>
                          {searchResults.companies.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => {
                                onJumpToCompany(c.id);
                                setSearchOpen(false);
                                setSearchQuery('');
                              }}
                              className="w-full text-left px-2 py-1.5 rounded hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <span className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                                {c.name}
                              </span>
                              <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">{c.industry}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {searchResults.deals.length > 0 && (
                        <div className="p-2">
                          <p className="px-2 py-1 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">Deals</p>
                          {searchResults.deals.map((d) => (
                            <button
                              key={d.id}
                              type="button"
                              onClick={() => {
                                onJumpToDeal(d.id);
                                setSearchOpen(false);
                                setSearchQuery('');
                              }}
                              className="w-full text-left px-2 py-1.5 rounded hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <span className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                                {d.title}
                              </span>
                              <span className="text-xs font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
                                {formatCurrency(d.value, d.currencyCode || currency)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

        {!isPlanLocked && onToggleCallDock && (
          <button
            type="button"
            data-testid="topbar-call-dock-toggle"
            onClick={onToggleCallDock}
            aria-expanded={callDockOpen}
            aria-label={callDockOpen ? 'Hide Live Call Log' : 'Open Live Call Log'}
            title={callDockOpen ? 'Hide Live Call Log' : 'Live Call Log — Quick call timer & notes'}
            className={`h-7 w-7 min-[375px]:h-8 min-[375px]:w-8 sm:h-9 sm:w-auto sm:px-2 2xl:px-2.5 border text-xs font-medium rounded-md inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              callDockOpen
                ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300'
                : 'bg-light-surface-container-low dark:bg-[#161F30] border-light-outline-variant dark:border-[#1E293B] hover:bg-light-surface-container-lowest dark:hover:bg-slate-800 text-light-on-surface-variant dark:text-slate-200'
            }`}
          >
            <Phone className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="hidden 2xl:inline">Call Log</span>
          </button>
        )}

        {onToggleTheme && (
          <button
            type="button"
            data-testid="topbar-theme-toggle"
            onClick={onToggleTheme}
            title={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            aria-label={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className="h-7 w-7 min-[375px]:h-8 min-[375px]:w-8 sm:h-9 sm:w-9 flex items-center justify-center bg-light-surface-container-low dark:bg-[#161F30] border border-light-outline-variant dark:border-[#1E293B] hover:bg-light-surface-container-lowest dark:hover:bg-slate-800 text-light-on-surface-variant dark:text-slate-200 rounded-md shrink-0 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            {isDarkMode ? (
              <Sun className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-amber-400 shrink-0" />
            ) : (
              <Moon className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-slate-700 shrink-0" />
            )}
          </button>
        )}

        {isAuthenticated && (
          <div className="hidden xl:flex items-center shrink-0">
            {!storageConnected || storageProvider === 'none' || syncStatus === 'local-only' ? (
              syncStatus === 'offline-queued' ? (
                <button
                  type="button"
                  data-testid="topbar-sync-status"
                  data-unsynced={hasUnsyncedChanges ? 'true' : 'false'}
                  onClick={onReconnectStorage}
                  title="Offline — changes are stored on this device until you reconnect."
                  className="h-9 px-2 2xl:px-2.5 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-200/70 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <CloudOff className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                  <span className="hidden 2xl:inline">Offline · Local</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="topbar-sync-status"
                  data-unsynced={hasUnsyncedChanges ? 'true' : 'false'}
                  onClick={onReconnectStorage}
                  title="Stored on this device only — connect Google Drive, OneDrive, Dropbox, or Local Folder in Settings to save and synchronize your CRM data."
                  className="h-9 px-2 2xl:px-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/50 text-amber-900 dark:text-amber-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <HardDrive className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                  <span className="hidden 2xl:inline">Local only</span>
                </button>
              )
            ) : syncStatus === 'needs-reconnect' ||
              syncStatus === 'error' ||
              syncStatus === 'conflict' ||
              syncStatus === 'read-only' ||
              syncStatus === 'quota-exceeded' ? (
              <button
                type="button"
                data-testid="topbar-sync-reconnect"
                data-unsynced={hasUnsyncedChanges ? 'true' : 'false'}
                onClick={onReconnectStorage}
                title={
                  syncStatus === 'conflict'
                    ? 'Storage sync conflict detected — open Storage Settings or retry sync.'
                    : syncStatus === 'read-only'
                      ? 'Storage folder permission is read-only — grant write access.'
                      : syncStatus === 'quota-exceeded'
                        ? 'Your browser storage is running low — connect and sync storage before continuing.'
                        : hasUnsyncedChanges
                          ? 'Local changes on this device have not been synchronized yet. Keep this tab open and reconnect storage to finish saving.'
                          : `Reconnect ${
                              storageProvider === 'google-drive'
                                ? 'Google Drive'
                                : storageProvider === 'onedrive'
                                  ? 'OneDrive'
                                  : storageProvider === 'dropbox'
                                    ? 'Dropbox'
                                    : 'Folder'
                            }`
                }
                className="h-9 px-2 2xl:px-2.5 bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-900 dark:text-amber-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <CloudOff className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                <span className="hidden 2xl:inline">
                  {syncStatus === 'conflict'
                    ? 'Sync Conflict'
                    : syncStatus === 'read-only'
                      ? 'Read-Only Folder'
                      : syncStatus === 'quota-exceeded'
                        ? 'Storage Low'
                        : syncStatus === 'error'
                          ? 'Sync Retry'
                          : `Reconnect ${
                              storageProvider === 'google-drive'
                                ? 'Drive'
                                : storageProvider === 'onedrive'
                                  ? 'OneDrive'
                                  : storageProvider === 'dropbox'
                                    ? 'Dropbox'
                                    : 'Folder'
                            }`}
                </span>
              </button>
            ) : syncStatus === 'syncing' || (hasUnsyncedChanges && (!syncStatus || syncStatus === 'idle' || syncStatus === 'saved')) ? (
              <span
                data-testid="topbar-sync-status"
                data-unsynced={hasUnsyncedChanges ? 'true' : 'false'}
                title="Synchronizing local changes — keep this tab open until saved."
                className="h-9 px-2 2xl:px-2.5 bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
                <span className="hidden 2xl:inline">Syncing...</span>
              </span>
            ) : syncStatus === 'offline-queued' ? (
              <span
                data-testid="topbar-sync-status"
                data-unsynced={hasUnsyncedChanges ? 'true' : 'false'}
                title="Offline — changes are saved on this device and will synchronize automatically when internet returns."
                className="h-9 px-2 2xl:px-2.5 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <CloudOff className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                <span className="hidden 2xl:inline">Offline</span>
              </span>
            ) : (
              <span
                data-testid="topbar-sync-status"
                data-unsynced="false"
                title={
                  storageProvider === 'google-drive'
                    ? 'Saved to Google Drive'
                    : storageProvider === 'onedrive'
                      ? 'Saved to OneDrive'
                      : storageProvider === 'dropbox'
                        ? 'Saved to Dropbox'
                        : 'Saved to Local Folder'
                }
                className="h-9 px-2 2xl:px-2.5 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Cloud className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="hidden 2xl:inline">
                  {storageProvider === 'google-drive'
                    ? 'Drive Saved'
                    : storageProvider === 'onedrive'
                      ? 'OneDrive Saved'
                      : storageProvider === 'dropbox'
                        ? 'Dropbox Saved'
                        : 'Folder Saved'}
                </span>
              </span>
            )}
          </div>
        )}

        {billingSummary && (() => {
          const canNavigateOrUpgrade = !isAuthenticated || isCompanyAdmin || Boolean(onNavigateBilling);
          const isDemo = !isAuthenticated;
          let pillLabel = 'Pricing & Plans';
          let pillTone = 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200';

          if (!isDemo) {
            if (billingSummary.effectiveStatus === 'active') {
              if (billingSummary.inGracePeriod) {
                pillLabel = `${billingSummary.planName} · Grace ${billingSummary.graceDaysRemaining ?? 1}d`;
                pillTone = 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200';
              } else {
                pillLabel =
                  billingSummary.daysRemaining !== null
                    ? `${billingSummary.planName} · ${Math.max(0, billingSummary.daysRemaining)}d`
                    : `${billingSummary.planName} · Active`;
                pillTone =
                  billingSummary.daysRemaining !== null &&
                  billingSummary.daysRemaining <= 7
                    ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'
                    : 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200';
              }
            } else if (billingSummary.effectiveStatus === 'expired') {
              pillLabel = 'Pass Expired';
              pillTone = 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200';
            } else if (billingSummary.effectiveStatus === 'refunded') {
              pillLabel = 'Pass Refunded';
              pillTone = 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200';
            } else if (billingSummary.effectiveStatus === 'suspended') {
              pillLabel = 'Suspended';
              pillTone = 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200';
            } else {
              pillLabel = 'Pricing & Billing';
              pillTone = 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200';
            }
          }

          const handleBillingClick = onNavigateBilling || onOpenUpgradeModal;
          if (canNavigateOrUpgrade && handleBillingClick) {
            return (
              <button
                type="button"
                data-testid="topbar-plan-pill"
                onClick={handleBillingClick}
                title={
                  isDemo
                    ? 'View Pricing & Billing or sign up to activate a cloud workspace'
                    : `${pillLabel} — Open Pricing & Billing`
                }
                className={`h-8 sm:h-9 px-2 2xl:px-2.5 border text-xs font-medium rounded-lg hidden md:inline-flex items-center gap-1.5 transition-colors hover:brightness-95 whitespace-nowrap shrink-0 cursor-pointer ${pillTone}`}
              >
                <CreditCard className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden 2xl:inline max-w-[140px] truncate">{pillLabel}</span>
              </button>
            );
          }

          return (
            <span
              data-testid="topbar-plan-pill"
              title={`${pillLabel} (Company Admin manages billing & upgrades)`}
              className={`h-8 sm:h-9 px-2 2xl:px-2.5 border text-xs font-medium rounded-lg hidden md:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${pillTone}`}
            >
              <CreditCard className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden 2xl:inline max-w-[140px] truncate">{pillLabel}</span>
            </span>
          );
        })()}

        {!isPlanLocked && (
          <button
            type="button"
            data-testid="topbar-ai-copilot-button"
            onClick={() => onOpenAiCopilot()}
            className="h-7 w-7 min-[375px]:h-8 min-[375px]:w-8 sm:w-auto sm:h-9 sm:px-2 2xl:px-3 bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:border-blue-400 text-light-on-surface dark:text-dark-on-surface text-xs font-medium rounded-md inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            title="Veylo AI — Chat or extract CRM records from notes, audio & photos"
          >
            <Sparkles className="w-3.5 h-3.5 text-light-primary dark:text-dark-primary shrink-0" />
            <span className="hidden 2xl:inline">Veylo AI</span>
          </button>
        )}

        {onOpenAuth && isAuthenticated && needsEmailVerification && (
          <button
            type="button"
            onClick={() => onOpenAuth('login')}
            className="hidden sm:inline-flex h-8 sm:h-9 px-2 sm:px-3 text-xs font-medium rounded-md items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-amber-soft dark:bg-amber-dark-soft border border-light-outline-variant dark:border-dark-outline-variant text-amber-text dark:text-amber-dark-text hover:brightness-95"
          >
            <LogIn className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline">Verify Email</span>
          </button>
        )}

        {onOpenAuth && !isAuthenticated && (
          <div className="hidden sm:flex items-center gap-1 sm:gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => onOpenAuth('login')}
              className="h-8 sm:h-9 px-2 lg:px-2.5 text-xs font-medium rounded-md inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low"
            >
              <LogIn className="w-3.5 h-3.5 hidden 2xl:inline shrink-0" />
              <span>Sign In</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenAuth('signup')}
              className="h-8 sm:h-9 px-2.5 text-xs font-semibold rounded-md inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:brightness-110"
            >
              <span>Sign Up</span>
            </button>
          </div>
        )}

        {!isPlanLocked && (
          <div ref={menuRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-label="New Record"
              title="New Record"
              className="h-7 w-7 min-[375px]:h-8 min-[375px]:w-8 sm:w-auto sm:h-9 sm:px-2.5 2xl:px-3 bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary text-xs sm:text-sm font-medium rounded-md inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span className="hidden 2xl:inline">New Record</span>
              <ChevronDown className="hidden sm:inline w-3.5 h-3.5 opacity-80 shrink-0" />
            </button>

            {menuOpen && (
              <div className="absolute right-0 mt-1.5 w-48 bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md shadow-lg py-1.5 z-50">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onQuickCreate('deal');
                  }}
                  className="w-full text-left px-3.5 py-2 text-sm text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                >
                  New Deal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onQuickCreate('contact');
                  }}
                  className="w-full text-left px-3.5 py-2 text-sm text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                >
                  New Contact
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onQuickCreate('company');
                  }}
                  className="w-full text-left px-3.5 py-2 text-sm text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                >
                  New Company
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onQuickCreate('activity');
                  }}
                  className="w-full text-left px-3.5 py-2 text-sm text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                >
                  {interfaceMode === 'simple' ? 'New Task' : 'Log Activity / Task'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
};
