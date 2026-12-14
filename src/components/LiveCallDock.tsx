import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Minimize2, Pause, Phone, Play, RotateCcw, X } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { Contact, Deal, FIELD_LIMITS } from '../types/crm';
import { offsetDaysISO, todayISO } from '../utils/formatters';

interface LiveCallDockProps {
  open: boolean;
  onToggleOpen: (open: boolean) => void;
  contacts: Contact[];
  deals: Deal[];
  actions: CrmActions;
}

const CALL_OUTCOMES = [
  'Connected',
  'Left Voicemail',
  'No Answer',
  'Demo Booked',
  'Follow-Up Needed',
] as const;

function formatTimer(totalSec: number): string {
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const LiveCallDock: React.FC<LiveCallDockProps> = ({
  open,
  onToggleOpen,
  contacts,
  deals,
  actions,
}) => {
  const [running, setRunning] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [contactId, setContactId] = useState('');
  const [dealId, setDealId] = useState('');
  const [outcome, setOutcome] = useState<string>('Connected');
  const [notes, setNotes] = useState('');
  const [createFollowUp, setCreateFollowUp] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [running]);

  const selectedContact = useMemo(
    () => contacts.find((c) => c.id === contactId) || null,
    [contacts, contactId]
  );

  const openDeals = useMemo(() => deals.filter((d) => d.status === 'Open'), [deals]);

  const handleSelectContact = (nextId: string) => {
    setContactId(nextId);
    if (!nextId) return;
    const matchedDeal = openDeals.find((d) => d.contactId === nextId);
    if (matchedDeal) {
      setDealId(matchedDeal.id);
    }
  };

  const handleSaveCall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!notes.trim() && !selectedContact && !dealId) return;

    setSaving(true);
    setSavedNotice(null);
    try {
      const targetDeal = deals.find((d) => d.id === dealId) || null;
      const durationLabel = elapsedSec > 0 ? ` (${formatTimer(elapsedSec)})` : '';
      const contactName = selectedContact
        ? `${selectedContact.firstName} ${selectedContact.lastName}`
        : targetDeal?.contactName || '';

      await actions.createActivity({
        type: 'Call',
        subject: `Call${contactName ? ` with ${contactName}` : ''} — ${outcome}${durationLabel}`,
        body: notes.trim() || `Logged quick call (${outcome}).`,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome,
        contactId: selectedContact?.id || targetDeal?.contactId || '',
        contactName,
        companyId: selectedContact?.companyId || targetDeal?.companyId || '',
        companyName: selectedContact?.companyName || targetDeal?.companyName || '',
        dealId: targetDeal?.id || '',
        dealTitle: targetDeal?.title || '',
      });

      if (selectedContact) {
        await actions.updateContact(selectedContact.id, { lastContactedAt: todayISO() });
      }

      if (createFollowUp) {
        await actions.createActivity({
          type: 'Task',
          subject: `Follow up with ${contactName || targetDeal?.title || 'lead'}`,
          body: notes.trim() ? `From call notes: ${notes.trim().slice(0, 300)}` : '',
          status: 'Open',
          priority: 'Medium',
          dueDate: offsetDaysISO(2),
          outcome: '',
          contactId: selectedContact?.id || targetDeal?.contactId || '',
          contactName,
          companyId: selectedContact?.companyId || targetDeal?.companyId || '',
          companyName: selectedContact?.companyName || targetDeal?.companyName || '',
          dealId: targetDeal?.id || '',
          dealTitle: targetDeal?.title || '',
        });
      }

      setRunning(false);
      setElapsedSec(0);
      setNotes('');
      setSavedNotice('Call logged to timeline.');
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = window.setTimeout(() => setSavedNotice(null), 2500);
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <div className="fixed bottom-4 right-4 z-40">
        <button
          type="button"
          onClick={() => onToggleOpen(true)}
          className="h-10 px-3.5 bg-slate-900 hover:bg-slate-800 text-white border border-slate-700 rounded-xl shadow-lg inline-flex items-center gap-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Phone className="w-3.5 h-3.5 text-emerald-400" />
          <span>Live Call Log</span>
          {elapsedSec > 0 && (
            <span className="font-mono tabular-nums text-emerald-300">
              {formatTimer(elapsedSec)}
            </span>
          )}
        </button>
      </div>
    );
  }

  return (
    <div className="fixed bottom-4 right-4 z-40 w-[calc(100vw-2rem)] max-w-sm max-h-[85vh] bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col">
      <div className="shrink-0 px-4 py-2.5 bg-slate-900 text-white flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Phone className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-xs font-semibold truncate">Live Call Scratchpad</span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="text-xs font-mono tabular-nums text-emerald-300 mr-1">
            {formatTimer(elapsedSec)}
          </span>
          <button
            type="button"
            onClick={() => setRunning((r) => !r)}
            aria-label={running ? 'Pause call timer' : 'Start call timer'}
            className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded cursor-pointer"
          >
            {running ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => {
              setRunning(false);
              setElapsedSec(0);
            }}
            aria-label="Reset call timer"
            className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onToggleOpen(false)}
            aria-label="Minimize call dock"
            className="p-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded cursor-pointer"
          >
            <Minimize2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setRunning(false);
              onToggleOpen(false);
            }}
            aria-label="Close call dock"
            className="p-1 text-slate-400 hover:text-white hover:bg-slate-800 rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <form onSubmit={handleSaveCall} className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-2.5">
        <div className="grid grid-cols-2 gap-2">
          <select
            value={contactId}
            onChange={(e) => handleSelectContact(e.target.value)}
            aria-label="Select contact for call"
            className="h-8 px-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
          >
            <option value="">Contact (optional)</option>
            {contacts.slice(0, 80).map((c) => (
              <option key={c.id} value={c.id}>
                {c.firstName} {c.lastName}
              </option>
            ))}
          </select>

          <select
            value={dealId}
            onChange={(e) => setDealId(e.target.value)}
            aria-label="Select deal for call"
            className="h-8 px-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
          >
            <option value="">Deal (optional)</option>
            {openDeals.slice(0, 80).map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </select>
        </div>

        <select
          value={outcome}
          onChange={(e) => setOutcome(e.target.value)}
          aria-label="Call outcome"
          className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
        >
          {CALL_OUTCOMES.map((o) => (
            <option key={o} value={o}>
              Outcome: {o}
            </option>
          ))}
        </select>

        <textarea
          rows={3}
          maxLength={FIELD_LIMITS.activityBody}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Type live call takeaways, pricing objections, or next steps..."
          className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
        />

        <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
          <input
            type="checkbox"
            checked={createFollowUp}
            onChange={(e) => setCreateFollowUp(e.target.checked)}
            className="rounded border-slate-300"
          />
          <span>Auto-create follow-up task in 2 days</span>
        </label>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-xs font-medium text-emerald-700 truncate">
            {savedNotice || ''}
          </span>
          <button
            type="submit"
            disabled={saving || (!notes.trim() && !selectedContact && !dealId)}
            className="h-8 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{saving ? 'Logging...' : 'Save Call'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
