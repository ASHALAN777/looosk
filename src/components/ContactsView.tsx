import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Download,
  GitMerge,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AiJobError,
  AiJobStatusResponse,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import {
  csvMatrixToFile,
  persistFileToByosBeforeSuccess,
} from '../lib/byosUniversalPersistence';
import { usePerformanceMonitor } from '../hooks/usePerformanceMonitor';
import { AccessibleDialog } from './AccessibleDialog';
import { AiProgressPanel } from './AiProgressPanel';
import { SectionHeader } from './SectionHeader';
import { UserAccessContext, getRecordAccessLevel } from '../lib/rbac';
import {
  Company,
  Contact,
  CustomFieldDefinition,
  InterfaceMode,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  LifecycleStage,
  SavedCustomView,
  TeamMember,
} from '../types/crm';
import {
  downloadCSV,
  formatShortDate,
  generateRecordId,
  getInitials,
  todayISO,
} from '../utils/formatters';
import type { DuplicateGroup } from './ContactsDedupeModal';
import { LeadScoreBreakdownCard, LeadScoreCompactBadge } from './LeadScorePanel';
import { resolveContactLeadScoreDisplay } from '../lib/leadScoring';
import { SelectedRecord } from './RecordDetailDrawer';
import { SavedViewsBar } from './SavedViewsBar';
import { VirtualizedTable } from './VirtualizedTable';
import { lazyWithRetry } from '../utils/lazyWithRetry';

const ContactsCsvModal = lazyWithRetry(() =>
  import('./ContactsCsvModal').then((m) => ({ default: m.ContactsCsvModal }))
);
const ContactsDedupeModal = lazyWithRetry(() =>
  import('./ContactsDedupeModal').then((m) => ({ default: m.ContactsDedupeModal }))
);

interface ContactsViewProps {
  contacts: Contact[];
  companies?: Company[];
  customFields?: CustomFieldDefinition[];
  savedViews?: SavedCustomView[];
  teamMembers?: TeamMember[];
  currentUid?: string;
  accessContext?: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  pageLimit?: number;
  interfaceMode?: InterfaceMode;
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNewContact: () => void;
  canCreateLeads?: boolean;
  canCreateContacts?: boolean;
  canExportReports?: boolean;
}

type LifecycleFilter = 'All' | 'Leads' | 'Qualified' | 'Opportunity' | 'Customer';

function normalizeEmail(val: string): string {
  return val.trim().toLowerCase();
}

function phoneKey(val: string): string {
  const digits = val.replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

function isPlaceholderEmail(email: string): boolean {
  const norm = normalizeEmail(email);
  return (
    !norm ||
    norm === 'pending@example.com' ||
    norm === 'unknown@example.com' ||
    norm === 'lead@example.com' ||
    norm === 'contact@example.com'
  );
}

export const ContactsView: React.FC<ContactsViewProps> = ({
  contacts,
  companies = [],
  customFields,
  savedViews = [],
  teamMembers = [],
  currentUid,
  accessContext,
  staffVisibilityMode,
  pageLimit = 200,
  interfaceMode = 'complete',
  actions,
  onSelectRecord,
  onNewContact,
  canCreateLeads = true,
  canCreateContacts = true,
  canExportReports = true,
}) => {
  usePerformanceMonitor('ContactsView');
  const canCreateAnyContact = canCreateLeads || canCreateContacts;
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [segment, setSegment] = useState<LifecycleFilter>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [debouncedQuery, setDebouncedQuery] = useState('');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkStageDraft, setBulkStageDraft] = useState<LifecycleStage>('Lead');
  const [bulkOwnerDraft, setBulkOwnerDraft] = useState('');
  const [bulkTagDraft, setBulkTagDraft] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkTrashOpen, setConfirmBulkTrashOpen] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [dedupeOpen, setDedupeOpen] = useState(false);
  const [scoreInspectContactId, setScoreInspectContactId] = useState<string | null>(null);
  const [scoreRecalculating, setScoreRecalculating] = useState(false);
  const [qualifyTarget, setQualifyTarget] = useState<Contact | null>(null);
  const [qualifyLoading, setQualifyLoading] = useState(false);
  const [qualifyError, setQualifyError] = useState<string | null>(null);
  const [qualifyProgress, setQualifyProgress] = useState<AiJobStatusResponse | null>(null);
  const [qualifyDraft, setQualifyDraft] = useState<{
    score: number;
    tier: 'Hot' | 'Warm' | 'Nurture';
    rationale: string;
    recommendedNextStep: string;
    missingDetails: string[];
  } | null>(null);

  const handleQualifyLead = async (contact: Contact) => {
    setQualifyTarget(contact);
    setQualifyLoading(true);
    setQualifyError(null);
    setQualifyDraft(null);
    setQualifyProgress(null);
    try {
      const outcome = await submitAndPollAiJob<{
        score: number;
        tier: 'Hot' | 'Warm' | 'Nurture';
        rationale: string;
        recommendedNextStep: string;
        missingDetails: string[];
      }>({
        endpoint: '/api/ai/lead-qualification',
        body: {
          lead: {
            name: `${contact.firstName} ${contact.lastName}`.trim(),
            email: contact.email,
            jobTitle: contact.jobTitle,
            companyName: contact.companyName,
            lifecycleStage: contact.lifecycleStage,
            leadStatus: contact.leadStatus,
            source: contact.source,
            notes: contact.notes,
          },
        },
        onProgress: (st) => setQualifyProgress(st),
      });
      setQualifyProgress(null);
      setQualifyDraft(outcome.result);
    } catch (err) {
      if (err instanceof AiJobError) {
        setQualifyError(err.message);
        if (err.job) setQualifyProgress(err.job);
      } else {
        setQualifyError(err instanceof Error ? err.message : 'Unable to qualify lead.');
      }
    } finally {
      setQualifyLoading(false);
    }
  };

  const [editingCell, setEditingCell] = useState<{
    id: string;
    field: 'email' | 'phone' | 'jobTitle';
  } | null>(null);
  const [editDraft, setEditDraft] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(contacts.map((c) => c.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [contacts]);

  const ownerSuggestions = useMemo(() => {
    const set = new Set<string>();
    teamMembers.forEach((m) => {
      if (m.name?.trim()) set.add(m.name.trim());
    });
    contacts.forEach((c) => {
      if (c.ownerName?.trim()) set.add(c.ownerName.trim());
    });
    return Array.from(set).sort();
  }, [teamMembers, contacts]);

  const inlineEditCommittedRef = useRef<string | null>(null);
  const qualifySavingRef = useRef(false);

  const startInlineEdit = (
    e: React.MouseEvent,
    id: string,
    field: 'email' | 'phone' | 'jobTitle',
    currentValue: string
  ) => {
    e.stopPropagation();
    inlineEditCommittedRef.current = null;
    setEditingCell({ id, field });
    setEditDraft(currentValue);
  };

  const commitInlineEdit = async (contact: Contact) => {
    if (!editingCell || editingCell.id !== contact.id) return;
    const cellKey = `${editingCell.id}:${editingCell.field}`;
    if (inlineEditCommittedRef.current === cellKey) return;
    inlineEditCommittedRef.current = cellKey;
    const { field } = editingCell;
    const trimmed = editDraft.trim();
    setEditingCell(null);
    if (field === 'email') {
      if (trimmed.length < 3 || !trimmed.includes('@') || trimmed === contact.email) return;
      await actions.updateContact(contact.id, { email: trimmed });
    } else if (field === 'phone') {
      if (trimmed === contact.phone) return;
      await actions.updateContact(contact.id, { phone: trimmed });
    } else if (field === 'jobTitle') {
      if (trimmed === contact.jobTitle) return;
      await actions.updateContact(contact.id, { jobTitle: trimmed });
    }
  };

  const duplicateGroups = useMemo<DuplicateGroup[]>(() => {
    const parent = new Map<string, string>();
    const reasonByPair = new Map<string, string>();
    contacts.forEach((c) => parent.set(c.id, c.id));

    const find = (id: string): string => {
      let cur = id;
      while (parent.get(cur) !== cur) {
        cur = parent.get(cur) || cur;
      }
      return cur;
    };
    const union = (a: string, b: string, reason: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        parent.set(rb, ra);
        reasonByPair.set(ra, reasonByPair.get(ra) || reason);
      }
    };

    const byEmail = new Map<string, string>();
    const byPhone = new Map<string, string>();
    const byName = new Map<string, string>();

    for (const c of contacts) {
      if (!isPlaceholderEmail(c.email)) {
        const em = normalizeEmail(c.email);
        const prev = byEmail.get(em);
        if (prev) union(prev, c.id, `Matching email (${em})`);
        else byEmail.set(em, c.id);
      }
      const pk = phoneKey(c.phone);
      if (pk) {
        const prev = byPhone.get(pk);
        if (prev) union(prev, c.id, 'Matching phone number');
        else byPhone.set(pk, c.id);
      }
      const full = `${c.firstName} ${c.lastName}`.trim().toLowerCase();
      if (full && full !== 'unknown contact' && full !== 'new lead') {
        const prev = byName.get(full);
        if (prev) union(prev, c.id, `Same full name (${c.firstName} ${c.lastName})`);
        else byName.set(full, c.id);
      }
    }

    const groupsMap = new Map<string, Contact[]>();
    for (const c of contacts) {
      const root = find(c.id);
      const arr = groupsMap.get(root) || [];
      arr.push(c);
      groupsMap.set(root, arr);
    }

    const result: DuplicateGroup[] = [];
    groupsMap.forEach((items, root) => {
      if (items.length > 1) {
        result.push({
          key: root,
          reason: reasonByPair.get(root) || 'Matching contact details',
          items,
        });
      }
    });
    return result;
  }, [contacts]);

  const filtered = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    const tf = tagFilter.trim().toLowerCase();
    return contacts.filter((c) => {
      if (interfaceMode === 'complete') {
        if (segment === 'Leads' && c.lifecycleStage !== 'Lead' && c.lifecycleStage !== 'Subscriber') {
          return false;
        }
        if (segment === 'Qualified' && c.lifecycleStage !== 'MQL' && c.lifecycleStage !== 'SQL') {
          return false;
        }
        if (segment === 'Opportunity' && c.lifecycleStage !== 'Opportunity') return false;
        if (segment === 'Customer' && c.lifecycleStage !== 'Customer') return false;
      }
      if (tf && !c.tags.some((t) => t.toLowerCase() === tf)) {
        return false;
      }
      if (
        q &&
        !`${c.firstName} ${c.lastName} ${c.email} ${c.phone} ${c.companyName} ${c.jobTitle} ${c.tags.join(' ')}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [contacts, segment, debouncedQuery, tagFilter, interfaceMode]);

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((c) => selectedIds.has(c.id));

  const toggleSelectAll = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((c) => c.id)));
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectSavedView = (view: SavedCustomView | null) => {
    if (!view) {
      setActiveViewId(null);
      setSegment('All');
      setSearchQuery('');
      setTagFilter('');
      setSelectedIds(new Set());
      return;
    }
    setActiveViewId(view.id);
    setSegment((view.stageFilter as LifecycleFilter) || 'All');
    setSearchQuery(view.searchQuery || '');
    setTagFilter(view.tagFilter || '');
    setSelectedIds(new Set());
  };

  const handleSaveView = async (name: string) => {
    const newView: SavedCustomView = {
      id: generateRecordId('view'),
      entity: 'contacts',
      name,
      searchQuery,
      stageFilter: segment,
      tagFilter: tagFilter.trim() || undefined,
      pinned: true,
    };
    const nextViews = [
      ...savedViews.filter(
        (v) => !(v.entity === 'contacts' && v.name.toLowerCase() === name.toLowerCase())
      ),
      newView,
    ];
    await actions.updateSavedViews(nextViews);
    setActiveViewId(newView.id);
  };

  const handleDeleteView = async (id: string) => {
    const nextViews = savedViews.filter((v) => v.id !== id);
    await actions.updateSavedViews(nextViews);
    if (activeViewId === id) {
      setActiveViewId(null);
    }
  };

  const handleExportCSV = async () => {
    if (!canExportReports) {
      setActionNotice('Your assigned role does not allow exporting reports or CSVs.');
      return;
    }
    const authorized = await actions.authorizeReportExport().catch(() => false);
    if (!authorized) {
      setActionNotice('Your assigned role does not allow exporting reports or CSVs.');
      return;
    }
    setActionNotice(null);
    const filename = `veylo-contacts-${todayISO()}.csv`;
    const headers = [
      'First Name',
      'Last Name',
      'Email',
      'Phone',
      'Job Title',
      'Company',
      'Lifecycle Stage',
      'Lead Status',
      'Lead Score',
      'Source',
      'Last Contacted',
    ];
    const rows = filtered.map((c) => {
      const scoreDisplay = resolveContactLeadScoreDisplay(c);
      return [
        c.firstName,
        c.lastName,
        c.email,
        c.phone,
        c.jobTitle,
        c.companyName,
        c.lifecycleStage,
        c.leadStatus,
        scoreDisplay.mode === 'insufficient_data'
          ? 'Not enough data'
          : `${scoreDisplay.totalScore} (${scoreDisplay.classification})`,
        c.source,
        c.lastContactedAt,
      ];
    });
    downloadCSV(filename, headers, rows);
    void persistFileToByosBeforeSuccess({
      file: csvMatrixToFile(filename, headers, rows),
      sourceCategory: 'generated_export',
      uploadAttachment: actions.uploadAttachment,
    });

    void actions.recordAuditLog({
      action: 'CONTACTS_EXPORTED',
      entityType: 'contact',
      entityId: 'contacts_csv',
      entityName: `${filtered.length} Contacts CSV Export`,
      metadata: {
        count: filtered.length,
        segment: segment || 'All',
        hasSearchQuery: Boolean(debouncedQuery.trim()),
      },
    });
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        flushTop
        icon={Users}
        title="Contacts"
        subtitle="Manage leads, prospects, and customer relationships in one searchable directory"
        titleMeta={
          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            · {filtered.length} {filtered.length === 1 ? 'contact' : 'contacts'}
          </span>
        }
      />
      <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-3 sm:p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        {interfaceMode === 'complete' ? (
          <div className="flex flex-wrap items-center gap-1 p-0.5 sm:p-1 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md self-start">
            {(
              [
                { id: 'All', label: 'All Contacts' },
                { id: 'Leads', label: 'Leads' },
                { id: 'Qualified', label: 'MQL / SQL' },
                { id: 'Opportunity', label: 'Opportunities' },
                { id: 'Customer', label: 'Customers' },
              ] as { id: LifecycleFilter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSegment(tab.id);
                  setActiveViewId(null);
                }}
                className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  segment === tab.id
                    ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface shadow-xs border border-light-outline-variant dark:border-dark-outline-variant'
                    : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums">
            {filtered.length} {filtered.length === 1 ? 'person' : 'people'}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search className="w-4 h-4 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, email, company..."
              className="h-8 sm:h-9 pl-8 pr-3 text-xs sm:text-sm bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60 dark:placeholder:text-dark-on-surface-variant/60 focus:outline-none focus:bg-light-surface-container-lowest dark:focus:bg-dark-surface-container-lowest focus:border-blue-500 w-full sm:w-56"
            />
          </div>

          <button
            type="button"
            disabled={!canCreateAnyContact}
            title={!canCreateAnyContact ? 'Permission required: Create Leads or Create Contacts' : undefined}
            onClick={() => {
              if (!canCreateAnyContact) {
                setActionNotice('Your assigned role does not allow creating leads or contacts.');
                return;
              }
              setActionNotice(null);
              setImportOpen(true);
            }}
            data-testid="contacts-open-csv-import"
            className="h-8 sm:h-9 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Smart Import CSV</span>
          </button>

          {interfaceMode === 'complete' && (
            <button
              type="button"
              disabled={!canExportReports}
              title={!canExportReports ? 'Permission required: Export Reports' : undefined}
              onClick={() => void handleExportCSV()}
              className="h-8 sm:h-9 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          )}

          <button
            type="button"
            disabled={!canCreateAnyContact}
            title={!canCreateAnyContact ? 'Permission required: Create Leads or Create Contacts' : undefined}
            onClick={() => {
              if (!canCreateAnyContact) {
                setActionNotice('Your assigned role does not allow creating leads or contacts.');
                return;
              }
              setActionNotice(null);
              onNewContact();
            }}
            className="h-8 sm:h-9 px-3.5 bg-light-primary dark:bg-dark-primary hover:brightness-110 text-light-on-primary dark:text-dark-on-primary text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
            <span>Add Contact</span>
          </button>
        </div>
      </div>

      {actionNotice && (
        <div
          role="alert"
          className="px-4 py-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-2"
        >
          <span>{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="underline font-medium cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {duplicateGroups.length > 0 && (
        <div className="bg-amber-50/70 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
            <div className="text-xs text-amber-900 dark:text-amber-200">
              <span className="font-semibold">
                Duplicate Radar found {duplicateGroups.length}{' '}
                {duplicateGroups.length === 1 ? 'duplicate cluster' : 'duplicate clusters'}
              </span>{' '}
              sharing an email, phone number, or full name. Merge them cleanly without losing linked deals or tasks.
            </div>
          </div>
          <button
            type="button"
            onClick={() => setDedupeOpen(true)}
            className="px-3 py-1.5 text-xs font-medium text-amber-900 dark:text-amber-200 bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700/70 hover:bg-amber-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer"
          >
            <GitMerge className="w-3.5 h-3.5" />
            <span>Review &amp; Merge ({duplicateGroups.length})</span>
          </button>
        </div>
      )}

      <SavedViewsBar
        entity="contacts"
        savedViews={savedViews}
        activeViewId={activeViewId}
        hasActiveFilters={
          segment !== 'All' || Boolean(searchQuery.trim()) || Boolean(tagFilter.trim())
        }
        onSelectView={handleSelectSavedView}
        onSaveView={handleSaveView}
        onDeleteView={handleDeleteView}
      />

      {tagFilter.trim() && (
        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 px-1">
          <span>
            Tag filter: <strong className="text-slate-900 dark:text-slate-100">#{tagFilter}</strong>
          </span>
          <button
            type="button"
            onClick={() => setTagFilter('')}
            className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-0.5 cursor-pointer"
          >
            <X className="w-3 h-3" />
            Clear
          </button>
        </div>
      )}

      {selectedIds.size > 0 && (
        <div
          data-testid="contacts-bulk-action-bar"
          className="bg-blue-50/90 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3">
            <span className="text-xs font-semibold text-blue-900 dark:text-blue-200 font-mono tabular-nums">
              {selectedIds.size} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-blue-700 dark:text-blue-300 hover:underline cursor-pointer"
            >
              Clear
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <select
                value={bulkStageDraft}
                onChange={(e) => setBulkStageDraft(e.target.value as LifecycleStage)}
                aria-label="Bulk lifecycle stage"
                className="h-8 px-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-blue-200 dark:border-slate-700 rounded-md"
              >
                {LIFECYCLE_STAGES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateContacts(Array.from(selectedIds), {
                      lifecycleStage: bulkStageDraft,
                    });
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-2.5 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
              >
                Apply Stage
              </button>
            </div>

            <div className="flex items-center gap-1">
              <input
                type="text"
                list="contacts-bulk-owners"
                value={bulkOwnerDraft}
                onChange={(e) => setBulkOwnerDraft(e.target.value)}
                placeholder="Assign owner..."
                aria-label="Bulk assign owner"
                className="h-8 px-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-blue-200 dark:border-slate-700 rounded-md w-32"
              />
              <datalist id="contacts-bulk-owners">
                {ownerSuggestions.map((owner) => (
                  <option key={owner} value={owner} />
                ))}
              </datalist>
              <button
                type="button"
                disabled={bulkBusy || !bulkOwnerDraft.trim()}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateContacts(Array.from(selectedIds), {
                      ownerName: bulkOwnerDraft.trim(),
                    });
                    setBulkOwnerDraft('');
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-2.5 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
              >
                Assign
              </button>
            </div>

            <div className="flex items-center gap-1">
              <input
                type="text"
                value={bulkTagDraft}
                onChange={(e) => setBulkTagDraft(e.target.value)}
                placeholder="Add tag..."
                aria-label="Bulk add tag"
                maxLength={40}
                className="h-8 px-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-blue-200 dark:border-slate-700 rounded-md w-28"
              />
              <button
                type="button"
                disabled={bulkBusy || !bulkTagDraft.trim()}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateContacts(Array.from(selectedIds), {
                      addTag: bulkTagDraft.trim(),
                    });
                    setBulkTagDraft('');
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-2.5 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
              >
                Add Tag
              </button>
            </div>

            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setConfirmBulkTrashOpen(true)}
              className="h-8 px-3 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Move to Trash</span>
            </button>
          </div>
        </div>
      )}

      <div className="bg-light-surface-container-lowest dark:bg-[#0F1623] border border-light-outline-variant dark:border-[#1E293B] rounded-lg overflow-hidden">
        <VirtualizedTable
          items={filtered}
          getRowKey={(c) => c.id}
          estimateSize={44}
          colSpan={interfaceMode === 'simple' ? 6 : 8}
          resetScrollKey={`${segment}:${debouncedQuery}:${tagFilter}:${interfaceMode}`}
          dataTestId="contacts-virtualized-table"
          header={
            <tr className="bg-light-surface-container-low dark:bg-[#0F1623] border-b border-light-outline-variant dark:border-[#1E293B] text-xs font-label text-light-on-surface-variant dark:text-[#94A3B8]">
              <th className="py-2.5 px-3 w-10">
                <input
                  type="checkbox"
                  checked={allFilteredSelected}
                  onChange={toggleSelectAll}
                  aria-label="Select all contacts"
                  className="w-4 h-4 rounded-sm border-light-outline dark:border-dark-outline text-light-primary dark:text-dark-primary focus:ring-1 focus:ring-blue-500 cursor-pointer"
                />
              </th>
              <th className="py-2.5 px-4 font-medium">Contact</th>
              <th className="py-2.5 px-4 font-medium">Company &amp; Role</th>
              {interfaceMode === 'simple' ? (
                <>
                  <th className="py-2.5 px-4 font-medium">Phone</th>
                  <th className="py-2.5 px-4 font-medium">Stage</th>
                  <th className="py-2.5 px-4 font-medium">Last Contacted</th>
                </>
              ) : (
                <>
                  <th className="py-2.5 px-4 font-medium">Lifecycle</th>
                  <th className="py-2.5 px-4 font-medium">Lead Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Score</th>
                  <th className="py-2.5 px-4 font-medium">Source</th>
                  <th className="py-2.5 px-4 font-medium">Last Contacted</th>
                </>
              )}
            </tr>
          }
          emptyState={
            <>
              <p className="text-sm font-medium text-slate-900 dark:text-[#F8FAFC]">No contacts found</p>
              <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-1">
                Add your first lead or import an existing CSV list.
              </p>
              <button
                type="button"
                disabled={!canCreateAnyContact}
                title={!canCreateAnyContact ? 'Permission required: Create Leads or Create Contacts' : undefined}
                onClick={() => canCreateAnyContact && onNewContact()}
                className="mt-3 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer studio-press disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Add Contact
              </button>
            </>
          }
          renderRow={(c) => (
            <tr
              onClick={() => onSelectRecord({ kind: 'contact', id: c.id })}
              className={`h-11 hover:bg-slate-50/80 dark:hover:bg-[#161F30]/70 cursor-pointer transition-colors ${
                selectedIds.has(c.id) ? 'bg-blue-50/40 dark:bg-blue-950/30' : ''
              }`}
            >
              <td className="py-2.5 px-3 w-10" onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={selectedIds.has(c.id)}
                  onChange={() => toggleSelectRow(c.id)}
                  aria-label={`Select ${c.firstName} ${c.lastName}`}
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
              </td>
              <td className="py-2.5 px-4">
                <div className="flex items-center gap-2.5">
                  <div className="w-7 h-7 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-xs font-semibold text-slate-700 dark:text-slate-200 shrink-0">
                    {getInitials(`${c.firstName} ${c.lastName}`)}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <p className="font-medium text-slate-900 dark:text-[#F8FAFC] truncate">
                        {c.firstName} {c.lastName}
                      </p>
                      {c.ownerName && (
                        <span
                          title={`Owner: ${c.ownerName}`}
                          data-testid={`contact-owner-badge-${c.id}`}
                          className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                        >
                          {currentUid && c.ownerId === currentUid ? 'Owner: You' : c.ownerName}
                        </span>
                      )}
                      {Array.isArray(c.collaborators) && c.collaborators.length > 0 && (
                        <span
                          title={c.collaborators
                            .map((co) => `${co.displayName || co.email} (${co.permission === 'view' ? 'View only' : 'Can edit'})`)
                            .join(', ')}
                          data-testid={`contact-shared-badge-${c.id}`}
                          className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800"
                        >
                          +{c.collaborators.length} shared
                        </span>
                      )}
                      {accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view' && (
                        <span
                          data-testid={`contact-viewonly-badge-${c.id}`}
                          className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium rounded bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800"
                        >
                          View only
                        </span>
                      )}
                    </div>
                    {editingCell?.id === c.id && editingCell.field === 'email' ? (
                      <input
                        type="email"
                        autoFocus
                        value={editDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={() => commitInlineEdit(c)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitInlineEdit(c);
                          if (e.key === 'Escape') setEditingCell(null);
                        }}
                        className="mt-0.5 h-6 px-1.5 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-blue-500 rounded w-48 focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                        onClick={(e) => {
                          if (accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view') return;
                          startInlineEdit(e, c.id, 'email', c.email);
                        }}
                        title={
                          accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view'
                            ? 'View-only access'
                            : 'Click to edit email inline'
                        }
                        className="text-xs text-slate-500 dark:text-[#94A3B8] hover:text-blue-700 dark:hover:text-[#3B82F6] hover:underline truncate block text-left cursor-text disabled:cursor-default disabled:hover:no-underline"
                      >
                        {c.email}
                      </button>
                    )}
                  </div>
                </div>
              </td>
              <td className="py-2.5 px-4">
                <p className="text-slate-900 dark:text-[#F8FAFC] truncate max-w-[200px]">
                  {c.companyName || '—'}
                </p>
                {editingCell?.id === c.id && editingCell.field === 'jobTitle' ? (
                  <input
                    type="text"
                    autoFocus
                    value={editDraft}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onBlur={() => commitInlineEdit(c)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitInlineEdit(c);
                      if (e.key === 'Escape') setEditingCell(null);
                    }}
                    className="mt-0.5 h-6 px-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-blue-500 rounded w-40 focus:outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                    onClick={(e) => {
                      if (accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view') return;
                      startInlineEdit(e, c.id, 'jobTitle', c.jobTitle);
                    }}
                    title={
                      accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view'
                        ? 'View-only access'
                        : 'Click to edit title inline'
                    }
                    className="text-xs text-slate-500 dark:text-slate-400 hover:text-blue-700 dark:hover:text-blue-400 hover:underline truncate max-w-[200px] block text-left cursor-text disabled:cursor-default disabled:hover:no-underline"
                  >
                    {c.jobTitle || 'Add title...'}
                  </button>
                )}
              </td>
              {interfaceMode === 'simple' ? (
                <>
                  <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    {editingCell?.id === c.id && editingCell.field === 'phone' ? (
                      <input
                        type="text"
                        autoFocus
                        value={editDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={() => commitInlineEdit(c)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitInlineEdit(c);
                          if (e.key === 'Escape') setEditingCell(null);
                        }}
                        className="h-7 px-2 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-blue-500 rounded w-36 focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                        onClick={(e) => {
                          if (accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view') return;
                          startInlineEdit(e, c.id, 'phone', c.phone);
                        }}
                        title={
                          accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view'
                            ? 'View-only access'
                            : 'Click to edit phone inline'
                        }
                        className="hover:text-blue-700 dark:hover:text-blue-400 hover:underline cursor-text disabled:cursor-default disabled:hover:no-underline"
                      >
                        {c.phone || 'Add phone...'}
                      </button>
                    )}
                  </td>
                  <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                    <select
                      value={c.lifecycleStage}
                      disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                      onChange={(e) =>
                        actions.updateContact(c.id, {
                          lifecycleStage: e.target.value as LifecycleStage,
                        })
                      }
                      aria-label={`Stage for ${c.firstName}`}
                      className="h-7 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-blue-600 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {LIFECYCLE_STAGES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {formatShortDate(c.lastContactedAt)}
                  </td>
                </>
              ) : (
                <>
                  <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                    <select
                      value={c.lifecycleStage}
                      disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                      onChange={(e) =>
                        actions.updateContact(c.id, {
                          lifecycleStage: e.target.value as LifecycleStage,
                        })
                      }
                      aria-label={`Lifecycle stage for ${c.firstName}`}
                      title={
                        accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view'
                          ? 'View-only access'
                          : undefined
                      }
                      className="h-7 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-blue-600 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {LIFECYCLE_STAGES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                    <select
                      value={c.leadStatus}
                      disabled={Boolean(accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view')}
                      onChange={(e) =>
                        actions.updateContact(c.id, {
                          leadStatus: e.target.value as Contact['leadStatus'],
                        })
                      }
                      aria-label={`Lead status for ${c.firstName}`}
                      title={
                        accessContext && getRecordAccessLevel(accessContext, c, staffVisibilityMode) === 'view'
                          ? 'View-only access'
                          : undefined
                      }
                      className="h-7 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-100 focus:outline-none focus:border-blue-600 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {LEAD_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      <LeadScoreCompactBadge
                        contact={c}
                        onInspect={(e) => {
                          e.stopPropagation();
                          setScoreInspectContactId(c.id);
                        }}
                      />
                      <button
                        type="button"
                        title="Qualify with Veylo AI (1 credit)"
                        aria-label={`Qualify ${c.firstName} ${c.lastName} with Veylo AI`}
                        data-testid={`qualify-lead-btn-${c.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleQualifyLead(c);
                        }}
                        className="p-1 text-slate-400 hover:text-[#2563EB] dark:hover:text-[#3B82F6] rounded cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                  <td className="py-2.5 px-4 text-xs text-slate-600 dark:text-slate-300">{c.source}</td>
                  <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {formatShortDate(c.lastContactedAt)}
                  </td>
                </>
              )}
            </tr>
          )}
        />

        {(filtered.length > 0 || contacts.length >= pageLimit) && (
          <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
            <span className="font-mono tabular-nums">
              {filtered.length} {filtered.length === 1 ? 'contact' : 'contacts'} (virtualized viewport)
            </span>
            {contacts.length >= pageLimit && (
              <button
                type="button"
                onClick={() => actions.loadMoreCollection('contacts')}
                className="px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md font-medium text-blue-700 dark:text-blue-300 cursor-pointer"
              >
                Load next 200 from cloud
              </button>
            )}
          </div>
        )}
      </div>

      <Suspense fallback={null}>
        {importOpen && (
          <ContactsCsvModal
            contacts={contacts}
            companies={companies}
            customFields={customFields}
            actions={actions}
            onClose={() => setImportOpen(false)}
          />
        )}

        {dedupeOpen && (
          <ContactsDedupeModal
            duplicateGroups={duplicateGroups}
            actions={actions}
            onClose={() => setDedupeOpen(false)}
          />
        )}
      </Suspense>

      {confirmBulkTrashOpen && (
        <AccessibleDialog
          onClose={() => setConfirmBulkTrashOpen(false)}
          closeOnEscape={!bulkBusy}
          ariaLabel="Confirm move selected contacts to trash"
          panelClassName="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 dark:text-rose-400 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Move <span className="font-mono tabular-nums">{selectedIds.size}</span>{' '}
                {selectedIds.size === 1 ? 'Contact' : 'Contacts'} to Trash?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300">
              Selected contacts will be moved to the 30-day Recycle Bin in Settings, where they can
              be restored at any time before auto-purge.
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmBulkTrashOpen(false)}
                className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkMoveToTrash('contact', Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setConfirmBulkTrashOpen(false);
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                Move to Trash
              </button>
            </div>
        </AccessibleDialog>
      )}
      {qualifyTarget && (
        <AccessibleDialog
          onClose={() => setQualifyTarget(null)}
          ariaLabel="Veylo AI Lead Qualification"
          backdropClassName="bg-black/70"
          panelClassName="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] studio-modal p-5 space-y-3"
        >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
                <h3 className="text-sm font-semibold font-display">
                  Lead Qualification · {qualifyTarget.firstName} {qualifyTarget.lastName}
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close lead qualification dialog"
                onClick={() => setQualifyTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer rounded-[6px]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {qualifyProgress && (
              <AiProgressPanel status={qualifyProgress} taskLabel="Lead Qualification" compact />
            )}
            {qualifyError && (
              <p role="alert" className="text-xs text-[#E11D48] dark:text-[#FB7185]">{qualifyError}</p>
            )}
            {qualifyDraft && (
              <div className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] px-3 py-2">
                  <div>
                    <p className="text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                      AI Fit Assessment
                    </p>
                    <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {qualifyDraft.tier} Fit · Suggested alignment {qualifyDraft.score}/100
                    </p>
                  </div>
                  <span className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] font-semibold">
                    {qualifyDraft.tier}
                  </span>
                </div>
                <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                  Numeric Lead Score continues to be calculated deterministically from verified CRM data, qualification fields, deal progress, and activity freshness.
                </p>
                <p className="text-[#475569] dark:text-[#94A3B8] leading-relaxed">
                  {qualifyDraft.rationale}
                </p>
                <p>
                  <strong>Next Step:</strong> {qualifyDraft.recommendedNextStep}
                </p>
                {qualifyDraft.missingDetails?.length > 0 && (
                  <p className="text-[#475569] dark:text-[#94A3B8]">
                    <strong>Missing discovery info:</strong> {qualifyDraft.missingDetails.join(', ')}
                  </p>
                )}
                <div className="flex justify-end gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
                  <button
                    type="button"
                    onClick={() => setQualifyTarget(null)}
                    className="px-3 py-1.5 text-xs text-[#475569] dark:text-[#94A3B8] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={qualifyLoading}
                    onClick={async () => {
                      if (qualifySavingRef.current) return;
                      qualifySavingRef.current = true;
                      try {
                        const nextTags = Array.from(
                          new Set([
                            ...(qualifyTarget.tags || []),
                            qualifyDraft.tier === 'Hot' ? 'AI Hot Fit' : qualifyDraft.tier === 'Warm' ? 'AI Warm Fit' : 'AI Nurture Fit',
                          ])
                        );
                        await actions.updateContact(qualifyTarget.id, {
                          tags: nextTags,
                          notes: qualifyTarget.notes
                            ? `${qualifyTarget.notes}\n\n[Veylo AI Qualification · ${qualifyDraft.tier}]: ${qualifyDraft.rationale}`
                            : `[Veylo AI Qualification · ${qualifyDraft.tier}]: ${qualifyDraft.rationale}`,
                        });
                        setQualifyTarget(null);
                      } finally {
                        qualifySavingRef.current = false;
                      }
                    }}
                    className="px-3.5 py-1.5 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-medium cursor-pointer"
                  >
                    Save AI Note &amp; Recalculate
                  </button>
                </div>
              </div>
            )}
        </AccessibleDialog>
      )}

      {scoreInspectContactId && (() => {
        const inspectTarget = contacts.find((c) => c.id === scoreInspectContactId);
        if (!inspectTarget) return null;
        const viewOnly = Boolean(
          accessContext && getRecordAccessLevel(accessContext, inspectTarget, staffVisibilityMode) === 'view'
        );
        return (
          <AccessibleDialog
            onClose={() => setScoreInspectContactId(null)}
            ariaLabel={`Lead Score breakdown for ${inspectTarget.firstName} ${inspectTarget.lastName}`}
            backdropClassName="bg-black/70"
            panelClassName="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-xl studio-modal p-5 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold font-display truncate">
                  Lead Score · {inspectTarget.firstName} {inspectTarget.lastName}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  Rule-based score across completeness, engagement, qualification, deals &amp; freshness
                </p>
              </div>
              <button
                type="button"
                aria-label="Close lead score breakdown"
                onClick={() => setScoreInspectContactId(null)}
                className="p-1 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <LeadScoreBreakdownCard
              contact={inspectTarget}
              readOnly={viewOnly}
              recalculating={scoreRecalculating}
              onRecalculate={async () => {
                setScoreRecalculating(true);
                try {
                  await actions.recalculateContactLeadScore(inspectTarget.id);
                } finally {
                  setScoreRecalculating(false);
                }
              }}
            />
          </AccessibleDialog>
        );
      })()}
    </div>
  );
};
