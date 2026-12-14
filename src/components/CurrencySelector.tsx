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
            ? 'bg-blue-50 text-blue-900'
            : isSelected
              ? 'bg-slate-50 text-slate-900'
              : 'text-slate-700 hover:bg-slate-50'
        }`}
      >
        <div className="min-w-0 flex items-center gap-2">
          <span className="font-mono font-semibold text-slate-900 shrink-0">{item.code}</span>
          <span className="text-slate-500 shrink-0">({item.symbol})</span>
          <span className="truncate text-slate-700">— {item.name}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isBase && (
            <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-slate-100 text-slate-700 rounded">
              Base
            </span>
          )}
          {item.minorUnit !== 2 && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono bg-slate-100 text-slate-600 rounded">
              {item.minorUnit}d
            </span>
          )}
          {isSelected && <Check className="w-3.5 h-3.5 text-blue-600" />}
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
        className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg bg-white text-slate-900 flex items-center justify-between gap-2 hover:border-slate-300 focus:outline-none focus:border-blue-600 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed cursor-pointer"
      >
        <span className="truncate text-left">
          <span className="font-mono font-semibold">{selectedMeta.code}</span>{' '}
          <span className="text-slate-500">({selectedMeta.symbol})</span>{' '}
          <span className="text-slate-700">— {selectedMeta.name}</span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-slate-400 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="absolute left-0 right-0 mt-1 min-w-[280px] z-50 bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden flex flex-col">
          <div className="p-2 border-b border-slate-100 bg-slate-50/70">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search ISO code, symbol, or currency..."
                className="w-full h-8 pl-8 pr-2.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          <div ref={listRef} role="listbox" className="max-h-64 overflow-y-auto py-1">
            {flatList.length === 0 ? (
              <div className="px-3 py-4 text-xs text-slate-500 text-center">
                No matching ISO 4217 currency found.
              </div>
            ) : (
              <>
                {filteredPinned.length > 0 && (
                  <div>
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 bg-slate-50/60">
                      Pinned &amp; Common
                    </div>
                    {filteredPinned.map(renderOption)}
                  </div>
                )}
                {filteredOthers.length > 0 && (
                  <div>
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 bg-slate-50/60 border-t border-slate-100">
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
