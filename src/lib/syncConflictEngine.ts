export type SyncConflictType =
  | 'same_field'
  | 'delete_vs_edit'
  | 'relationship'
  | 'ownership';

export interface ConflictDetectionInput {
  module: string;
  recordId: string;
  opType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update';
  baseRevision: number;
  currentRevision: number;
  currentIsDeleted: boolean;
  currentData: Record<string, unknown>;
  fieldRevisions: Record<string, number>;
  incomingData: Record<string, unknown>;
  changedFields?: string[];
  baseSnapshot?: Record<string, unknown>;
  lastOperationId: string;
  lastActorUid?: string;
}

export interface ConflictDetectionResult {
  hasConflict: boolean;
  conflictType?: SyncConflictType;
  conflictingFields: string[];
  autoMergedData: Record<string, unknown>;
  autoMergedFields: string[];
  updatedFieldRevisions: Record<string, number>;
  baseData: Record<string, unknown>;
  localData: Record<string, unknown>;
  remoteData: Record<string, unknown>;
}

const RELATIONSHIP_FIELDS = new Set([
  'companyId',
  'companyName',
  'contactId',
  'contactName',
  'dealId',
  'dealTitle',
  'pipelineId',
  'stage',
  'linkedContactId',
  'linkedDealId',
  'linkedActivityId',
]);

const OWNERSHIP_FIELDS = new Set([
  'ownerId',
  'ownerName',
  'originalOwnerId',
  'ownershipHistory',
  'sharedWithUids',
  'collaborators',
  'assignedToUid',
]);

const SYSTEM_IGNORED_DIFF_FIELDS = new Set([
  'updatedAt',
  'createdAt',
  'lastSyncedAt',
]);

function normalizeFieldForConflictCompare(field: string, value: unknown): unknown {
  if (field === 'leadScoreBreakdown' && value && typeof value === 'object' && !Array.isArray(value)) {
    const { evaluatedAtIso: _ignored, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  return value;
}

export function stableValueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableValueEquals(item, b[idx]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).sort();
  const keysB = Object.keys(objB).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && stableValueEquals(objA[k], objB[k]));
}

function fieldValueEquals(field: string, a: unknown, b: unknown): boolean {
  return stableValueEquals(
    normalizeFieldForConflictCompare(field, a),
    normalizeFieldForConflictCompare(field, b)
  );
}

export function computeChangedFields(
  base: Record<string, unknown> | undefined | null,
  incoming: Record<string, unknown>,
  explicitChangedFields?: readonly string[]
): string[] {
  if (explicitChangedFields && explicitChangedFields.length > 0) {
    const filtered = Array.from(
      new Set(
        explicitChangedFields.filter(
          (f) => typeof f === 'string' && f.trim().length > 0 && !SYSTEM_IGNORED_DIFF_FIELDS.has(f)
        )
      )
    );
    if (base) {
      return filtered.filter((key) => !fieldValueEquals(key, base[key], incoming[key]));
    }
    return filtered;
  }
  if (!base) {
    return Object.keys(incoming).filter((k) => !SYSTEM_IGNORED_DIFF_FIELDS.has(k));
  }
  const keys = new Set([...Object.keys(base), ...Object.keys(incoming)]);
  const diff: string[] = [];
  for (const key of keys) {
    if (SYSTEM_IGNORED_DIFF_FIELDS.has(key)) continue;
    if (!fieldValueEquals(key, base[key], incoming[key])) {
      diff.push(key);
    }
  }
  return diff;
}

export function detectAndMergeSyncConflict(
  input: ConflictDetectionInput
): ConflictDetectionResult {
  const nextRevision = input.currentRevision + 1;
  const changed = computeChangedFields(
    input.baseSnapshot,
    input.incomingData,
    input.changedFields
  );

  // Case 1: Delete vs concurrent remote edit
  if (input.opType === 'delete') {
    if (
      !input.currentIsDeleted &&
      input.baseRevision > 0 &&
      input.currentRevision > input.baseRevision
    ) {
      return {
        hasConflict: true,
        conflictType: 'delete_vs_edit',
        conflictingFields: ['deletedAt'],
        autoMergedData: { ...input.currentData },
        autoMergedFields: [],
        updatedFieldRevisions: { ...input.fieldRevisions },
        baseData: input.baseSnapshot || input.currentData,
        localData: { ...input.incomingData, deletedAt: input.incomingData.deletedAt || new Date().toISOString() },
        remoteData: input.currentData,
      };
    }
    return {
      hasConflict: false,
      conflictingFields: [],
      autoMergedData: {
        ...input.currentData,
        ...input.incomingData,
        deletedAt:
          (typeof input.incomingData.deletedAt === 'string' && input.incomingData.deletedAt) ||
          new Date().toISOString(),
      },
      autoMergedFields: ['deletedAt'],
      updatedFieldRevisions: {
        ...input.fieldRevisions,
        deletedAt: nextRevision,
      },
      baseData: input.baseSnapshot || input.currentData,
      localData: input.incomingData,
      remoteData: input.currentData,
    };
  }

  // Case 2: Incoming edit against a record deleted remotely after client's baseRevision
  if (
    input.opType === 'update' &&
    input.currentIsDeleted &&
    input.baseRevision < input.currentRevision
  ) {
    return {
      hasConflict: true,
      conflictType: 'delete_vs_edit',
      conflictingFields: changed.length > 0 ? changed : ['deletedAt'],
      autoMergedData: { ...input.currentData },
      autoMergedFields: [],
      updatedFieldRevisions: { ...input.fieldRevisions },
      baseData: input.baseSnapshot || {},
      localData: input.incomingData,
      remoteData: input.currentData,
    };
  }

  // Case 3: No intervening revision OR creating brand-new record
  if (input.currentRevision === 0 || input.baseRevision >= input.currentRevision) {
    const merged = {
      ...input.currentData,
      ...input.incomingData,
    };
    const nextFieldRevs: Record<string, number> = { ...input.fieldRevisions };
    const candidateFields =
      changed.length > 0
        ? changed
        : input.currentRevision === 0
          ? Object.keys(input.incomingData).filter((k) => !SYSTEM_IGNORED_DIFF_FIELDS.has(k))
          : [];
    // When updating an existing record, ONLY bump field revisions for fields whose values
    // actually changed relative to currentData so untouched fields cannot trigger false conflicts.
    const fieldsToBump =
      input.currentRevision === 0
        ? candidateFields
        : candidateFields.filter(
            (field) => !fieldValueEquals(field, input.incomingData[field], input.currentData[field])
          );
    for (const field of fieldsToBump) {
      nextFieldRevs[field] = nextRevision;
    }
    return {
      hasConflict: false,
      conflictingFields: [],
      autoMergedData: merged,
      autoMergedFields: fieldsToBump,
      updatedFieldRevisions: nextFieldRevs,
      baseData: input.baseSnapshot || input.currentData,
      localData: input.incomingData,
      remoteData: input.currentData,
    };
  }

  // Case 4: Client edited an older revision (baseRevision < currentRevision).
  // Inspect per-field revision map: disjoint edits auto-merge cleanly!
  const conflictingFields: string[] = [];
  const autoMergedFields: string[] = [];
  const merged = { ...input.currentData };
  const nextFieldRevs: Record<string, number> = { ...input.fieldRevisions };

  for (const field of changed) {
    const fieldRev = Number(input.fieldRevisions[field] || 0);
    const incomingVal = input.incomingData[field];
    const remoteVal = input.currentData[field];

    if (fieldValueEquals(field, incomingVal, remoteVal)) {
      // Both sides arrived at the identical value -> converge cleanly without conflict
      continue;
    }

    if (fieldRev > input.baseRevision) {
      conflictingFields.push(field);
    } else {
      merged[field] = incomingVal;
      nextFieldRevs[field] = nextRevision;
      autoMergedFields.push(field);
    }
  }

  const DERIVED_CONTACT_FIELDS = new Set(['leadScore', 'leadScoreBreakdown']);
  const nonDerivedConflicting = conflictingFields.filter((f) => !DERIVED_CONTACT_FIELDS.has(f));
  const hasNonDerivedEdit = changed.some((f) => !DERIVED_CONTACT_FIELDS.has(f));

  if (
    conflictingFields.length > 0 &&
    input.module === 'contacts' &&
    hasNonDerivedEdit &&
    nonDerivedConflicting.length === 0
  ) {
    // Disjoint user edits (e.g. phone vs notes) caused derived leadScore/leadScoreBreakdown
    // to differ on each side. Never raise a false conflict when every user-edited field merged cleanly.
    for (const df of conflictingFields) {
      merged[df] = input.incomingData[df];
      nextFieldRevs[df] = nextRevision;
      autoMergedFields.push(df);
    }
    conflictingFields.length = 0;
  }

  if (conflictingFields.length > 0) {
    let conflictType: SyncConflictType = 'same_field';
    if (conflictingFields.some((f) => OWNERSHIP_FIELDS.has(f))) {
      conflictType = 'ownership';
    } else if (conflictingFields.some((f) => RELATIONSHIP_FIELDS.has(f))) {
      conflictType = 'relationship';
    }
    return {
      hasConflict: true,
      conflictType,
      conflictingFields,
      autoMergedData: merged,
      autoMergedFields,
      updatedFieldRevisions: nextFieldRevs,
      baseData: input.baseSnapshot || {},
      localData: input.incomingData,
      remoteData: input.currentData,
    };
  }

  // All changed fields touched only fields untouched since baseRevision -> 3-way auto-merge!
  if (typeof input.incomingData.updatedAt === 'string') {
    merged.updatedAt = input.incomingData.updatedAt;
  }
  return {
    hasConflict: false,
    conflictingFields: [],
    autoMergedData: merged,
    autoMergedFields,
    updatedFieldRevisions: nextFieldRevs,
    baseData: input.baseSnapshot || input.currentData,
    localData: input.incomingData,
    remoteData: input.currentData,
  };
}
