import React, { useRef, useState } from 'react';
import { LockOpen, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import { Deal } from '../types/crm';

interface ReopenDealModalProps {
  deal: Deal | null;
  targetStageLabel: string | null;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

export const ReopenDealModal: React.FC<ReopenDealModalProps> = ({
  deal,
  targetStageLabel,
  onConfirm,
  onClose,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: Boolean(deal),
    containerRef: dialogRef,
    onClose,
    closeOnEscape: !submitting,
  });

  if (!deal) return null;

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : 'Unable to reopen this deal right now. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reopen-deal-modal-title"
      data-testid="reopen-deal-modal"
    >
      <div
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"
        onClick={() => !submitting && onClose()}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="studio-modal relative z-10 w-full max-w-md shadow-2xl overflow-hidden studio-animate-in focus:outline-none"
      >
        <div className="px-5 py-4 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <LockOpen className="w-4 h-4 text-light-primary dark:text-dark-primary shrink-0" />
            <h3
              id="reopen-deal-modal-title"
              className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-display truncate"
            >
              Reopen Deal
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
            className="p-1.5 rounded-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3">
          <p className="text-sm text-light-on-surface dark:text-dark-on-surface font-medium">
            This deal is closed. Would you like to reopen it?
          </p>
          <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant leading-relaxed">
            <span className="font-semibold text-light-on-surface dark:text-dark-on-surface">
              {deal.title}
            </span>{' '}
            is currently marked{' '}
            <span className="font-medium text-light-on-surface dark:text-dark-on-surface">
              {deal.status === 'Won' ? 'Closed Won' : 'Closed Lost'}
            </span>
            {targetStageLabel ? (
              <>
                . Reopening will restore it to{' '}
                <span className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                  {targetStageLabel}
                </span>{' '}
                and keep the previous closing record in history.
              </>
            ) : (
              '. No open stage was found in this pipeline to restore.'
            )}
          </p>
          {error && (
            <div
              role="alert"
              className="p-2.5 rounded-lg bg-light-error-container dark:bg-dark-error-container text-light-on-error-container dark:text-dark-on-error-container text-xs"
            >
              {error}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 bg-light-surface-container-low dark:bg-dark-surface-container-low border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-9 px-4 text-xs font-medium rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="confirm-reopen-deal"
            onClick={handleConfirm}
            disabled={submitting || !targetStageLabel}
            className="h-9 px-4 text-xs font-semibold rounded-lg bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:brightness-110 cursor-pointer disabled:opacity-50"
          >
            {submitting ? 'Reopening...' : 'Reopen Deal'}
          </button>
        </div>
      </div>
    </div>
  );
};
