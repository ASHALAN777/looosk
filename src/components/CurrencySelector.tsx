import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import {
  CurrencyDefinition,
  getCurrencyMeta,
  getSortedCurrencies,
  normalizeCurrencyCode,
} from '../utils/currency';

interface CurrencySelectorProps {
  value: string;
  onChange: (code: string) => void;
  baseCurrency?: string;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  className?: string;
}

export const CurrencySelector: React.FC<CurrencySelectorProps> = ({
  value,
  onChange,
  baseCurrency = 'USD',
  disabled = false,
  id,
  ariaLabel = 'Select currency',
  className = '',
}) => {
  const normalizedValue = normalizeCurrencyCode(value, baseCurrency || 'USD');
  const normalizedBase = normalizeCurrencyCode(baseCurrency || 'USD', 'USD');
  const selectedMeta = useMemo(() => getCurrencyMeta(normalizedValue), [normalizedValue]);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { pinned, others } = useMemo(
    () => getSortedCurrencies(normalizedBase),
    [normalizedBase]
  );

  const { filteredPinned, filteredOthers, flatList } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (c: CurrencyDefinition) => {
      if (!q) return true;
      return (
        c.code.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.symbol.toLowerCase().includes(q)
      );
    };
    const fp = pinned.filter(matches);
    const fo = others.filter(matches);
    return {
      filteredPinned: fp,
      filteredOthers: fo,
      flatList: [...fp, ...fo],
    };
  }, [pinned, others, query]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [open]);

  const handleSelect = (code: string) => {
    onChange(code);
    setOpen(false);
    setQuery('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        if (!disabled) {
          e.preventDefault();
          setOpen(true);
        }
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setQuery('');
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (flatList.length === 0 ? 0 : (prev + 1) % flatList.length));
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        flatList.length === 0 ? 0 : (prev - 1 + flatList.length) % flatList.length
      );
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = flatList[activeIndex];
      if (chosen) {
        handleSelect(chosen.code);
      }
    }
  };

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  let runningIdx = 0;

  const renderOption = (item: CurrencyDefinition) => {
    const idx = runningIdx++;
    const isSelected = item.code === normalizedValue;
    const isHighlighted = idx === activeIndex;
    const isBase = item.code === normalizedBase;

    return (
      <button
        key={item.code}
        type="button"
        role="option"
        aria-selected={isSelected}
        data-idx={idx}
        onMouseEnter={() => setActiveIndex(idx)}
        onClick={() => handleSelect(item.code)}
        className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
          isHighlighted
            ? 'bg-[#EFF6FF] dark:bg-blue-950/60 text-[#1E3A8A] dark:text-blue-300'
            : isSelected
              ? 'bg-[#F4F7FA] dark:bg-slate-800 text-[#0F172A] dark:text-slate-100'
              : 'text-[#334155] dark:text-slate-300 hover:bg-[#F4F7FA] dark:hover:bg-slate-800'
        }`}
      >
        <div className="min-w-0 flex items-center gap-2">
          <span className="font-mono font-semibold text-[#0F172A] dark:text-slate-100 shrink-0">{item.code}</span>
          <span className="text-[#64748B] dark:text-slate-400 shrink-0">({item.symbol})</span>
          <span className="truncate text-[#475569] dark:text-slate-300">— {item.name}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isBase && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono text-[#2563EB] dark:text-blue-400 bg-[#EFF6FF] dark:bg-blue-950/60 rounded">
              Base
            </span>
          )}
          {item.minorUnit !== 2 && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono bg-[#F4F7FA] dark:bg-slate-800 text-[#64748B] dark:text-slate-400 rounded">
              {item.minorUnit}d
            </span>
          )}
          {isSelected && <Check className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400" />}
        </div>
      </button>
    );
  };

  return (
    <div ref={containerRef} className={`relative ${className}`} onKeyDown={handleKeyDown}>
      <button
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen((prev) => !prev)}
        className="studio-input w-full h-9 px-3 text-sm text-[#0F172A] dark:text-slate-100 flex items-center justify-between gap-2 disabled:bg-[#F1F5F9] dark:disabled:bg-slate-800 disabled:text-[#64748B] dark:disabled:text-slate-500 disabled:cursor-not-allowed cursor-pointer"
      >
        <span className="truncate text-left">
          <span className="font-mono font-semibold">{selectedMeta.code}</span>{' '}
          <span className="text-[#64748B] dark:text-slate-400">({selectedMeta.symbol})</span>{' '}
          <span className="text-[#475569] dark:text-slate-300">— {selectedMeta.name}</span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-[#94A3B8] dark:text-slate-400 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="studio-animate-in absolute left-0 right-0 mt-1 min-w-[280px] z-50 bg-white dark:bg-slate-900 border border-[rgba(15,23,42,0.08)] dark:border-slate-800 rounded-xl shadow-xl overflow-hidden flex flex-col">
          <div className="p-2 border-b border-[rgba(15,23,42,0.06)] dark:border-slate-800 bg-[#F4F7FA] dark:bg-slate-950/60">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#94A3B8] dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search ISO code, symbol, or currency..."
                className="studio-input w-full h-8 pl-8 pr-2.5 text-xs text-[#0F172A] dark:text-slate-100"
              />
            </div>
          </div>

          <div ref={listRef} role="listbox" className="max-h-64 overflow-y-auto py-1">
            {flatList.length === 0 ? (
              <div className="px-3 py-4 text-xs text-[#64748B] dark:text-slate-400 text-center">
                No matching ISO 4217 currency found.
              </div>
            ) : (
              <>
                {filteredPinned.length > 0 && (
                  <div>
                    <div className="px-3 py-1 text-[10px] font-mono text-[#64748B] dark:text-slate-400 bg-[#F4F7FA] dark:bg-slate-950/40">
                      Pinned &amp; Common
                    </div>
                    {filteredPinned.map(renderOption)}
                  </div>
                )}
                {filteredOthers.length > 0 && (
                  <div>
                    <div className="px-3 py-1 text-[10px] font-mono text-[#64748B] dark:text-slate-400 bg-[#F4F7FA] dark:bg-slate-950/40 border-t border-[rgba(15,23,42,0.06)] dark:border-slate-800">
                      All ISO 4217 Currencies
                    </div>
                    {filteredOthers.map(renderOption)}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
