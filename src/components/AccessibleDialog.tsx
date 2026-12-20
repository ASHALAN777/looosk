import React, { useRef } from 'react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';

export interface AccessibleDialogProps {
  isOpen?: boolean;
  onClose?: () => void;
  closeOnEscape?: boolean;
  title?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  testId?: string;
  zIndexClassName?: string;
  backdropClassName?: string;
  panelClassName?: string;
  maxWidthClassName?: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}

export const AccessibleDialog: React.FC<AccessibleDialogProps> = ({
  isOpen = true,
  onClose,
  closeOnEscape = true,
  title,
  ariaLabel,
  ariaLabelledBy,
  testId,
  zIndexClassName = 'z-50',
  backdropClassName = 'bg-black/60 backdrop-blur-sm',
  panelClassName,
  maxWidthClassName = 'max-w-md',
  initialFocusRef,
  children,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: isOpen,
    containerRef,
    onClose,
    closeOnEscape,
    initialFocusRef,
  });

  if (!isOpen) return null;

  const defaultPanelClass = `studio-modal studio-animate-in relative z-10 w-full ${maxWidthClassName} mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]`;
  const effectivePanelClass = panelClassName || defaultPanelClass;

  return (
    <div className={`fixed inset-0 ${zIndexClassName} flex items-center justify-center p-4 overflow-hidden`}>
      <div
        className={`fixed inset-0 ${backdropClassName}`}
        onClick={closeOnEscape ? onClose : undefined}
        aria-hidden="true"
      />
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel || title}
        aria-labelledby={ariaLabelledBy}
        tabIndex={-1}
        data-testid={testId}
        className={`${effectivePanelClass} focus:outline-none`}
      >
        {children}
      </div>
    </div>
  );
};
