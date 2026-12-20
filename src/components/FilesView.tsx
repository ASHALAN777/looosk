import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Eye,
  File,
  FileCode,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { AccessibleDialog } from './AccessibleDialog';
import {
  ATTACHMENT_FILE_INPUT_ACCEPT,
  SUPPORTED_ATTACHMENT_FORMAT_LABEL,
  isAttachmentPreviewable,
} from '../lib/byosAttachmentPolicy';
import {
  ByosConnectionState,
  formatFileSize,
  getProviderDisplayLabel,
} from '../lib/byosFiles';
import {
  getAllFileReferences,
  getSourceCategoryLabel,
} from '../lib/byosUniversalPersistence';
import type {
  AttachmentOrphanRecoveryRecord,
  Company,
  Contact,
  CrmFileLink,
  CrmFileLinkedEntityType,
  Deal,
  Quote,
  StorageProviderId,
} from '../types/crm';
import { formatShortDate } from '../utils/formatters';
import { FilePreviewModal } from './FilePreviewModal';
import { SelectedRecord } from './RecordDetailDrawer';

interface FilesViewProps {
  fileLinks: CrmFileLink[];
  activeStorageProvider: StorageProviderId;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  quotes?: Quote[];
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNavigateQuotes?: () => void;
  onNavigateSettings: () => void;
  byosConnectionState?: ByosConnectionState;
  attachmentOrphans?: AttachmentOrphanRecoveryRecord[];
  currentUid?: string;
  isCompanyAdmin?: boolean;
  readOnly?: boolean;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
}

type EntityFilter = 'all' | 'deal' | 'contact' | 'company' | 'quote' | 'invoice' | 'workspace';

function FileIcon({ mime, name }: { mime: string; name: string }) {
  const lower = name.toLowerCase();
  const cleanMime = String(mime || '').toLowerCase();
  if (cleanMime.startsWith('image/') || /\.(png|jpg|jpeg|webp)$/.test(lower)) {
    return <ImageIcon className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />;
  }
  if (
    lower.endsWith('.csv') ||
    lower.endsWith('.xls') ||
    lower.endsWith('.xlsx') ||
    cleanMime.includes('spreadsheet')
  ) {
    return <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  }
  if (cleanMime === 'application/json' || cleanMime === 'text/json' || lower.endsWith('.json')) {
    return <FileJson className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />;
  }
  if (cleanMime === 'text/markdown' || cleanMime === 'text/x-markdown' || lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return <FileCode className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />;
  }
  if (cleanMime === 'text/plain' || lower.endsWith('.txt')) {
    return <FileText className="w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0" />;
  }
  if (cleanMime === 'application/pdf' || lower.endsWith('.pdf')) {
    return <FileText className="w-4 h-4 text-red-600 dark:text-rose-400 shrink-0" />;
  }
  return <File className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />;
}

export const FilesView: React.FC<FilesViewProps> = ({
  fileLinks,
  activeStorageProvider,
  contacts,
  companies,
  deals,
  quotes = [],
  actions,
  onSelectRecord,
  onNavigateQuotes,
  onNavigateSettings,
  byosConnectionState,
  attachmentOrphans = [],
  currentUid = 'local',
  isCompanyAdmin = false,
  readOnly = false,
  isDemoMode = false,
  onRequireAuth,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [entityFilter, setEntityFilter] = useState<EntityFilter>('all');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadingName, setUploadingName] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<CrmFileLink | null>(null);
  const [pendingDelete, setPendingDelete] = useState<CrmFileLink | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyRecoveryId, setBusyRecoveryId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const effectiveConnection: ByosConnectionState = byosConnectionState || {
    mode: isDemoMode ? 'demo' : activeStorageProvider === 'none' ? 'disconnected' : 'cloud-direct',
    provider: isDemoMode ? 'demo-vault' : activeStorageProvider,
    label: isDemoMode ? 'Sample Demo Vault (In-Memory)' : getProviderDisplayLabel(activeStorageProvider),
    isSingleDevice: activeStorageProvider === 'local-folder',
    canUpload: isDemoMode || activeStorageProvider !== 'none',
  };

  const canUpload = !readOnly && effectiveConnection.canUpload;

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return fileLinks.filter((item) => {
      if (entityFilter !== 'all') {
        const type = item.linkedEntityType || 'workspace';
        if (type !== entityFilter) return false;
      }
      if (!q) return true;
      const hay = `${item.name} ${item.linkedEntityName || ''} ${item.uploadedByName || ''} ${item.provider}`.toLowerCase();
      return hay.includes(q);
    });
  }, [fileLinks, entityFilter, searchQuery]);

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    if (readOnly) {
      setError('Workspace editing is paused until an active pass is restored.');
      return;
    }
    if (!effectiveConnection.canUpload) {
      setError(
        effectiveConnection.message ||
          'Connect a BYOS storage provider in Settings before uploading files.'
      );
      return;
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    const files = Array.from(fileList);
    let successCount = 0;

    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        setUploadingName(file.name);
        setUploadProgress(0);
        await actions.uploadAttachment({
          file,
          linkedEntityType: 'workspace',
          onProgress: (pct) => {
            const overall = Math.round(((i + pct / 100) / files.length) * 100);
            setUploadProgress(overall);
          },
        });
        successCount += 1;
      }
      setNotice(
        `Uploaded ${successCount} file${successCount > 1 ? 's' : ''} to ${effectiveConnection.label}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload selected files.');
    } finally {
      setUploading(false);
      setUploadProgress(0);
      setUploadingName('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRefreshFiles = async () => {
    if (isDemoMode) {
      setNotice(
        `Sample Demo Vault (In-Memory) is active (${fileLinks.length} files). Sign up to connect Google Drive, OneDrive, Dropbox, or a Local Folder.`
      );
      return;
    }
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const synced = await actions.refreshAttachments();
      setNotice(`Synced workspace attachments (${synced.length} accessible).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh BYOS attachments.');
    } finally {
      setSyncing(false);
    }
  };

  const handleDownload = async (link: CrmFileLink) => {
    setError(null);
    try {
      const blob = await actions.fetchAttachmentBlob(link);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = link.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download file.');
    }
  };

  const handleLinkChange = async (fileId: string, encodedTarget: string) => {
    setError(null);
    let linkedEntityType: CrmFileLinkedEntityType = 'workspace';
    let linkedEntityId: string | undefined;
    let linkedEntityName: string | undefined;

    if (encodedTarget && encodedTarget !== 'workspace') {
      const [kind, id] = encodedTarget.split('::');
      if (kind === 'deal') {
        const d = deals.find((item) => item.id === id);
        if (d) {
          linkedEntityType = 'deal';
          linkedEntityId = d.id;
          linkedEntityName = d.title;
        }
      } else if (kind === 'contact') {
        const c = contacts.find((item) => item.id === id);
        if (c) {
          linkedEntityType = 'contact';
          linkedEntityId = c.id;
          linkedEntityName = `${c.firstName} ${c.lastName}`.trim();
        }
      } else if (kind === 'company') {
        const co = companies.find((item) => item.id === id);
        if (co) {
          linkedEntityType = 'company';
          linkedEntityId = co.id;
          linkedEntityName = co.name;
        }
      } else if (kind === 'quote' || kind === 'invoice') {
        const q = quotes.find((item) => item.id === id);
        if (q) {
          linkedEntityType = q.kind === 'Invoice' ? 'invoice' : 'quote';
          linkedEntityId = q.id;
          linkedEntityName = `${q.number} · ${q.title}`;
        }
      }
    }

    try {
      await actions.relinkAttachment({
        attachmentId: fileId,
        linkedEntityType,
        linkedEntityId,
        linkedEntityName,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update file link.');
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      await actions.deleteAttachment(pendingDelete);
      setNotice(
        `Deleted ${pendingDelete.name} from ${getProviderDisplayLabel(pendingDelete.provider)}.`
      );
      setPendingDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete file.');
    } finally {
      setDeleting(false);
    }
  };

  const handleRetryRecovery = async (rec: AttachmentOrphanRecoveryRecord) => {
    setBusyRecoveryId(rec.attachmentId);
    setError(null);
    setNotice(null);
    try {
      await actions.retryAttachmentRecovery(rec);
      setNotice(`Recovered attachment metadata for ${rec.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recovery retry failed.');
    } finally {
      setBusyRecoveryId(null);
    }
  };

  const handleDiscardRecovery = async (rec: AttachmentOrphanRecoveryRecord) => {
    setBusyRecoveryId(rec.attachmentId);
    setError(null);
    try {
      await actions.discardAttachmentRecovery(rec);
    } finally {
      setBusyRecoveryId(null);
    }
  };

  const statusTone =
    effectiveConnection.mode === 'cloud-brokered' ||
    effectiveConnection.mode === 'cloud-direct' ||
    effectiveConnection.mode === 'demo'
      ? 'text-emerald-700 dark:text-emerald-400'
      : effectiveConnection.mode === 'local-folder'
        ? 'text-amber-700 dark:text-amber-400'
        : 'text-red-700 dark:text-rose-400';

  return (
    <div className="space-y-5">
      {/* Header & Destination Strip */}
      <div className="studio-card p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
              BYOS File Manager &amp; Contracts
            </h2>
            <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${statusTone}`}>
              <span className="text-[#94A3B8] dark:text-slate-500">·</span>
              <HardDrive className="w-3.5 h-3.5 shrink-0" />
              <span>{effectiveConnection.label}</span>
            </span>
          </div>
          <p className="text-xs text-[#64748B] dark:text-slate-400">
            {isDemoMode
              ? 'Sample attachments stay strictly in ephemeral browser memory during this live demo. Sign up to connect Google Drive, OneDrive, Dropbox, or a Local Folder.'
              : effectiveConnection.canUpload
                ? `Files stream directly to your connected ${effectiveConnection.label} workspace without permanent server or Firestore copies. Max 25 MB per file (${SUPPORTED_ATTACHMENT_FORMAT_LABEL}).`
                : effectiveConnection.message ||
                  'Connect Google Drive, OneDrive, Dropbox, or a Local Folder in Settings before uploading attachments.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {effectiveConnection.mode === 'local-reauth-needed' && (
            <button
              type="button"
              onClick={() => void actions.reconnectLocalFolder()}
              className="studio-press h-9 px-3 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Reconnect Local Folder
            </button>
          )}
          {!effectiveConnection.canUpload && effectiveConnection.mode !== 'local-reauth-needed' && (
            <button
              type="button"
              onClick={() => {
                if (isDemoMode) {
                  onRequireAuth?.('Cloud & Local Storage Sync (BYOS)');
                } else {
                  onNavigateSettings();
                }
              }}
              className="studio-press h-9 px-3 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.1)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Connect BYOS Storage
            </button>
          )}
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleRefreshFiles()}
            className="studio-press h-9 px-3 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.1)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing...' : 'Refresh Files'}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_FILE_INPUT_ACCEPT}
            className="hidden"
            onChange={(e) => void handleUploadFiles(e.target.files)}
          />
          <button
            type="button"
            disabled={uploading || !canUpload}
            onClick={() => fileInputRef.current?.click()}
            className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? 'Uploading...' : 'Upload Files'}</span>
          </button>
        </div>
      </div>

      {effectiveConnection.isSingleDevice && effectiveConnection.mode === 'local-folder' && (
        <div className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-900 dark:text-amber-200">
          <strong>Local Folder notice:</strong> Files saved to a Local Folder are stored only on this browser and device. They do not automatically sync to invited team members on other devices.
        </div>
      )}

      {!effectiveConnection.canUpload && effectiveConnection.message && (
        <div className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-900 dark:text-amber-200">
          {effectiveConnection.message}
        </div>
      )}

      {uploading && (
        <div className="studio-card p-3.5 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-200">
            <span className="truncate font-medium">Uploading {uploadingName}...</span>
            <span className="font-mono tabular-nums">{uploadProgress}%</span>
          </div>
          <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-[#2563EB] transition-all duration-150"
              style={{ width: `${Math.max(8, uploadProgress)}%` }}
            />
          </div>
        </div>
      )}

      {attachmentOrphans.length > 0 && (
        <div className="space-y-2">
          {attachmentOrphans.map((rec) => {
            const busy = busyRecoveryId === rec.attachmentId;
            return (
              <div
                key={rec.attachmentId}
                className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-semibold truncate">
                      Incomplete attachment metadata: {rec.name} ({formatFileSize(rec.sizeBytes)})
                    </p>
                    <p className="text-[11px] opacity-85 truncate">
                      Uploaded to {getProviderDisplayLabel(rec.provider)} but workspace linking failed. Retry to finish linking without re-uploading duplicates.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRetryRecovery(rec)}
                    className="h-7 px-3 text-[11px] font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer disabled:opacity-50"
                  >
                    {busy ? 'Retrying...' : 'Retry'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDiscardRecovery(rec)}
                    className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded cursor-pointer disabled:opacity-50"
                  >
                    Discard
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {notice && (
        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="font-semibold underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="font-semibold underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Drag & Drop Zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (canUpload) setDraggingOver(true);
        }}
        onDragLeave={() => setDraggingOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDraggingOver(false);
          void handleUploadFiles(e.dataTransfer.files);
        }}
        onClick={() => {
          if (canUpload) {
            fileInputRef.current?.click();
          } else {
            setError(
              effectiveConnection.message ||
                'Connect a BYOS storage provider before uploading attachments.'
            );
          }
        }}
        className={`border border-dashed rounded-xl p-5 text-center transition-colors ${
          canUpload ? 'cursor-pointer' : 'cursor-not-allowed opacity-70'
        } ${
          draggingOver
            ? 'border-[#2563EB] dark:border-blue-500 bg-[#EFF6FF] dark:bg-blue-950/40'
            : 'border-[rgba(15,23,42,0.14)] dark:border-slate-700 bg-white dark:bg-slate-900/60 hover:border-[rgba(15,23,42,0.24)] dark:hover:border-slate-500'
        }`}
      >
        <FolderOpen className="w-6 h-6 text-[#94A3B8] dark:text-slate-400 mx-auto mb-1.5" />
        <p className="text-xs font-medium text-[#0F172A] dark:text-slate-100">
          Drop contracts, PDFs, proposals, spreadsheets, or images here — or click to browse
        </p>
        <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5">
          Destination: {effectiveConnection.label} · Max 25 MB per file
        </p>
      </div>

      {/* Filters + File Table */}
      <div className="studio-card overflow-hidden">
        <div className="p-4 border-b border-[rgba(15,23,42,0.08)] dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="w-4 h-4 text-[#94A3B8] dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search files by name, linked record, or uploader..."
              className="studio-input w-full h-9 pl-9 pr-3 text-xs"
            />
          </div>

          <div className="studio-segmented flex-wrap">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'deal', label: 'Deals' },
                { id: 'contact', label: 'Contacts' },
                { id: 'company', label: 'Companies' },
                { id: 'quote', label: 'Quotes' },
                { id: 'invoice', label: 'Invoices' },
                { id: 'workspace', label: 'Workspace' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setEntityFilter(tab.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded-[6px] whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  entityFilter === tab.id
                    ? 'bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.06)]'
                    : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-[#F4F7FA] dark:bg-slate-800/80 shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.08)] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                <th className="py-3 px-4">File</th>
                <th className="py-3 px-4">Linked Record</th>
                <th className="py-3 px-4">Storage</th>
                <th className="py-3 px-4 text-right">Size</th>
                <th className="py-3 px-4">Uploaded</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800/80 text-sm">
              {filteredFiles.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-xs text-[#64748B] dark:text-slate-400">
                    {fileLinks.length === 0
                      ? 'No files uploaded yet. Upload a PDF, contract, spreadsheet, or image above.'
                      : 'No files match the current search or filter.'}
                  </td>
                </tr>
              ) : (
                filteredFiles.map((item) => {
                  const linkedEntityExists = (() => {
                    if (!item.linkedEntityType || item.linkedEntityType === 'workspace' || !item.linkedEntityId) {
                      return false;
                    }
                    if (item.linkedEntityType === 'deal') {
                      return deals.some((d) => !d.deletedAt && d.id === item.linkedEntityId);
                    }
                    if (item.linkedEntityType === 'contact') {
                      return contacts.some((c) => !c.deletedAt && c.id === item.linkedEntityId);
                    }
                    if (item.linkedEntityType === 'company') {
                      return companies.some((co) => !co.deletedAt && co.id === item.linkedEntityId);
                    }
                    if (item.linkedEntityType === 'quote' || item.linkedEntityType === 'invoice') {
                      return quotes.some((q) => !q.deletedAt && q.id === item.linkedEntityId);
                    }
                    return false;
                  })();
                  const linkValue = linkedEntityExists
                    ? `${item.linkedEntityType}::${item.linkedEntityId}`
                    : 'workspace';
                  const canDelete =
                    !readOnly &&
                    (isCompanyAdmin ||
                      (Boolean(item.uploadedByUid) && item.uploadedByUid === currentUid) ||
                      (!item.uploadedByUid && currentUid === 'local'));
                  const canPreview = isAttachmentPreviewable(item.mimeType, item.name);

                  return (
                    <tr key={item.id} className="h-[52px] hover:bg-[#F4F7FA] dark:hover:bg-slate-800/60 transition-colors">
                      <td className="py-3 px-4 min-w-[220px]">
                        <div className="flex items-center gap-2.5">
                          <FileIcon mime={item.mimeType} name={item.name} />
                          <div className="min-w-0">
                            <button
                              type="button"
                              title={item.name}
                              onClick={() => (canPreview ? setPreviewFile(item) : void handleDownload(item))}
                              className="text-sm font-medium text-slate-900 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 text-left truncate max-w-[220px] sm:max-w-[320px] lg:max-w-[400px] xl:max-w-[520px] block cursor-pointer"
                            >
                              {item.name}
                            </button>
                            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
                              {getSourceCategoryLabel(item.sourceCategory)}
                              {item.uploadedByName ? ` · By ${item.uploadedByName}` : ''}
                              {(() => {
                                const refCount = getAllFileReferences(item).length;
                                return refCount > 1 ? ` · ${refCount} linked records` : '';
                              })()}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-4 min-w-[220px]">
                        <div className="flex items-center gap-2">
                          <select
                            aria-label={`Link ${item.name} to CRM record`}
                            disabled={readOnly}
                            value={linkValue}
                            onChange={(e) => void handleLinkChange(item.id, e.target.value)}
                            className="h-8 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 max-w-[210px] focus:outline-none focus:border-blue-600 disabled:opacity-60"
                          >
                            <option value="workspace">Workspace Library</option>
                            {deals.length > 0 && (
                              <optgroup label="Deals">
                                {deals.map((d) => (
                                  <option key={d.id} value={`deal::${d.id}`}>
                                    Deal: {d.title}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {contacts.length > 0 && (
                              <optgroup label="Contacts">
                                {contacts.map((c) => (
                                  <option key={c.id} value={`contact::${c.id}`}>
                                    Contact: {c.firstName} {c.lastName}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {companies.length > 0 && (
                              <optgroup label="Companies">
                                {companies.map((co) => (
                                  <option key={co.id} value={`company::${co.id}`}>
                                    Company: {co.name}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {quotes.length > 0 && (
                              <optgroup label="Quotes & Invoices">
                                {quotes.map((q) => {
                                  const qType = q.kind === 'Invoice' ? 'invoice' : 'quote';
                                  return (
                                    <option key={q.id} value={`${qType}::${q.id}`}>
                                      {q.kind}: {q.number} · {q.title}
                                    </option>
                                  );
                                })}
                              </optgroup>
                            )}
                          </select>
                          {linkedEntityExists && (
                            <button
                              type="button"
                              onClick={() => {
                                if (
                                  item.linkedEntityType === 'quote' ||
                                  item.linkedEntityType === 'invoice'
                                ) {
                                  onNavigateQuotes?.();
                                } else {
                                  onSelectRecord({
                                    kind: item.linkedEntityType as 'deal' | 'contact' | 'company',
                                    id: item.linkedEntityId!,
                                  });
                                }
                              }}
                              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap cursor-pointer"
                            >
                              Open
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {getProviderDisplayLabel(item.provider)}
                      </td>
                      <td className="py-3 px-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 text-right whitespace-nowrap">
                        {formatFileSize(item.sizeBytes)}
                      </td>
                      <td className="py-3 px-4 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatShortDate(item.uploadedAt)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {canPreview && (
                            <button
                              type="button"
                              onClick={() => setPreviewFile(item)}
                              title="Preview file"
                              className="p-1.5 text-slate-500 dark:text-blue-300 dark:bg-slate-800 dark:border dark:border-blue-700/60 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDownload(item)}
                            title="Download original file"
                            className="p-1.5 text-slate-500 dark:text-slate-200 dark:bg-slate-800 dark:border dark:border-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                          >
                            <Download className="w-4 h-4" />
                          </button>
                          {canDelete && (
                            <button
                              type="button"
                              onClick={() => setPendingDelete(item)}
                              title="Delete file"
                              className="p-1.5 text-slate-400 dark:text-rose-300 dark:bg-slate-800 dark:border dark:border-rose-700/60 hover:text-red-600 hover:bg-red-50 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <FilePreviewModal
        file={previewFile}
        fetchBlob={(f) => actions.fetchAttachmentBlob(f)}
        onClose={() => setPreviewFile(null)}
      />

      {pendingDelete && (
        <AccessibleDialog
          onClose={() => setPendingDelete(null)}
          closeOnEscape={!deleting}
          ariaLabel="Confirm file deletion"
          panelClassName="studio-modal studio-animate-in relative z-10 w-full max-w-md mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                Delete File Permanently?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 bg-white dark:bg-slate-900 space-y-2.5">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Remove <strong className="text-slate-900 dark:text-white">{pendingDelete.name}</strong> from{' '}
                <strong>{getProviderDisplayLabel(pendingDelete.provider)}</strong> and unlink it
                from your CRM workspace? This action cannot be undone.
              </p>
              {getAllFileReferences(pendingDelete).length > 0 && (
                <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-lg p-2.5">
                  This file is linked to {getAllFileReferences(pendingDelete).length}{' '}
                  CRM {getAllFileReferences(pendingDelete).length === 1 ? 'record' : 'records'}. Deleting it removes the stored file itself.
                </p>
              )}
              {(pendingDelete.sourceCategory === 'csv_import' ||
                pendingDelete.sourceCategory === 'excel_import') && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Imported CRM records created from this spreadsheet will not be deleted.
                </p>
              )}
              {(pendingDelete.sourceCategory === 'audio_recording' ||
                pendingDelete.sourceCategory === 'audio_upload') && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Saved transcripts and extracted CRM notes will not be deleted.
                </p>
              )}
            </div>
            <div className="shrink-0 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
                className="studio-press h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="studio-press h-9 px-4 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Delete File'}
              </button>
            </div>
        </AccessibleDialog>
      )}
    </div>
  );
};
