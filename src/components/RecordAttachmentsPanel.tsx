import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  File,
  FileSpreadsheet,
  FileText,
  HardDrive,
  Image as ImageIcon,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import type { CrmActions } from '../hooks/useCrmData';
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
import type {
  AttachmentOrphanRecoveryRecord,
  CrmFileLink,
  CrmFileLinkedEntityType,
} from '../types/crm';
import { formatShortDate } from '../utils/formatters';
import { FilePreviewModal } from './FilePreviewModal';

interface RecordAttachmentsPanelProps {
  entityType: CrmFileLinkedEntityType;
  entityId: string;
  entityName: string;
  fileLinks: CrmFileLink[];
  actions: CrmActions;
  byosConnectionState: ByosConnectionState;
  attachmentOrphans: AttachmentOrphanRecoveryRecord[];
  currentUid: string;
  isCompanyAdmin: boolean;
  readOnly?: boolean;
  isDemoMode?: boolean;
  compact?: boolean;
  onNavigateSettings?: () => void;
  onRequireAuth?: (featureName: string) => void;
}

function AttachmentIcon({ mime, name }: { mime: string; name: string }) {
  const lower = name.toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpg|jpeg|webp)$/.test(lower)) {
    return <ImageIcon className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />;
  }
  if (lower.endsWith('.csv') || lower.endsWith('.xls') || lower.endsWith('.xlsx') || mime.includes('spreadsheet')) {
    return <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  }
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) {
    return <FileText className="w-4 h-4 text-red-600 dark:text-rose-400 shrink-0" />;
  }
  return <File className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />;
}

export const RecordAttachmentsPanel: React.FC<RecordAttachmentsPanelProps> = ({
  entityType,
  entityId,
  entityName,
  fileLinks,
  actions,
  byosConnectionState,
  attachmentOrphans,
  currentUid,
  isCompanyAdmin,
  readOnly = false,
  isDemoMode = false,
  compact = false,
  onNavigateSettings,
  onRequireAuth,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploadingName, setUploadingName] = useState<string>('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<CrmFileLink | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busyRecoveryId, setBusyRecoveryId] = useState<string | null>(null);

  const matchesEntity = (item: CrmFileLink) => {
    if (item.linkedEntityId !== entityId) return false;
    const itemType = item.linkedEntityType || 'workspace';
    if (entityType === 'quote' || entityType === 'invoice') {
      return itemType === 'quote' || itemType === 'invoice';
    }
    return itemType === entityType;
  };

  const linkedFiles = useMemo(
    () => fileLinks.filter(matchesEntity),
    [fileLinks, entityType, entityId]
  );

  const attachableExistingFiles = useMemo(
    () => fileLinks.filter((item) => !matchesEntity(item)),
    [fileLinks, entityType, entityId]
  );

  const scopedOrphans = useMemo(
    () =>
      attachmentOrphans.filter(
        (o) =>
          (o.linkedEntityType === entityType && o.linkedEntityId === entityId) ||
          (!o.linkedEntityId && entityType === 'workspace')
      ),
    [attachmentOrphans, entityType, entityId]
  );

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    if (!byosConnectionState.canUpload) {
      setError(
        byosConnectionState.message ||
          'Connect a BYOS storage provider before uploading attachments.'
      );
      return;
    }

    setUploading(true);
    setError(null);
    setNotice(null);
    const selectedFiles = Array.from(fileList);
    let successCount = 0;

    try {
      for (let idx = 0; idx < selectedFiles.length; idx += 1) {
        const file = selectedFiles[idx];
        setUploadingName(file.name);
        setUploadProgress(0);
        await actions.uploadAttachment({
          file,
          linkedEntityType: entityType,
          linkedEntityId: entityId,
          linkedEntityName: entityName,
          onProgress: (pct) => {
            const overall = Math.round(((idx + pct / 100) / selectedFiles.length) * 100);
            setUploadProgress(overall);
          },
        });
        successCount += 1;
      }
      setNotice(
        `Attached ${successCount} file${successCount > 1 ? 's' : ''} to ${entityName || 'record'}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload selected file.');
    } finally {
      setUploading(false);
      setUploadProgress(0);
      setUploadingName('');
      if (fileInputRef.current) fileInputRef.current.value = '';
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
      setError(err instanceof Error ? err.message : 'Unable to download attachment.');
    }
  };

  const handleDelete = async (link: CrmFileLink) => {
    setDeletingId(link.id);
    setError(null);
    setNotice(null);
    try {
      await actions.deleteAttachment(link);
      setConfirmDeleteId(null);
      setNotice(`Deleted ${link.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete attachment.');
    } finally {
      setDeletingId(null);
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
      setError(err instanceof Error ? err.message : 'Retry failed.');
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
    byosConnectionState.mode === 'cloud-brokered' ||
    byosConnectionState.mode === 'cloud-direct' ||
    byosConnectionState.mode === 'demo'
      ? 'text-emerald-700 dark:text-emerald-400'
      : byosConnectionState.mode === 'local-folder'
        ? 'text-amber-700 dark:text-amber-400'
        : 'text-red-700 dark:text-rose-400';

  return (
    <section className="space-y-3" data-testid={`attachments-panel-${entityType}-${entityId}`}>
      <div className="studio-card-subtle p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                Attachments ({linkedFiles.length})
              </h3>
              <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${statusTone}`}>
                <span className="text-slate-400" aria-hidden="true">·</span>
                <HardDrive className="w-3 h-3 shrink-0" />
                <span>{byosConnectionState.label}</span>
              </span>
            </div>
            <p className="text-[11px] text-[#64748B] dark:text-slate-400">
              Max 25 MB per file · Supported: {SUPPORTED_ATTACHMENT_FORMAT_LABEL}
            </p>
          </div>

          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {byosConnectionState.mode === 'local-reauth-needed' && (
                <button
                  type="button"
                  onClick={() => void actions.reconnectLocalFolder()}
                  className="studio-press h-8 px-2.5 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reconnect Local Folder</span>
                </button>
              )}
              {!byosConnectionState.canUpload &&
                byosConnectionState.mode !== 'local-reauth-needed' &&
                !isDemoMode &&
                onNavigateSettings && (
                  <button
                    type="button"
                    onClick={onNavigateSettings}
                    className="studio-press h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                  >
                    Connect Storage
                  </button>
                )}
              {isDemoMode && !byosConnectionState.canUpload && onRequireAuth && (
                <button
                  type="button"
                  onClick={() => onRequireAuth('File Attachments')}
                  className="studio-press h-8 px-2.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-800 rounded-lg cursor-pointer"
                >
                  Sign up to Connect
                </button>
              )}

              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ATTACHMENT_FILE_INPUT_ACCEPT}
                className="hidden"
                onChange={(e) => void handleFilesSelected(e.target.files)}
              />
              <button
                type="button"
                disabled={uploading || !byosConnectionState.canUpload}
                onClick={() => fileInputRef.current?.click()}
                className="studio-press h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{uploading ? 'Uploading...' : 'Attach File'}</span>
              </button>
            </div>
          )}
        </div>

        {byosConnectionState.isSingleDevice && byosConnectionState.mode === 'local-folder' && (
          <div className="p-2.5 bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/80 rounded-lg text-[11px] text-amber-900 dark:text-amber-200">
            <strong>Single-device Local Folder:</strong> Attachments stay in the folder you selected on this browser/device and do not sync remotely to invited team members on other devices.
          </div>
        )}

        {!byosConnectionState.canUpload && byosConnectionState.message && (
          <div className="p-2.5 bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/80 rounded-lg text-[11px] text-amber-900 dark:text-amber-200">
            {byosConnectionState.message}
          </div>
        )}

        {uploading && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
              <span className="truncate">Uploading {uploadingName}...</span>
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

        {!readOnly && !compact && attachableExistingFiles.length > 0 && (
          <div className="pt-2 border-t border-[rgba(15,23,42,0.08)] dark:border-slate-800 flex items-center gap-2">
            <select
              aria-label="Attach an existing workspace file"
              defaultValue=""
              onChange={(e) => {
                const selectedId = e.target.value;
                if (selectedId) {
                  void actions
                    .relinkAttachment({
                      attachmentId: selectedId,
                      linkedEntityType: entityType,
                      linkedEntityId: entityId,
                      linkedEntityName: entityName,
                    })
                    .catch((err) => {
                      setError(err instanceof Error ? err.message : 'Unable to attach file.');
                    });
                  e.target.value = '';
                }
              }}
              className="flex-1 h-8 px-2.5 text-xs studio-input"
            >
              <option value="">Link an existing workspace attachment...</option>
              {attachableExistingFiles.map((uf) => (
                <option key={uf.id} value={uf.id}>
                  {uf.name} ({formatFileSize(uf.sizeBytes)})
                </option>
              ))}
            </select>
          </div>
        )}

        {notice && (
          <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{notice}</span>
            </span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="underline font-medium shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {error && (
          <div className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="underline font-medium shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {scopedOrphans.length > 0 && (
          <div className="space-y-2 pt-1">
            {scopedOrphans.map((rec) => {
              const busy = busyRecoveryId === rec.attachmentId;
              return (
                <div
                  key={rec.attachmentId}
                  className="p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="font-medium truncate">Pending recovery: {rec.name}</p>
                      <p className="text-[11px] opacity-85 truncate">
                        File saved to {getProviderDisplayLabel(rec.provider)}; retry to finish linking.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRetryRecovery(rec)}
                      className="h-7 px-2.5 text-[11px] font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer disabled:opacity-50"
                    >
                      {busy ? 'Retrying...' : 'Retry'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDiscardRecovery(rec)}
                      className="h-7 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded cursor-pointer disabled:opacity-50"
                    >
                      Discard
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {linkedFiles.length === 0 ? (
        <div className="border border-[rgba(15,23,42,0.08)] dark:border-slate-800 rounded-xl p-5 text-center text-xs text-[#64748B] dark:text-slate-400">
          No files attached to {entityName || 'this record'} yet.
        </div>
      ) : (
        <div className="border border-[rgba(15,23,42,0.08)] dark:border-slate-800 rounded-xl divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800 bg-white dark:bg-slate-900">
          {linkedFiles.map((item) => {
            const canDelete =
              !readOnly &&
              (isCompanyAdmin ||
                (Boolean(item.uploadedByUid) && item.uploadedByUid === currentUid) ||
                (!item.uploadedByUid && currentUid === 'local'));
            const canPreview = isAttachmentPreviewable(item.mimeType, item.name);
            const isDeletingThis = deletingId === item.id;

            return (
              <div key={item.id} className="p-3 flex items-center justify-between gap-3">
                <div className="min-w-0 flex items-center gap-2.5">
                  <AttachmentIcon mime={item.mimeType} name={item.name} />
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={() => setPreviewFile(item)}
                      className="text-xs sm:text-sm font-medium text-[#0F172A] dark:text-slate-100 hover:text-[#2563EB] dark:hover:text-blue-400 truncate block text-left cursor-pointer"
                    >
                      {item.name}
                    </button>
                    <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                      <span>{getProviderDisplayLabel(item.provider)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{formatFileSize(item.sizeBytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{formatShortDate(item.uploadedAt)}</span>
                      {item.uploadedByName && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{item.uploadedByName}</span>
                        </>
                      )}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {canPreview && (
                    <button
                      type="button"
                      onClick={() => setPreviewFile(item)}
                      title="Preview file"
                      className="p-1.5 text-[#64748B] dark:text-blue-300 dark:bg-slate-800 dark:border dark:border-blue-700/60 hover:text-[#2563EB] hover:bg-blue-50 dark:hover:bg-slate-700 rounded-md cursor-pointer studio-press"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleDownload(item)}
                    title="Download original file"
                    className="p-1.5 text-[#64748B] dark:text-slate-200 dark:bg-slate-800 dark:border dark:border-slate-600 hover:text-[#0F172A] hover:bg-[#F1F5F9] dark:hover:bg-slate-700 rounded-md cursor-pointer studio-press"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  {!readOnly && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          void actions
                            .relinkAttachment({
                              attachmentId: item.id,
                              linkedEntityType: 'workspace',
                            })
                            .catch((err) => {
                              setError(err instanceof Error ? err.message : 'Unable to unlink file.');
                            })
                        }
                        title="Remove link from this record without deleting the file from storage"
                        className="px-2 py-1 text-[11px] font-medium text-[#334155] dark:text-slate-200 dark:bg-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 hover:bg-[#F1F5F9] dark:hover:bg-slate-700 rounded cursor-pointer studio-press"
                      >
                        Unlink
                      </button>
                      {canDelete &&
                        (confirmDeleteId === item.id ? (
                          <button
                            type="button"
                            disabled={isDeletingThis}
                            onClick={() => void handleDelete(item)}
                            className="px-2 py-1 text-[11px] font-semibold text-white bg-[#DC2626] hover:bg-red-700 rounded cursor-pointer studio-press disabled:opacity-50"
                          >
                            {isDeletingThis ? '...' : 'Confirm'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(item.id)}
                            title="Delete attachment permanently"
                            className="p-1.5 text-[#94A3B8] dark:text-rose-300 dark:bg-slate-800 dark:border dark:border-rose-700/60 hover:text-[#DC2626] hover:bg-red-50 dark:hover:bg-slate-700 rounded-md cursor-pointer studio-press"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ))}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <FilePreviewModal
        file={previewFile}
        fetchBlob={(f) => actions.fetchAttachmentBlob(f)}
        onClose={() => setPreviewFile(null)}
      />
    </section>
  );
};
