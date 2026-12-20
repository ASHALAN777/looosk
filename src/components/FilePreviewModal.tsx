import React, { useEffect, useRef, useState } from 'react';
import { Download, FileText, Loader2, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import {
  fetchCrmFileBlob,
  formatFileSize,
  getProviderDisplayLabel,
} from '../lib/byosFiles';
import type { CrmFileLink } from '../types/crm';

interface FilePreviewModalProps {
  file: CrmFileLink | null;
  workspaceId?: string;
  fetchBlob?: (file: CrmFileLink) => Promise<Blob>;
  onClose: () => void;
}

const TEXT_MIME_PREFIXES = ['text/', 'application/json', 'application/csv'];

function isTextFile(mime: string, name: string): boolean {
  const lower = name.toLowerCase();
  if (TEXT_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) return true;
  return (
    lower.endsWith('.txt') ||
    lower.endsWith('.csv') ||
    lower.endsWith('.json') ||
    lower.endsWith('.md') ||
    lower.endsWith('.log')
  );
}

function isPdfFile(mime: string, name: string): boolean {
  return mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
}

function isImageFile(mime: string, name: string): boolean {
  if (mime.startsWith('image/')) return true;
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.svg')
  );
}

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  workspaceId,
  fetchBlob,
  onClose,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: Boolean(file),
    containerRef: dialogRef,
    onClose,
  });

  useEffect(() => {
    if (!file) {
      setObjectUrl(null);
      setTextPreview(null);
      setError(null);
      return;
    }

    let active = true;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);
    setObjectUrl(null);
    setTextPreview(null);
    setTextTruncated(false);

    const loader = fetchBlob
      ? fetchBlob(file)
      : fetchCrmFileBlob(file, { workspaceId });

    loader
      .then(async (blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);

        if (isTextFile(file.mimeType, file.name)) {
          const maxBytes = 200 * 1024;
          const slice = blob.size > maxBytes ? blob.slice(0, maxBytes) : blob;
          const text = await slice.text();
          if (!active) return;
          setTextPreview(text);
          setTextTruncated(blob.size > maxBytes);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to preview file.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [file, workspaceId, fetchBlob]);

  if (!file) return null;

  const pdf = isPdfFile(file.mimeType, file.name);
  const img = isImageFile(file.mimeType, file.name);
  const text = isTextFile(file.mimeType, file.name);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-preview-modal-title"
        tabIndex={-1}
        className="studio-modal studio-animate-in relative z-10 w-full max-w-4xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] focus:outline-none"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 id="file-preview-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
              {file.name}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
              <span>{getProviderDisplayLabel(file.provider)}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatFileSize(file.sizeBytes)}</span>
              {file.linkedEntityName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Linked to {file.linkedEntityName}</span>
                </>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {objectUrl && (
              <a
                href={objectUrl}
                download={file.name}
                className="studio-press h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="studio-press p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 bg-slate-50 dark:bg-slate-950/60">
          {loading && (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin text-[#2563EB]" />
              <span>Loading file preview...</span>
            </div>
          )}

          {!loading && error && (
            <div
              role="alert"
              className="p-4 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}

          {!loading && !error && objectUrl && pdf && (
            <iframe
              src={objectUrl}
              title={file.name}
              className="w-full h-[65vh] bg-white border border-slate-200 dark:border-slate-700 rounded-xl"
            />
          )}

          {!loading && !error && objectUrl && img && (
            <div className="flex items-center justify-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
              <img
                src={objectUrl}
                alt={file.name}
                className="max-h-[64vh] max-w-full object-contain rounded"
              />
            </div>
          )}

          {!loading && !error && text && textPreview !== null && (
            <div className="space-y-2">
              {textTruncated && (
                <p className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2">
                  Showing first 200 KB of file. Download for full contents.
                </p>
              )}
              <pre className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono text-slate-900 dark:text-slate-100 whitespace-pre-wrap overflow-x-auto max-h-[60vh]">
                {textPreview}
              </pre>
            </div>
          )}

          {!loading && !error && objectUrl && !pdf && !img && !text && (
            <div className="py-12 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl space-y-3">
              <FileText className="w-8 h-8 text-slate-400 mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  Preview unavailable for {file.mimeType || 'this file type'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Use the Download button above to open the original file locally.
                </p>
              </div>
              <a
                href={objectUrl}
                download={file.name}
                className="studio-press inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download {file.name}</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
