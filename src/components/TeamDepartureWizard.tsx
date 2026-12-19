import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ShieldAlert, UserMinus } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { appendByosCrmHistoryEventAsync } from '../lib/crmHistory';
import {
  DepartureBatchState,
  buildDepartureManifest,
  executeDepartureReassignmentBatch,
} from '../lib/teamDepartureBatch';
import {
  Activity,
  Company,
  Contact,
  CrmFileLink,
  Deal,
  Quote,
  WorkspaceMember,
} from '../types/crm';

interface TeamDepartureWizardProps {
  workspaceId: string;
  isAdmin: boolean;
  currentUid: string;
  workspaceMembers: WorkspaceMember[];
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities?: Activity[];
  quotes?: Quote[];
  fileLinks?: CrmFileLink[];
  byosConnected: boolean;
  actions: CrmActions;
}

const INTEGRITY_LABELS: Record<string, string> = {
  recordCountsMatch: 'Source & destination record counts match',
  relationshipsPreserved: 'Deal, contact & company relationships preserved',
  attachmentsLinked: 'Attachments remain linked to records',
  binaryAccessibilityVerified: 'Binary accessibility verified',
  creatorHistoryPreserved: 'Original creator & history attribution preserved',
  duplicateIdempotencyVerified: 'Duplicate & retry idempotency verified',
  partialBatchResumable: 'Partial-batch checkpoint resume supported',
  sourcePreservedUntilVerified: 'Source ownership preserved until full batch passes',
  byosAvailabilityConfirmed: 'BYOS storage availability confirmed',
};

export const TeamDepartureWizard: React.FC<TeamDepartureWizardProps> = ({
  workspaceId,
  isAdmin,
  currentUid,
  workspaceMembers,
  contacts,
  companies,
  deals,
  activities = [],
  quotes = [],
  fileLinks = [],
  byosConnected,
  actions,
}) => {
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const [departingUid, setDepartingUid] = useState('');
  const [replacementUid, setReplacementUid] = useState('');
  const [batchState, setBatchState] = useState<DepartureBatchState | null>(null);
  const [running, setRunning] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [emergencyOverride, setEmergencyOverride] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const staffCandidates = useMemo(
    () => workspaceMembers.filter((m) => m.uid !== currentUid && m.status === 'active'),
    [workspaceMembers, currentUid]
  );

  const replacementCandidates = useMemo(
    () => workspaceMembers.filter((m) => m.status === 'active' && m.uid !== departingUid),
    [workspaceMembers, departingUid]
  );

  const manifest = useMemo(() => {
    if (!departingUid) return null;
    return buildDepartureManifest({
      departingUid,
      contacts,
      companies,
      deals,
      activities,
      quotes,
      fileLinks,
    });
  }, [departingUid, contacts, companies, deals, activities, quotes, fileLinks]);

  if (!isAdmin) {
    return (
      <div className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs text-[#475569] dark:text-[#94A3B8]">
        Only Company Admins can initiate team member departure and BYOS record reassignment.
      </div>
    );
  }

  const handleRunBatch = async () => {
    if (!departingUid || !replacementUid || running) return;
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await executeDepartureReassignmentBatch({
        workspaceId,
        departingUid,
        replacementUid,
        byosAvailable: byosConnected,
        resumeState: batchState,
        contacts,
        companies,
        deals,
        activities,
        quotes,
        fileLinks,
        persistRecordUpdate: async (kind, id, nextOwnerUid) => {
          const patch = { ownerId: nextOwnerUid } as Record<string, unknown>;
          if (kind === 'contact') await actions.updateContact(id, patch as Partial<Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>);
          else if (kind === 'company') await actions.updateCompany(id, patch as Partial<Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>);
          else if (kind === 'deal') await actions.updateDeal(id, patch as Partial<Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>);
          else if (kind === 'activity') await actions.updateActivity(id, patch as Partial<Omit<Activity, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>);
          else if (kind === 'quote') await actions.updateQuote(id, patch as Partial<Omit<Quote, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>);
        },
      });
      setBatchState(outcome.state);
      if (outcome.state.status === 'paused_byos_unavailable') {
        setError(
          'BYOS storage is currently unavailable. Batch safely paused without modifying ownership or deactivating the member.'
        );
      } else if (outcome.canSafelyDeactivate) {
        await appendByosCrmHistoryEventAsync(
          workspaceId,
          {
            entityKind: 'team',
            entityId: outcome.state.batchId,
            entityLabel: `Reassignment Batch (${outcome.manifest.totalToReassign} records)`,
            action: 'Ownership Reassigned',
            actorUid: currentUid,
            timestampIso: new Date().toISOString(),
            details: `Transferred verified workspace records from ${departingUid} to ${replacementUid}. Original creator attribution preserved.`,
          },
          currentUid
        ).catch(() => undefined);
        setNotice('All 9 integrity checks passed. Ready to safely deactivate workspace membership.');
        setStep(5);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch reassignment failed.');
    } finally {
      setRunning(false);
    }
  };

  const handleDeactivateMember = async () => {
    if (!departingUid) return;
    if (!batchState?.integrity?.allPassed && !emergencyOverride) {
      setError('Complete verified reassignment or explicitly enable emergency override before deactivating.');
      return;
    }
    setDeactivating(true);
    setError(null);
    try {
      await actions.updateTeamMemberAccess(departingUid, { status: 'revoked' });
      setNotice(
        'Workspace membership deactivated. The user’s Firebase login account was NOT deleted, and their unused AI credits remain preserved on their workspace wallet with access disabled.'
      );
      setBatchState((prev) =>
        prev
          ? {
              ...prev,
              status: prev.integrity?.allPassed
                ? 'completed_deactivated'
                : 'completed_emergency_override',
            }
          : null
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to deactivate member.');
    } finally {
      setDeactivating(false);
    }
  };

  return (
    <div
      data-testid="team-departure-wizard"
      className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
            <UserMinus className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
            <span>Team Departure &amp; Safe Reassignment</span>
          </h3>
          <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
            5-step verified Strict BYOS handoff before deactivating workspace membership. Never globally deletes a user&apos;s login account.
          </p>
        </div>
        <span className="font-mono tabular-nums text-[11px] px-2 py-1 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
          Step {step} / 5
        </span>
      </div>

      {/* Step indicators */}
      <ol className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
        {['1. Initiate', '2. Inspect', '3. Replacement', '4. Reassign', '5. Deactivate'].map((lbl, idx) => {
          const sNum = (idx + 1) as 1 | 2 | 3 | 4 | 5;
          const active = step === sNum;
          const done = step > sNum;
          return (
            <li
              key={lbl}
              className={`px-2.5 py-1.5 rounded-[6px] border text-[11px] font-medium ${
                active
                  ? 'border-[#2563EB] bg-blue-50 dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD]'
                  : done
                    ? 'border-[#059669]/30 text-[#059669] dark:text-[#10B981]'
                    : 'border-[#E2E8F0] dark:border-[#1E293B] text-[#475569] dark:text-[#94A3B8]'
              }`}
            >
              {lbl}
            </li>
          );
        })}
      </ol>

      {error && (
        <div className="p-3 rounded-[6px] border border-[#E11D48]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-[#E11D48] dark:text-[#FB7185] flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-[6px] border border-[#059669]/30 bg-emerald-50 dark:bg-emerald-950/30 text-[#059669] dark:text-[#10B981] flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {step === 1 && (
        <div className="space-y-3">
          <label className="block font-medium text-slate-800 dark:text-[#F8FAFC]">
            Select departing staff member
          </label>
          <select
            value={departingUid}
            onChange={(e) => {
              setDepartingUid(e.target.value);
              setBatchState(null);
            }}
            className="w-full max-w-md h-9 px-3 studio-input rounded-[6px]"
          >
            <option value="">Choose a staff member…</option>
            {staffCandidates.map((m) => (
              <option key={m.uid} value={m.uid}>
                {m.displayName || m.email} ({m.email})
              </option>
            ))}
          </select>
          <div>
            <button
              type="button"
              disabled={!departingUid}
              onClick={() => setStep(2)}
              className="h-9 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              Inspect Records
            </button>
          </div>
        </div>
      )}

      {step === 2 && manifest && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 font-mono tabular-nums">
            <div className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B]">
              <p className="text-[11px] font-sans text-[#475569] dark:text-[#94A3B8]">Contacts</p>
              <p className="text-lg font-semibold">{manifest.ownedContacts.length}</p>
            </div>
            <div className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B]">
              <p className="text-[11px] font-sans text-[#475569] dark:text-[#94A3B8]">Companies</p>
              <p className="text-lg font-semibold">{manifest.ownedCompanies.length}</p>
            </div>
            <div className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B]">
              <p className="text-[11px] font-sans text-[#475569] dark:text-[#94A3B8]">Deals &amp; Quotes</p>
              <p className="text-lg font-semibold">
                {manifest.ownedDeals.length + manifest.ownedQuotes.length}
              </p>
            </div>
            <div className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B]">
              <p className="text-[11px] font-sans text-[#475569] dark:text-[#94A3B8]">Tasks &amp; Files</p>
              <p className="text-lg font-semibold">
                {manifest.ownedActivities.length + manifest.ownedAttachments.length}
              </p>
            </div>
          </div>
          <p className="text-[#475569] dark:text-[#94A3B8]">
            Assigned (non-owned) activities: <strong className="font-mono">{manifest.assignedActivities.length}</strong> · Historical creator attribution preserved on <strong className="font-mono">{manifest.createdByCount}</strong> records.
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={() => setStep(1)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button type="button" onClick={() => setStep(3)} className="h-8 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer">
              Choose Replacement
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="space-y-3">
          <label className="block font-medium text-slate-800 dark:text-[#F8FAFC]">
            Select replacement owner for reassigned BYOS records
          </label>
          <select
            value={replacementUid}
            onChange={(e) => setReplacementUid(e.target.value)}
            className="w-full max-w-md h-9 px-3 studio-input rounded-[6px]"
          >
            <option value="">Choose an active member…</option>
            {replacementCandidates.map((m) => (
              <option key={m.uid} value={m.uid}>
                {m.displayName || m.email} ({m.role === 'company_admin' ? 'Admin' : 'Staff'})
              </option>
            ))}
          </select>
          <div className="flex gap-2">
            <button type="button" onClick={() => setStep(2)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button
              type="button"
              disabled={!replacementUid}
              onClick={() => setStep(4)}
              className="h-8 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              Preview &amp; Reassign
            </button>
          </div>
        </div>
      )}

      {step === 4 && (
        <div className="space-y-3">
          <div className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] space-y-1">
            <p className="font-medium">
              BYOS Storage Status: {byosConnected ? 'Connected & Ready' : 'Unavailable (Batch will pause safely)'}
            </p>
            <p className="text-[#475569] dark:text-[#94A3B8]">
              Running this batch verifies all 9 integrity checks before allowing membership deactivation.
            </p>
          </div>

          {batchState?.integrity && (
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {Object.entries(batchState.integrity.checks).map(([key, passed]) => (
                <li
                  key={key}
                  className="px-2.5 py-1.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] flex items-center gap-2"
                >
                  {passed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#059669] dark:text-[#10B981] shrink-0" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-[#E11D48] dark:text-[#FB7185] shrink-0" />
                  )}
                  <span>{INTEGRITY_LABELS[key] || key}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setStep(3)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunBatch()}
              data-testid="departure-run-batch-btn"
              className="h-8 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              {running ? 'Verifying & Reassigning…' : 'Execute Verified Reassignment'}
            </button>
            <button
              type="button"
              onClick={() => setStep(5)}
              className="h-8 px-3 rounded-[6px] border border-amber-300 text-amber-800 dark:text-[#FCD34D] cursor-pointer"
            >
              Skip to Step 5 (Override)
            </button>
          </div>
        </div>
      )}

      {step === 5 && (
        <div className="space-y-3">
          {!batchState?.integrity?.allPassed && (
            <label className="flex items-start gap-2 p-3 rounded-[6px] border border-amber-300 bg-amber-50 dark:bg-[#451A03]/40 text-amber-950 dark:text-[#FCD34D] cursor-pointer">
              <input
                type="checkbox"
                checked={emergencyOverride}
                onChange={(e) => setEmergencyOverride(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong>Emergency Security Override:</strong> I understand BYOS reassignment has not completed verification and I still need to deactivate workspace access immediately.
              </span>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setStep(4)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button
              type="button"
              disabled={deactivating || (!batchState?.integrity?.allPassed && !emergencyOverride)}
              onClick={() => void handleDeactivateMember()}
              data-testid="departure-deactivate-btn"
              className="h-8 px-4 rounded-[6px] bg-[#E11D48] hover:bg-[#BE123C] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              {deactivating ? 'Deactivating…' : 'Deactivate Workspace Membership'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
