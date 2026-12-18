import React, { useMemo, useRef, useState } from 'react';
import {
  Download,
  Eye,
  File,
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
import {
  deleteCrmFileRemote,
  fetchCrmFileBlob,
  formatFileSize,
  getProviderDisplayLabel,
  isByosProviderConnected,
  syncRemoteByosFiles,
  uploadCrmFile,
} from '../lib/byosFiles';
import type {
  Company,
  Contact,
  CrmFileLink,
  Deal,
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
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNavigateSettings: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
}

type EntityFilter = 'all' | 'deal' | 'contact' | 'company' | 'workspace';

function FileIcon({ mime, name }: { mime: string; name: string }) {
  const lower = name.toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpg|jpeg|webp|gif|svg)$/.test(lower)) {
    return <ImageIcon className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />;
  }
  if (lower.endsWith('.csv') || lower.endsWith('.xlsx') || mime.includes('spreadsheet')) {
    return <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  }
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) {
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
  actions,
  onSelectRecord,
  onNavigateSettings,
  isDemoMode = false,
  onRequireAuth,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [entityFilter, setEntityFilter] = useState<EntityFilter>('all');
  const [uploading, setUploading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<CrmFileLink | null>(null);
  const [pendingDelete, setPendingDelete] = useState<CrmFileLink | null>(null);
  const [deleting, setDeleting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const cloudConnected = isDemoMode ? false : isByosProviderConnected(activeStorageProvider);
  const destinationLabel = isDemoMode
    ? 'Sample Demo Vault (In-Memory)'
    : cloudConnected
      ? getProviderDisplayLabel(activeStorageProvider)
      : 'Local Demo Vault (IndexedDB)';

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return fileLinks.filter((item) => {
      if (entityFilter !== 'all') {
        const type = item.linkedEntityType || 'workspace';
        if (type !== entityFilter) return false;
      }
      if (!q) return true;
      const hay = `${item.name} ${item.linkedEntityName || ''} ${item.provider}`.toLowerCase();
      return hay.includes(q);
    });
  }, [fileLinks, entityFilter, searchQuery]);

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const uploaded: CrmFileLink[] = [];
      for (const f of Array.from(fileList)) {
        const link = await uploadCrmFile({
          file: f,
          activeProviderId: activeStorageProvider,
          linkedEntityType: 'workspace',
          isDemoMode,
        });
        uploaded.push(link);
      }
      await actions.updateFileLinks([...uploaded, ...fileLinks]);
      setNotice(
        `Uploaded ${uploaded.length} file${uploaded.length > 1 ? 's' : ''} to ${destinationLabel}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload selected files.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRefreshFiles = async () => {
    if (isDemoMode) {
      setNotice(
        `Sample Demo Vault (In-Memory) is active (${fileLinks.length} files). Sign up to sync Google Drive, OneDrive, or Dropbox.`
      );
      return;
    }
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const synced = await syncRemoteByosFiles({
        activeProviderId: activeStorageProvider,
        existingLinks: fileLinks,
      });
      if (synced !== fileLinks) {
        await actions.updateFileLinks(synced);
        setNotice(`Synced files from ${destinationLabel}.`);
      } else {
        setNotice(`File list is up to date (${synced.length} total).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh BYOS directory.');
    } finally {
      setSyncing(false);
    }
  };

  const handleDownload = async (link: CrmFileLink) => {
    setError(null);
    try {
      const blob = await fetchCrmFileBlob(link);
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
    let linkedEntityType: CrmFileLink['linkedEntityType'] = 'workspace';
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
      }
    }

    const next = fileLinks.map((item) =>
      item.id === fileId
        ? {
            ...item,
            linkedEntityType,
            linkedEntityId,
            linkedEntityName,
          }
        : item
    );
    await actions.updateFileLinks(next);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteCrmFileRemote(pendingDelete);
      await actions.updateFileLinks(fileLinks.filter((item) => item.id !== pendingDelete.id));
      setNotice(`Deleted ${pendingDelete.name} from ${getProviderDisplayLabel(pendingDelete.provider)}.`);
      setPendingDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete file.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header & Destination Strip */}
      <div className="studio-card p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
              BYOS File Manager &amp; Contracts
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                cloudConnected
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-[#64748B] dark:text-slate-400'
              }`}
            >
              <span className="text-[#94A3B8] dark:text-slate-500">·</span>
              <HardDrive className="w-3.5 h-3.5 shrink-0" />
              <span>{destinationLabel}</span>
            </span>
          </div>
          <p className="text-xs text-[#64748B] dark:text-slate-400">
            {isDemoMode
              ? 'Files stay strictly in ephemeral browser memory during this live demo and reset on refresh. Sign up to connect Google Drive, OneDrive, Dropbox, or a Local Folder.'
              : cloudConnected
                ? `Files upload straight to your connected ${destinationLabel} workspace without per-GB markups.`
                : 'Files store locally inside your browser Demo Vault. Connect Google Drive, OneDrive, Dropbox, or a Local Folder in Settings anytime.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!cloudConnected && (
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
            className="hidden"
            onChange={(e) => void handleUploadFiles(e.target.files)}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? 'Uploading...' : 'Upload Files'}</span>
          </button>
        </div>
      </div>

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
          setDraggingOver(true);
        }}
        onDragLeave={() => setDraggingOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDraggingOver(false);
          void handleUploadFiles(e.dataTransfer.files);
        }}
        onClick={() => fileInputRef.current?.click()}
        className={`border border-dashed rounded-xl p-5 text-center transition-colors cursor-pointer ${
          draggingOver
            ? 'border-[#2563EB] dark:border-blue-500 bg-[#EFF6FF] dark:bg-blue-950/40'
            : 'border-[rgba(15,23,42,0.14)] dark:border-slate-700 bg-white dark:bg-slate-900/60 hover:border-[rgba(15,23,42,0.24)] dark:hover:border-slate-500'
        }`}
      >
        <FolderOpen className="w-6 h-6 text-[#94A3B8] dark:text-slate-400 mx-auto mb-1.5" />
        <p className="text-xs font-medium text-[#0F172A] dark:text-slate-100">
          Drop contracts, PDFs, proposals, or images here — or click to browse
        </p>
        <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5">
          Destination: {destinationLabel}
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
              placeholder="Search files by name, linked record, or drive..."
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
                      ? 'No files uploaded yet. Upload a PDF, contract, or proposal above.'
                      : 'No files match the current search or filter.'}
                  </td>
                </tr>
              ) : (
                filteredFiles.map((item) => {
                  const linkValue =
                    item.linkedEntityType &&
                    item.linkedEntityType !== 'workspace' &&
                    item.linkedEntityId
                      ? `${item.linkedEntityType}::${item.linkedEntityId}`
                      : 'workspace';

                  return (
                    <tr key={item.id} className="h-[52px] hover:bg-[#F4F7FA] dark:hover:bg-slate-800/60 transition-colors">
                      <td className="py-3 px-4 min-w-[200px]">
                        <div className="flex items-center gap-2.5">
                          <FileIcon mime={item.mimeType} name={item.name} />
                          <button
                            type="button"
                            onClick={() => setPreviewFile(item)}
                            className="text-sm font-medium text-slate-900 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 text-left truncate max-w-[260px] cursor-pointer"
                          >
                            {item.name}
                          </button>
                        </div>
                      </td>
                      <td className="py-3 px-4 min-w-[220px]">
                        <div className="flex items-center gap-2">
                          <select
                            aria-label={`Link ${item.name} to CRM record`}
                            value={linkValue}
                            onChange={(e) => void handleLinkChange(item.id, e.target.value)}
                            className="h-8 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 max-w-[210px] focus:outline-none focus:border-blue-600"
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
                          </select>
                          {item.linkedEntityType &&
                            item.linkedEntityType !== 'workspace' &&
                            item.linkedEntityId && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectRecord({
                                    kind: item.linkedEntityType as 'deal' | 'contact' | 'company',
                                    id: item.linkedEntityId!,
                                  })
                                }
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
                          <button
                            type="button"
                            onClick={() => setPreviewFile(item)}
                            title="Preview file"
                            className="p-1.5 text-slate-500 dark:text-blue-300 dark:bg-slate-800 dark:border dark:border-blue-700/60 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDownload(item)}
                            title="Download file"
                            className="p-1.5 text-slate-500 dark:text-slate-200 dark:bg-slate-800 dark:border dark:border-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                          >
                            <Download className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingDelete(item)}
                            title="Delete file"
                            className="p-1.5 text-slate-400 dark:text-rose-300 dark:bg-slate-800 dark:border dark:border-rose-700/60 hover:text-red-600 hover:bg-red-50 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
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

      <FilePreviewModal file={previewFile} onClose={() => setPreviewFile(null)} />

      {pendingDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => !deleting && setPendingDelete(null)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm file deletion"
            className="studio-modal studio-animate-in relative z-10 w-full max-w-md mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
          >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                Delete File Permanently?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 bg-white dark:bg-slate-900">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Remove <strong className="text-slate-900 dark:text-white">{pendingDelete.name}</strong> from{' '}
                <strong>{getProviderDisplayLabel(pendingDelete.provider)}</strong> and unlink it
                from your CRM workspace? This action cannot be undone.
              </p>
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
          </div>
        </div>
      )}
    </div>
  );
};
