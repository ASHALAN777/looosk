import { RefObject, useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const openDialogStack: Array<() => HTMLElement | null> = [];

function isElementFocusable(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter(isElementFocusable);
}

export interface UseAccessibleDialogOptions<T extends HTMLElement = HTMLElement> {
  open?: boolean;
  isOpen?: boolean;
  containerRef?: RefObject<T | null>;
  onClose?: () => void;
  closeOnEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
  returnFocusOnClose?: boolean;
}

export function useAccessibleDialog<T extends HTMLElement = HTMLElement>({
  open,
  isOpen,
  containerRef,
  onClose,
  closeOnEscape = true,
  initialFocusRef,
  restoreFocus = true,
  returnFocusOnClose,
}: UseAccessibleDialogOptions<T>): RefObject<T | null> {
  const localRef = useRef<T | null>(null);
  const targetRef = containerRef || localRef;
  const isEffectiveOpen = open !== undefined ? open : (isOpen ?? false);
  const effectiveRestoreFocus = returnFocusOnClose !== undefined ? returnFocusOnClose : restoreFocus;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isEffectiveOpen) return;

    const getContainer = () => targetRef.current;
    previousFocusRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    openDialogStack.push(getContainer);

    const focusTimer = window.setTimeout(() => {
      const container = targetRef.current;
      if (!container) return;
      if (document.activeElement && container.contains(document.activeElement)) {
        return;
      }
      const preferred = initialFocusRef?.current;
      if (preferred && isElementFocusable(preferred)) {
        preferred.focus();
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
      }
    }, 0);

    const handleKeyDown = (event: KeyboardEvent) => {
      const container = targetRef.current;
      if (!container) return;
      const topGetter = openDialogStack[openDialogStack.length - 1];
      if (topGetter?.() !== container) return;

      if (event.key === 'Escape' && closeOnEscape && onCloseRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          event.preventDefault();
          container.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || !container.contains(active) || active === first || active === container) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || !container.contains(active) || active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown, true);
      const idx = openDialogStack.lastIndexOf(getContainer);
      if (idx >= 0) {
        openDialogStack.splice(idx, 1);
      }
      if (effectiveRestoreFocus && previousFocusRef.current?.isConnected) {
        const toRestore = previousFocusRef.current;
        window.setTimeout(() => {
          if (toRestore.isConnected) {
            toRestore.focus();
          }
        }, 0);
      }
    };
  }, [isEffectiveOpen, targetRef, initialFocusRef, closeOnEscape, effectiveRestoreFocus]);

  return targetRef;
}
