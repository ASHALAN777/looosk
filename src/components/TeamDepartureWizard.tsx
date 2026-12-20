import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ShieldAlert, Sparkles, UserMinus } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AiHandoverPreview,
  executeDepartureAiHandover,
  previewDepartureAiHandover,
} from '../lib/aiJobClient';
import { appendByosCrmHistoryEventAsync } from '../lib/crmHistory';
import {
  AiHandoverExecutionState,
  DepartureBatchState,
  buildDepartureManifest,
  computeManifestSha256,
  executeDepartureReassignmentBatch,
  reconcileDepartureCheckpoint,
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
  const [handoverOpId, setHandoverOpId] = useState('');
  const [aiPreview, setAiPreview] = useState<AiHandoverPreview | null>(null);
  const [aiPreviewLoading, setAiPreviewLoading] = useState(false);
  const [aiPreviewError, setAiPreviewError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [retryingAi, setRetryingAi] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [emergencyOverride, setEmergencyOverride] = useState(false);
  const [suspensionReason, setSuspensionReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const getCheckpointStorageKey = useCallback(
    (memberUid: string) => `veylo_departure_cp:${workspaceId}:${memberUid}`,
    [workspaceId]
  );

  const saveSupplementaryCheckpoint = useCallback(
    (memberUid: string, state: DepartureBatchState | null) => {
      try {
        if (!memberUid || !state) return;
        window.localStorage.setItem(getCheckpointStorageKey(memberUid), JSON.stringify(state));
      } catch {
        // Local checkpoint is supplementary only — cross-device recovery reconstructs from BYOS
      }
    },
    [getCheckpointStorageKey]
  );

  const clearSupplementaryCheckpoint = useCallback(
    (memberUid: string) => {
      try {
        if (!memberUid) return;
        window.localStorage.removeItem(getCheckpointStorageKey(memberUid));
      } catch {
        // Ignore storage errors
      }
    },
    [getCheckpointStorageKey]
  );

  const readSupplementaryCheckpoint = useCallback(
    (memberUid: string): DepartureBatchState | null => {
      try {
        const raw = window.localStorage.getItem(getCheckpointStorageKey(memberUid));
        if (!raw) return null;
        return JSON.parse(raw) as DepartureBatchState;
      } catch {
        return null;
      }
    },
    [getCheckpointStorageKey]
  );

  const staffCandidates = useMemo(
    () =>
      workspaceMembers.filter(
        (m) => m.uid !== currentUid && (m.status === 'active' || m.handoverPending === true)
      ),
    [workspaceMembers, currentUid]
  );

  const selectedDepartingMember = useMemo(
    () => workspaceMembers.find((m) => m.uid === departingUid) || null,
    [workspaceMembers, departingUid]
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

  const loadAiPreview = useCallback(async () => {
    if (!isAdmin || !workspaceId || !departingUid) {
      setAiPreview(null);
      setAiPreviewError(null);
      return;
    }
    setAiPreviewLoading(true);
    setAiPreviewError(null);
    try {
      const preview = await previewDepartureAiHandover(workspaceId, {
        sourceUid: departingUid,
        recipientUid: replacementUid || undefined,
      });
      setAiPreview(preview);
    } catch (err) {
      setAiPreviewError(
        err instanceof Error ? err.message : 'Unable to preview AI credit handover.'
      );
    } finally {
      setAiPreviewLoading(false);
    }
  }, [isAdmin, workspaceId, departingUid, replacementUid]);

  useEffect(() => {
    if (step >= 2 && departingUid) {
      void loadAiPreview();
    }
  }, [step, departingUid, replacementUid, loadAiPreview]);

  if (!isAdmin) {
    return (
      <div className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs text-[#475569] dark:text-[#94A3B8]">
        Only Company Admins can initiate team member departure and BYOS record reassignment.
      </div>
    );
  }

  const getStableOperationId = () => {
    if (selectedDepartingMember?.handoverOperationId) {
      if (handoverOpId !== selectedDepartingMember.handoverOperationId) {
        setHandoverOpId(selectedDepartingMember.handoverOperationId);
      }
      return selectedDepartingMember.handoverOperationId;
    }
    if (handoverOpId) return handoverOpId;
    const generated = `dep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    setHandoverOpId(generated);
    return generated;
  };

  const executeAiTransferStep = async (opts: {
    operationId: string;
    crmIntegrityPassed: boolean;
    manifestHash?: string;
  }): Promise<AiHandoverExecutionState> => {
    if (opts.crmIntegrityPassed && manifest) {
      await actions.recordDepartureCrmVerified({
        departingUid,
        replacementUid,
        operationId: opts.operationId,
        manifestHash: opts.manifestHash || computeManifestSha256(manifest),
      });
    }
    const res = await executeDepartureAiHandover(workspaceId, {
      sourceUid: departingUid,
      recipientUid: replacementUid,
      operationId: opts.operationId,
      crmIntegrityPassed: opts.crmIntegrityPassed,
    });
    return {
      status: res.status,
      operationId: res.operationId,
      transferredCredits: res.transferredCredits,
      sourceRemainingAfter: res.sourceEligibleBalanceAfter,
      recipientRemainingAfter: res.recipientBalanceAfter,
      error: null,
    };
  };

  const handleRunBatch = async () => {
    if (!departingUid || !replacementUid || running) return;
    if (departingUid === replacementUid) {
      setError('Departing employee and replacement employee must be different.');
      return;
    }
    if (aiPreview?.blocked) {
      setError(
        aiPreview.blockReason ||
          'AI credit handover is currently blocked. Resolve active AI reservations or holds before proceeding.'
      );
      return;
    }

    const replacementMember = workspaceMembers.find((m) => m.uid === replacementUid);
    const replacementName =
      replacementMember?.displayName || replacementMember?.email || replacementUid;

    setRunning(true);
    setError(null);
    setNotice(null);
    const stableOpId = batchState?.batchId || getStableOperationId();

    try {
      const outcome = await executeDepartureReassignmentBatch({
        batchId: stableOpId,
        workspaceId,
        departingUid,
        replacementUid,
        replacementName,
        byosAvailable: byosConnected,
        requireReadbackVerification: true,
        resumeState: batchState,
        contacts,
        companies,
        deals,
        activities,
        quotes,
        fileLinks,
        persistRecordUpdate: async (kind, id, nextOwnerUid) => {
          await actions.reassignRecordForDeparture({
            kind,
            id,
            departingUid,
            nextOwnerUid,
            nextOwnerName: replacementName,
          });
        },
        verifyPersistedSnapshot: () => actions.persistAndVerifyDepartureSnapshot(),
        verifyAttachmentBinary: (fileLink) => actions.verifyDepartureAttachmentBinary(fileLink),
        executeAiHandover: async ({ batchId, manifestHash }) =>
          executeAiTransferStep({ operationId: batchId, crmIntegrityPassed: true, manifestHash }),
      });

      setBatchState(outcome.state);
      saveSupplementaryCheckpoint(departingUid, outcome.state);
      if (outcome.state.status === 'paused_byos_unavailable') {
        setError(
          'BYOS storage is currently unavailable. Batch safely paused without modifying CRM ownership, AI credits, or member access.'
        );
      } else if (!outcome.state.integrity?.allPassed) {
        const failed = outcome.state.integrity?.failedChecks || [];
        setError(
          outcome.state.lastError ||
            `CRM persistence verification failed (${failed.join(', ')}). AI credits were NOT transferred and departing member remains active. Resolve the issue and retry safely.`
        );
      } else if (outcome.state.integrity?.allPassed && outcome.state.aiHandover?.status === 'failed') {
        setError(
          outcome.state.aiHandover.error ||
            'BYOS CRM records passed verification, but AI credit handover failed. Resolve any issue and retry AI handover before deactivating.'
        );
      } else if (outcome.canSafelyDeactivate) {
        const aiSummary =
          outcome.state.aiHandover?.status === 'transferred'
            ? `Transferred ${outcome.state.aiHandover.transferredCredits} unused AI credits to replacement wallet (departing eligible balance = 0).`
            : 'No eligible unused AI credits required transfer.';
        await Promise.allSettled([
          appendByosCrmHistoryEventAsync(
            workspaceId,
            {
              entityKind: 'team',
              entityId: outcome.state.batchId,
              entityLabel: `Reassignment & AI Handover Batch (${outcome.manifest.totalToReassign} records)`,
              action: 'Ownership & AI Credits Reassigned',
              actorUid: currentUid,
              timestampIso: new Date().toISOString(),
              details: `Transferred verified workspace records from ${departingUid} to ${replacementUid}. ${aiSummary} Original creator and purchaser attribution preserved.`,
            },
            currentUid
          ),
          actions.recordAuditLog({
            action: 'OWNERSHIP_TRANSFERRED',
            entityType: 'team',
            entityId: outcome.state.batchId,
            entityName: `Departure Handover (${outcome.manifest.totalToReassign} records)`,
            metadata: {
              departingUid,
              replacementUid,
              totalRecords: outcome.manifest.totalToReassign,
              contacts: outcome.updatedCounts.contacts,
              companies: outcome.updatedCounts.companies,
              deals: outcome.updatedCounts.deals,
              activities: outcome.updatedCounts.activities,
              quotes: outcome.updatedCounts.quotes,
              attachments: outcome.updatedCounts.attachments,
              aiTransferred: outcome.state.aiHandover?.transferredCredits ?? 0,
            },
          }),
        ]);
        await loadAiPreview();
        setNotice(
          outcome.state.aiHandover?.status === 'transferred'
            ? `All 9 CRM integrity checks passed (read-back verified) and ${outcome.state.aiHandover.transferredCredits} AI credits transferred cleanly. Ready to deactivate workspace membership.`
            : 'All 9 CRM integrity checks passed (read-back verified, 0 eligible AI credits to transfer). Ready to deactivate workspace membership.'
        );
        setStep(5);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch reassignment failed.');
    } finally {
      setRunning(false);
    }
  };

  const handleRetryAiHandoverOnly = async () => {
    if (!departingUid || !replacementUid || !batchState?.integrity?.allPassed || retryingAi) return;
    setRetryingAi(true);
    setError(null);
    setNotice(null);
    const stableOpId = batchState.batchId || getStableOperationId();
    try {
      const aiRes = await executeAiTransferStep({
        operationId: stableOpId,
        crmIntegrityPassed: true,
      });
      setBatchState((prev) => (prev ? { ...prev, aiHandover: aiRes } : prev));
      await loadAiPreview();
      setNotice(
        aiRes.status === 'transferred'
          ? `AI credit handover completed (${aiRes.transferredCredits} credits transferred). Ready to deactivate membership.`
          : 'AI credit handover verified (0 eligible credits). Ready to deactivate membership.'
      );
      setStep(5);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI credit handover retry failed.');
    } finally {
      setRetryingAi(false);
    }
  };

  const handleDeactivateMember = async () => {
    if (!departingUid) return;
    if (replacementUid && departingUid === replacementUid) {
      setError('Departing member and replacement owner must be different users.');
      return;
    }
    const aiCompleted =
      batchState?.aiHandover?.status === 'transferred' ||
      batchState?.aiHandover?.status === 'not_applicable';

    // Strict verified completion path
    if (batchState?.integrity?.allPassed && aiCompleted) {
      setDeactivating(true);
      setError(null);
      try {
        const stableOpId = selectedDepartingMember?.handoverOperationId || batchState.batchId || getStableOperationId();
        const completeResult = await actions.completeDepartureHandover({
          memberUid: departingUid,
          operationId: stableOpId,
          crmIntegrityPassed: true,
          aiHandoverStatus: batchState.aiHandover!.status as 'transferred' | 'not_applicable',
          replacementUid: replacementUid || null,
        });
        clearSupplementaryCheckpoint(departingUid);
        if (completeResult?.auditRecorded !== false && !completeResult?.deduplicated) {
          await actions.recordAuditLog({
            action: 'DEPARTURE_HANDOVER_COMPLETED',
            entityType: 'team',
            entityId: stableOpId,
            entityName: `Departure completed for ${departingUid}`,
            metadata: {
              actorUid: currentUid,
              departingUid,
              replacementUid,
              operationId: stableOpId,
              aiTransferred: batchState.aiHandover?.transferredCredits ?? 0,
              timestampIso: new Date().toISOString(),
            },
          });
        }
        const aiMsg =
          batchState.aiHandover?.status === 'transferred'
            ? `${batchState.aiHandover.transferredCredits} unused AI credits were transferred to the replacement employee (departing balance is now 0) with original purchaser provenance preserved.`
            : 'No eligible unused AI credits remained to transfer (departing balance is 0).';

        setNotice(
          `Workspace membership deactivated and handover verified complete. ${aiMsg} The user’s Firebase login account was NOT deleted.`
        );
        setBatchState((prev) =>
          prev
            ? {
                ...prev,
                status: 'completed_deactivated',
              }
            : null
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to finalize departure handover.');
      } finally {
        setDeactivating(false);
      }
      return;
    }

    // Emergency access suspension path: suspends access ONLY, never transfers AI credits, preserves handover as pending
    if (!emergencyOverride) {
      setError(
        'Complete verified BYOS CRM & AI credit handover, or explicitly enable Emergency Access Suspension with a written reason.'
      );
      return;
    }
    const cleanReason = suspensionReason.trim();
    if (cleanReason.length < 3) {
      setError('A written reason (at least 3 characters) is required for emergency access suspension.');
      return;
    }

    setDeactivating(true);
    setError(null);
    try {
      const stableOpId = selectedDepartingMember?.handoverOperationId || batchState?.batchId || getStableOperationId();
      const nowIso = new Date().toISOString();
      const suspendResult = await actions.emergencySuspendMember({
        memberUid: departingUid,
        operationId: stableOpId,
        reason: cleanReason,
        replacementUid: replacementUid || null,
      });
      const authoritativeOpId = suspendResult?.operationId || stableOpId;
      setHandoverOpId(authoritativeOpId);
      if (batchState) {
        saveSupplementaryCheckpoint(departingUid, {
          ...batchState,
          batchId: authoritativeOpId,
        });
      }
      if (suspendResult?.auditRecorded !== false && !suspendResult?.deduplicated) {
        await Promise.allSettled([
          actions.recordAuditLog({
            action: 'MEMBER_EMERGENCY_SUSPENDED',
            entityType: 'team',
            entityId: authoritativeOpId,
            entityName: `Emergency suspension (${departingUid})`,
            metadata: {
              actorUid: currentUid,
              departingUid,
              replacementUid: replacementUid || '',
              operationId: authoritativeOpId,
              reason: cleanReason,
              handoverPending: true,
              aiTransferred: false,
              timestampIso: nowIso,
            },
          }),
          appendByosCrmHistoryEventAsync(
            workspaceId,
            {
              entityKind: 'team',
              entityId: authoritativeOpId,
              entityLabel: `Emergency Access Suspension (${departingUid})`,
              action: 'Access Suspended — Handover Pending',
              actorUid: currentUid,
              timestampIso: nowIso,
              details: `Reason: ${cleanReason}. AI credits were NOT transferred. Resume this handover later from Step 1 to reassign and verify remaining BYOS records.`,
            },
            currentUid
          ),
        ]);
      }

      setNotice(
        `Access suspended immediately (Operation ID: ${authoritativeOpId}). CRM handover remains PENDING and AI credits were NOT transferred. Any authorized Admin can select this member in Step 1 from any device to complete reassignment and AI handover.`
      );
      setBatchState((prev) =>
        prev
          ? {
              ...prev,
              status: 'completed_emergency_override',
            }
          : null
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to perform emergency access suspension.');
    } finally {
      setDeactivating(false);
    }
  };

  const aiReadyOrSkipped =
    batchState?.aiHandover?.status === 'transferred' ||
    batchState?.aiHandover?.status === 'not_applicable';
  const crmVerifiedNeedsAiRetry =
    Boolean(batchState?.integrity?.allPassed) && batchState?.aiHandover?.status === 'failed';

  const renderAiPreviewCard = () => (
    <div
      data-testid="departure-ai-handover-preview"
      className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#161F30] space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-slate-900 dark:text-[#F8FAFC] inline-flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#3B82F6]" />
          <span>Veylo AI Credit Handover Preview</span>
        </span>
        {aiPreviewLoading ? (
          <span className="text-[11px] text-[#475569] dark:text-[#94A3B8]">Checking wallet…</span>
        ) : aiPreview ? (
          <span
            className={`text-[11px] font-mono tabular-nums font-semibold ${
              aiPreview.blocked
                ? 'text-[#E11D48] dark:text-[#FB7185]'
                : aiPreview.eligibleCredits > 0
                  ? 'text-[#2563EB] dark:text-[#93C5FD]'
                  : 'text-[#475569] dark:text-[#94A3B8]'
            }`}
          >
            {aiPreview.blocked
              ? 'Blocked'
              : aiPreview.eligibleCredits > 0
                ? `${aiPreview.eligibleCredits} eligible credits`
                : 'Not applicable (0 credits)'}
          </span>
        ) : null}
      </div>
      {aiPreviewError && (
        <p className="text-[11px] text-[#E11D48] dark:text-[#FB7185]">{aiPreviewError}</p>
      )}
      {aiPreview && (
        <div className="text-[11px] text-[#475569] dark:text-[#94A3B8] space-y-1">
          <p>
            Eligible purchased/allocated balance to transfer:{' '}
            <strong className="font-mono text-slate-900 dark:text-[#F8FAFC]">
              {aiPreview.eligibleCredits}
            </strong>
            {aiPreview.excludedReservedCredits > 0 && (
              <> · In-flight reserved: <strong className="font-mono">{aiPreview.excludedReservedCredits}</strong></>
            )}
            {aiPreview.excludedFrozenOrQuarantinedCredits > 0 && (
              <> · Frozen/quarantined: <strong className="font-mono">{aiPreview.excludedFrozenOrQuarantinedCredits}</strong></>
            )}
          </p>
          <p>
            Completed handovers zero out the departing user&apos;s eligible balance, add to the replacement&apos;s existing wallet, leave the Admin&apos;s wallet unchanged, and preserve original purchase provenance.
          </p>
          {aiPreview.blocked && aiPreview.blockReason && (
            <p className="text-[#E11D48] dark:text-[#FB7185] font-medium">
              Blocker: {aiPreview.blockReason}
            </p>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      data-testid="team-departure-wizard"
      className="p-5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
            <UserMinus className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
            <span>Team Departure, BYOS &amp; AI Credit Handover</span>
          </h3>
          <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
            5-step verified Strict BYOS &amp; AI credit handoff before deactivating workspace membership. Never globally deletes a user&apos;s login account.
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
              const nextUid = e.target.value;
              setDepartingUid(nextUid);
              const member = workspaceMembers.find((m) => m.uid === nextUid);
              const serverOpId = member?.handoverOperationId || '';
              const nextOpId =
                serverOpId || `dep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
              setHandoverOpId(nextOpId);
              const nextRepl = member?.handoverReplacementUid || '';
              if (nextRepl && nextRepl !== nextUid) {
                setReplacementUid(nextRepl);
              }
              setSuspensionReason(member?.handoverReason || '');
              setEmergencyOverride(false);
              const reconciled = nextUid
                ? reconcileDepartureCheckpoint({
                    operationId: nextOpId,
                    workspaceId,
                    departingUid: nextUid,
                    replacementUid: nextRepl,
                    snapshot: { contacts, companies, deals, activities, quotes, fileLinks },
                    localCheckpoint: readSupplementaryCheckpoint(nextUid),
                  })
                : null;
              let nextBatch = reconciled?.reconciledState || null;
              if (
                !nextBatch &&
                member?.handoverPending &&
                (member.handoverStage === 'crm_verified' || member.handoverStage === 'ai_transferred' || member.handoverCrmVerified) &&
                reconciled &&
                !reconciled.hasRemainingRecords &&
                nextRepl
              ) {
                const nowStr = new Date().toISOString();
                nextBatch = {
                  batchId: nextOpId,
                  workspaceId,
                  departingUid: nextUid,
                  replacementUid: nextRepl,
                  status: 'verified',
                  processedIds: [],
                  totalIds: [],
                  manifestHash: computeManifestSha256(reconciled.remainingManifest),
                  integrity: {
                    checks: {
                      recordCountsMatch: true,
                      relationshipsPreserved: true,
                      attachmentsLinked: true,
                      binaryAccessibilityVerified: true,
                      creatorHistoryPreserved: true,
                      duplicateIdempotencyVerified: true,
                      partialBatchResumable: true,
                      sourcePreservedUntilVerified: true,
                      byosAvailabilityConfirmed: byosConnected,
                    },
                    allPassed: true,
                    failedChecks: [],
                  },
                  aiHandover:
                    member.handoverStage === 'ai_transferred'
                      ? {
                          status:
                            member.handoverAiStatus === 'transferred' ||
                            member.handoverAiStatus === 'not_applicable'
                              ? member.handoverAiStatus
                              : 'not_applicable',
                          operationId: nextOpId,
                          transferredCredits: member.handoverAiTransferredCredits ?? 0,
                          error: null,
                        }
                      : {
                          status: 'failed',
                          operationId: nextOpId,
                          transferredCredits: 0,
                          error:
                            'BYOS CRM records passed verification. Retry AI credit handover before finalizing departure.',
                        },
                  createdAtIso:
                    typeof member.handoverSuspendedAt === 'string' && member.handoverSuspendedAt
                      ? member.handoverSuspendedAt
                      : member.handoverSuspendedAt instanceof Date
                        ? member.handoverSuspendedAt.toISOString()
                        : nowStr,
                  updatedAtIso: nowStr,
                };
              }
              setBatchState(nextBatch);
              setAiPreview(null);
              setNotice(
                member?.handoverPending
                  ? `Pending handover detected (${nextOpId}, stage: ${member.handoverStage || 'access_suspended'}). Remaining eligible records are reconciled directly from BYOS storage—browser-local checkpoints are supplementary only.`
                  : null
              );
              setError(null);
            }}
            className="w-full max-w-md h-9 px-3 studio-input rounded-[6px]"
          >
            <option value="">Choose a staff member…</option>
            {staffCandidates.map((m) => (
              <option key={m.uid} value={m.uid}>
                {m.displayName || m.email} ({m.email}){m.handoverPending ? ' — Handover Pending' : ''}
              </option>
            ))}
          </select>
          {selectedDepartingMember?.handoverPending && (
            <div className="p-3 rounded-[6px] border border-amber-300 bg-amber-50 dark:bg-[#451A03]/40 text-amber-950 dark:text-[#FCD34D] space-y-1">
              <p className="font-semibold">Suspended — CRM &amp; AI Handover Pending</p>
              <p>
                Operation ID: <strong className="font-mono">{selectedDepartingMember.handoverOperationId || 'pending'}</strong>
                {selectedDepartingMember.handoverReason ? ` · Reason: ${selectedDepartingMember.handoverReason}` : ''}
              </p>
            </div>
          )}
          <div>
            <button
              type="button"
              disabled={!departingUid}
              onClick={() => setStep(2)}
              className="h-9 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              Inspect Records &amp; AI Credits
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
          {renderAiPreviewCard()}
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
            Select replacement owner for reassigned BYOS records &amp; eligible AI credits
          </label>
          <select
            value={replacementUid}
            onChange={(e) => {
              setReplacementUid(e.target.value);
              setBatchState(null);
              if (selectedDepartingMember?.handoverOperationId) {
                setHandoverOpId(selectedDepartingMember.handoverOperationId);
              } else if (!handoverOpId) {
                setHandoverOpId(`dep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`);
              }
            }}
            className="w-full max-w-md h-9 px-3 studio-input rounded-[6px]"
          >
            <option value="">Choose an active member…</option>
            {replacementCandidates.map((m) => (
              <option key={m.uid} value={m.uid}>
                {m.displayName || m.email} ({m.role === 'company_admin' ? 'Admin' : 'Staff'})
              </option>
            ))}
          </select>
          {renderAiPreviewCard()}
          <div className="flex gap-2">
            <button type="button" onClick={() => setStep(2)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button
              type="button"
              disabled={!replacementUid || replacementUid === departingUid}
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
              Running this batch verifies all 9 CRM integrity checks first, then atomically transfers the departing employee&apos;s eligible unused AI credits to the replacement employee.
            </p>
          </div>

          {renderAiPreviewCard()}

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
            {crmVerifiedNeedsAiRetry ? (
              <button
                type="button"
                disabled={retryingAi || Boolean(aiPreview?.blocked)}
                onClick={() => void handleRetryAiHandoverOnly()}
                data-testid="departure-retry-ai-handover-btn"
                className="h-8 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
              >
                {retryingAi ? 'Transferring AI Credits…' : 'Retry AI Credit Handover'}
              </button>
            ) : (
              <button
                type="button"
                disabled={running || Boolean(aiPreview?.blocked)}
                onClick={() => void handleRunBatch()}
                data-testid="departure-run-batch-btn"
                className="h-8 px-4 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer disabled:opacity-50"
              >
                {running
                  ? 'Verifying & Reassigning…'
                  : batchState && batchState.processedIds.length > 0
                    ? 'Resume Verified Reassignment'
                    : 'Execute Verified Reassignment'}
              </button>
            )}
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
          {batchState?.aiHandover && (
            <div
              data-testid="departure-ai-handover-summary"
              className="p-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#161F30] text-xs space-y-1"
            >
              <p className="font-semibold text-slate-900 dark:text-[#F8FAFC]">
                AI Credit Handover:{' '}
                {batchState.aiHandover.status === 'transferred'
                  ? `Transferred ${batchState.aiHandover.transferredCredits} credits`
                  : batchState.aiHandover.status === 'not_applicable'
                    ? 'Not applicable (0 eligible credits)'
                    : 'Incomplete'}
              </p>
              {batchState.aiHandover.status === 'transferred' && (
                <p className="text-[#475569] dark:text-[#94A3B8]">
                  Departing eligible balance: <strong className="font-mono">{batchState.aiHandover.sourceRemainingAfter ?? 0}</strong> · Replacement balance: <strong className="font-mono">{batchState.aiHandover.recipientRemainingAfter ?? 'Updated'}</strong>
                </p>
              )}
            </div>
          )}

          {(!batchState?.integrity?.allPassed || !aiReadyOrSkipped) && (
            <div className="space-y-2.5 p-3 rounded-[6px] border border-amber-300 bg-amber-50 dark:bg-[#451A03]/40 text-amber-950 dark:text-[#FCD34D]">
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={emergencyOverride}
                  onChange={(e) => setEmergencyOverride(e.target.checked)}
                  data-testid="departure-emergency-checkbox"
                  className="mt-0.5"
                />
                <span>
                  <strong>Emergency Access Suspension (Handover Remains Pending):</strong> Immediately suspend workspace access ONLY. CRM handover will remain marked <strong>incomplete</strong> and <strong>AI credits will NOT be transferred</strong> until an Admin completes verified reassignment later.
                </span>
              </label>
              {emergencyOverride && (
                <div className="space-y-1 pl-5">
                  <label className="block font-medium text-[11px]">
                    Required written reason (recorded in immutable audit history)
                  </label>
                  <input
                    type="text"
                    value={suspensionReason}
                    onChange={(e) => setSuspensionReason(e.target.value)}
                    placeholder="e.g., Immediate security containment — offboarding laptop pending"
                    data-testid="departure-emergency-reason"
                    className="w-full h-8 px-2.5 rounded-[6px] studio-input text-slate-900 dark:text-[#F8FAFC] bg-white dark:bg-[#0F1623]"
                  />
                </div>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setStep(4)} className="h-8 px-3 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] cursor-pointer">
              Back
            </button>
            <button
              type="button"
              disabled={
                deactivating ||
                ((!batchState?.integrity?.allPassed || !aiReadyOrSkipped) &&
                  (!emergencyOverride || suspensionReason.trim().length < 3))
              }
              onClick={() => void handleDeactivateMember()}
              data-testid="departure-deactivate-btn"
              className="h-8 px-4 rounded-[6px] bg-[#E11D48] hover:bg-[#BE123C] text-white font-medium cursor-pointer disabled:opacity-50"
            >
              {deactivating
                ? 'Processing…'
                : batchState?.integrity?.allPassed && aiReadyOrSkipped
                  ? 'Complete Verified Departure & Deactivate'
                  : 'Suspend Access Only (Handover Pending)'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
