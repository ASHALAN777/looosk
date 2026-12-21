import React, { useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import type { CustomFieldDefinition } from '../types/crm';
import { getMergeTokenLabel, normalizeCanonicalTokenKey } from '../lib/outreachTemplates';

export interface MergeFieldChipEditorHandle {
  insertToken: (tokenKey: string) => void;
  focus: () => void;
}

interface MergeFieldChipEditorProps {
  value: string;
  onChange: (nextSerializedValue: string) => void;
  customFields?: CustomFieldDefinition[];
  multiline?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  testId?: string;
  className?: string;
  onFocus?: () => void;
}

const CHIP_ATTR = 'data-merge-key';
const TOKEN_REGEX = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function createChipElement(
  rawKey: string,
  customFields: CustomFieldDefinition[],
  onRemoveClick: (chipEl: HTMLElement) => void
): HTMLSpanElement {
  const key = normalizeCanonicalTokenKey(rawKey);
  const label = getMergeTokenLabel(key, customFields);

  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(CHIP_ATTR, key);
  chip.className =
    'inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 rounded-md text-[11px] font-medium bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD] border border-[#2563EB]/25 dark:border-[#3B82F6]/35 align-baseline select-none whitespace-nowrap leading-tight';

  const textNode = document.createTextNode(label);
  chip.appendChild(textNode);

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.setAttribute('aria-label', `Remove ${label}`);
  removeBtn.className =
    'ml-0.5 text-[#1D4ED8]/70 dark:text-[#93C5FD]/70 hover:text-[#1D4ED8] dark:hover:text-white cursor-pointer font-semibold leading-none';
  removeBtn.textContent = '×';
  removeBtn.addEventListener('mousedown', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  });
  removeBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onRemoveClick(chip);
  });
  chip.appendChild(removeBtn);

  return chip;
}

function serializeEditableNode(root: HTMLElement, multiline: boolean): string {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent || '').replace(/\u00A0/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }
    const el = node as HTMLElement;
    const chipKey = el.getAttribute(CHIP_ATTR);
    if (chipKey) {
      return `{{${chipKey}}}`;
    }
    if (el.tagName === 'BR') {
      return multiline ? '\n' : ' ';
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
    const inner = Array.from(el.childNodes).map(walk).join('');
    if (isBlock && multiline) {
      return `\n${inner}`;
    }
    return inner;
  };

  let out = Array.from(root.childNodes).map(walk).join('');
  if (!multiline) {
    out = out.replace(/[\r\n]+/g, ' ');
  } else {
    // Trim leading synthetic newline if browser wrapped first line in a div
    if (out.startsWith('\n') && root.firstChild && (root.firstChild as HTMLElement).tagName === 'DIV') {
      out = out.slice(1);
    }
  }
  return out;
}

function hydrateEditableNode(
  root: HTMLElement,
  serialized: string,
  customFields: CustomFieldDefinition[],
  multiline: boolean,
  onRemoveClick: (chipEl: HTMLElement) => void
): void {
  while (root.firstChild) {
    root.removeChild(root.firstChild);
  }
  if (!serialized) return;

  const normalized = multiline ? serialized : serialized.replace(/[\r\n]+/g, ' ');
  let lastIdx = 0;
  TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = TOKEN_REGEX.exec(normalized);

  const appendPlainSegment = (segment: string) => {
    if (!segment) return;
    if (!multiline) {
      root.appendChild(document.createTextNode(segment));
      return;
    }
    const lines = segment.split('\n');
    lines.forEach((line, idx) => {
      if (idx > 0) {
        root.appendChild(document.createElement('br'));
      }
      if (line) {
        root.appendChild(document.createTextNode(line));
      }
    });
  };

  while (match) {
    if (match.index > lastIdx) {
      appendPlainSegment(normalized.slice(lastIdx, match.index));
    }
    const chip = createChipElement(match[1], customFields, onRemoveClick);
    root.appendChild(chip);
    lastIdx = match.index + match[0].length;
    match = TOKEN_REGEX.exec(normalized);
  }

  if (lastIdx < normalized.length) {
    appendPlainSegment(normalized.slice(lastIdx));
  }
}

export const MergeFieldChipEditor = React.forwardRef<
  MergeFieldChipEditorHandle,
  MergeFieldChipEditorProps
>(
  (
    {
      value,
      onChange,
      customFields = [],
      multiline = false,
      placeholder = '',
      ariaLabel,
      testId,
      className = '',
      onFocus,
    },
    ref
  ) => {
    const editorRef = useRef<HTMLDivElement | null>(null);
    const savedRangeRef = useRef<Range | null>(null);
    const lastSerializedRef = useRef<string | null>(null);
    const customFieldsRef = useRef<CustomFieldDefinition[]>(customFields);
    customFieldsRef.current = customFields;

    const emitCurrent = useCallback(() => {
      const root = editorRef.current;
      if (!root) return;
      const serialized = serializeEditableNode(root, multiline);
      lastSerializedRef.current = serialized;
      onChange(serialized);
    }, [multiline, onChange]);

    const handleRemoveChip = useCallback(
      (chipEl: HTMLElement) => {
        chipEl.remove();
        emitCurrent();
        editorRef.current?.focus();
      },
      [emitCurrent]
    );

    const saveSelection = useCallback(() => {
      const root = editorRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (root.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange();
      }
    }, []);

    // Re-hydrate DOM only when external value differs from latest local edit
    useEffect(() => {
      const root = editorRef.current;
      if (!root) return;
      if (lastSerializedRef.current === value) return;
      lastSerializedRef.current = value;
      hydrateEditableNode(root, value, customFieldsRef.current, multiline, handleRemoveChip);
    }, [value, multiline, handleRemoveChip]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editorRef.current?.focus();
        },
        insertToken: (rawKey: string) => {
          const root = editorRef.current;
          if (!root) return;
          const chip = createChipElement(rawKey, customFieldsRef.current, handleRemoveChip);
          const trailingSpace = document.createTextNode(' ');

          root.focus();
          const sel = window.getSelection();
          let range: Range | null = null;
          if (savedRangeRef.current && root.contains(savedRangeRef.current.commonAncestorContainer)) {
            range = savedRangeRef.current.cloneRange();
          } else if (sel && sel.rangeCount > 0 && root.contains(sel.getRangeAt(0).commonAncestorContainer)) {
            range = sel.getRangeAt(0).cloneRange();
          }

          if (range) {
            range.deleteContents();
            range.insertNode(trailingSpace);
            range.insertNode(chip);
            range.setStartAfter(trailingSpace);
            range.setEndAfter(trailingSpace);
            sel?.removeAllRanges();
            sel?.addRange(range);
            savedRangeRef.current = range.cloneRange();
          } else {
            // Append cleanly with a space if previous text doesn't end in whitespace
            const lastText = root.lastChild?.textContent || '';
            if (root.childNodes.length > 0 && lastText && !/\s$/.test(lastText)) {
              root.appendChild(document.createTextNode(' '));
            }
            root.appendChild(chip);
            root.appendChild(trailingSpace);
            const endRange = document.createRange();
            endRange.setStartAfter(trailingSpace);
            endRange.collapse(true);
            sel?.removeAllRanges();
            sel?.addRange(endRange);
            savedRangeRef.current = endRange.cloneRange();
          }

          emitCurrent();
        },
      }),
      [emitCurrent, handleRemoveChip]
    );

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!multiline && e.key === 'Enter') {
        e.preventDefault();
        return;
      }
      if (multiline && e.key === 'Enter') {
        e.preventDefault();
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const br = document.createElement('br');
        range.insertNode(br);
        range.setStartAfter(br);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        savedRangeRef.current = range.cloneRange();
        emitCurrent();
      }
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
      e.preventDefault();
      const plain = e.clipboardData.getData('text/plain');
      if (!plain) return;
      const sanitized = multiline ? plain : plain.replace(/[\r\n]+/g, ' ');
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      range.deleteContents();

      if (multiline && sanitized.includes('\n')) {
        const frag = document.createDocumentFragment();
        const lines = sanitized.split('\n');
        let lastNode: Node | null = null;
        lines.forEach((line, idx) => {
          if (idx > 0) {
            const br = document.createElement('br');
            frag.appendChild(br);
            lastNode = br;
          }
          if (line) {
            const txt = document.createTextNode(line);
            frag.appendChild(txt);
            lastNode = txt;
          }
        });
        range.insertNode(frag);
        if (lastNode) {
          range.setStartAfter(lastNode);
          range.collapse(true);
        }
      } else {
        const txt = document.createTextNode(sanitized);
        range.insertNode(txt);
        range.setStartAfter(txt);
        range.collapse(true);
      }

      sel.removeAllRanges();
      sel.addRange(range);
      savedRangeRef.current = range.cloneRange();
      emitCurrent();
    };

    const isEmpty = !value || value.replace(/\s+/g, '').length === 0;

    return (
      <div className="relative">
        {isEmpty && placeholder && (
          <span
            aria-hidden="true"
            className={`pointer-events-none select-none absolute text-slate-400 dark:text-slate-500 ${
              multiline ? 'left-3 top-2.5 text-sm' : 'left-3 top-1/2 -translate-y-1/2 text-sm truncate right-3'
            }`}
          >
            {placeholder}
          </span>
        )}
        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline={multiline}
          aria-label={ariaLabel}
          data-testid={testId}
          onInput={() => {
            saveSelection();
            emitCurrent();
          }}
          onKeyUp={saveSelection}
          onMouseUp={saveSelection}
          onFocus={() => {
            saveSelection();
            onFocus?.();
          }}
          onBlur={saveSelection}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          className={`w-full rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface outline-none focus:ring-2 focus:ring-[#2563EB]/25 focus:border-[#2563EB] dark:focus:border-[#3B82F6] transition-colors ${
            multiline
              ? 'min-h-[240px] max-h-[520px] overflow-y-auto px-3 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap break-words'
              : 'min-h-[36px] px-3 py-1.5 text-[13px] leading-6 whitespace-nowrap overflow-x-auto no-scrollbar'
          } ${className}`}
        />
      </div>
    );
  }
);

MergeFieldChipEditor.displayName = 'MergeFieldChipEditor';
