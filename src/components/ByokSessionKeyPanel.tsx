import React, { useState } from 'react';
import { CheckCircle2, Eye, EyeOff, KeyRound, ShieldAlert, Trash2 } from 'lucide-react';
import { useByokApiKey } from '../lib/byokKeyMemory';

interface ByokSessionKeyPanelProps {
  compact?: boolean;
  providerLabel?: string;
}

export const ByokSessionKeyPanel: React.FC<ByokSessionKeyPanelProps> = ({
  compact = false,
  providerLabel = 'Gemini or Custom AI',
}) => {
  const { apiKey, hasKey, setKey, clearKey } = useByokApiKey();
  const [draft, setDraft] = useState(apiKey);
  const [showKey, setShowKey] = useState(false);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draft.trim();
    if (!cleaned) return;
    setKey(cleaned);
    setDraft(cleaned);
  };

  const handleClear = () => {
    clearKey();
    setDraft('');
    setShowKey(false);
  };

  return (
    <div
      data-testid="byok-session-key-panel"
      className={`rounded-lg border ${
        hasKey
          ? 'bg-emerald-50/70 border-emerald-200'
          : 'bg-amber-50/80 border-amber-200'
      } ${compact ? 'p-2.5 space-y-2' : 'p-3.5 space-y-2.5'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
          {hasKey ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          ) : (
            <ShieldAlert className="w-3.5 h-3.5 text-amber-700 shrink-0" />
          )}
          <span>
            {hasKey
              ? `Session BYOK Key Active in Browser RAM (${providerLabel})`
              : `Enter Your ${providerLabel} API Key (Browser RAM Only)`}
          </span>
        </div>
        {hasKey && (
          <button
            type="button"
            data-testid="clear-byok-key-button"
            onClick={handleClear}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-md cursor-pointer"
          >
            <Trash2 className="w-3 h-3" />
            <span>Clear Key</span>
          </button>
        )}
      </div>

      <form onSubmit={handleSave} className="flex flex-wrap sm:flex-nowrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type={showKey ? 'text' : 'password'}
            data-testid="byok-api-key-input"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Paste your API key for this tab session..."
            className="w-full h-8 pl-8 pr-8 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
          />
          <button
            type="button"
            aria-label={showKey ? 'Hide API key' : 'Show API key'}
            onClick={() => setShowKey((prev) => !prev)}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>
        </div>
        <button
          type="submit"
          data-testid="save-byok-key-button"
          disabled={!draft.trim()}
          className="h-8 px-3 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
        >
          {hasKey ? 'Update Key' : 'Use Key in RAM'}
        </button>
      </form>

      <p className="text-[11px] text-slate-600 leading-relaxed">
        Held strictly in browser memory for this session and wiped automatically on sign-out or
        refresh—never stored in localStorage, cookies, or Firestore.
      </p>
    </div>
  );
};
