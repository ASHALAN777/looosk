/**
 * Authoritative 13-state connection and persistence state machine shared across
 * TopBar, SyncStatusControl, Settings BYOS panel, and inline save warnings.
 */

export const CONNECTION_PERSISTENCE_STATES = [
  'not-connected',
  'connecting-drive',
  'drive-verification-failed',
  'postgres-unavailable',
  'initializing-workspace',
  'restoring-workspace',
  'workspace-ready',
  'save-failed',
  'save-retry-available',
  'drive-persistence-pending',
  'drive-persistence-in-progress',
  'drive-persistence-verified',
  'recovery-required',
] as const;

export type ConnectionPersistenceState = (typeof CONNECTION_PERSISTENCE_STATES)[number];

export interface ConnectionPersistenceInput {
  driveConnected: boolean;
  driveConnecting?: boolean;
  driveVerificationFailed?: boolean;
  postgresAvailable: boolean;
  initializing?: boolean;
  restoring?: boolean;
  saveFailedPermanent?: boolean;
  saveRetryAvailable?: boolean;
  archivalStatus: 'idle' | 'archiving' | 'verifying' | 'error' | 'auth_expired';
  openConflictsCount?: number;
  pendingTemporaryOpsCount: number;
  lastAcceptedSeqNo: number;
  lastVerifiedSeqWatermark: number;
}

export interface ConnectionPersistencePresentation {
  state: ConnectionPersistenceState;
  label: string;
  shortLabel: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  allowAutomaticRetry: boolean;
  blocksCrmSaves: boolean;
}

export function deriveConnectionPersistenceState(
  input: ConnectionPersistenceInput
): ConnectionPersistenceState {
  if (input.driveConnecting) return 'connecting-drive';
  if (input.driveVerificationFailed || input.archivalStatus === 'auth_expired') {
    return 'drive-verification-failed';
  }
  if (input.archivalStatus === 'error' || (input.openConflictsCount ?? 0) > 0) {
    return 'recovery-required';
  }
  if (!input.postgresAvailable) return 'postgres-unavailable';
  if (input.restoring) return 'restoring-workspace';
  if (input.initializing) return 'initializing-workspace';
  if (input.saveFailedPermanent) return 'save-failed';
  if (input.saveRetryAvailable) return 'save-retry-available';
  if (!input.driveConnected) return 'workspace-ready';
  if (input.archivalStatus === 'archiving' || input.archivalStatus === 'verifying') {
    return 'drive-persistence-in-progress';
  }
  if (
    input.pendingTemporaryOpsCount > 0 ||
    input.lastAcceptedSeqNo > input.lastVerifiedSeqWatermark
  ) {
    return 'drive-persistence-pending';
  }
  if (
    input.lastVerifiedSeqWatermark > 0 &&
    input.lastAcceptedSeqNo <= input.lastVerifiedSeqWatermark &&
    input.pendingTemporaryOpsCount === 0
  ) {
    return 'drive-persistence-verified';
  }
  return 'workspace-ready';
}

export function getConnectionPersistencePresentation(
  state: ConnectionPersistenceState
): ConnectionPersistencePresentation {
  switch (state) {
    case 'not-connected':
      return {
        state,
        label: 'Not connected',
        shortLabel: 'Connect Drive',
        tone: 'warning',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'connecting-drive':
      return {
        state,
        label: 'Connecting Google Drive',
        shortLabel: 'Connecting...',
        tone: 'info',
        allowAutomaticRetry: false,
        blocksCrmSaves: true,
      };
    case 'drive-verification-failed':
      return {
        state,
        label: 'Google Drive verification failed',
        shortLabel: 'Drive Check Failed',
        tone: 'danger',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'postgres-unavailable':
      return {
        state,
        label: 'PostgreSQL unavailable',
        shortLabel: 'DB Unavailable',
        tone: 'danger',
        allowAutomaticRetry: true,
        blocksCrmSaves: true,
      };
    case 'initializing-workspace':
      return {
        state,
        label: 'Initializing workspace',
        shortLabel: 'Initializing...',
        tone: 'info',
        allowAutomaticRetry: false,
        blocksCrmSaves: true,
      };
    case 'restoring-workspace':
      return {
        state,
        label: 'Restoring workspace',
        shortLabel: 'Restoring...',
        tone: 'info',
        allowAutomaticRetry: false,
        blocksCrmSaves: true,
      };
    case 'workspace-ready':
      return {
        state,
        label: 'Workspace ready',
        shortLabel: 'Workspace Ready',
        tone: 'success',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'save-failed':
      return {
        state,
        label: 'Save failed',
        shortLabel: 'Save Failed',
        tone: 'danger',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'save-retry-available':
      return {
        state,
        label: 'Save retry available',
        shortLabel: 'Retry Save',
        tone: 'warning',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'drive-persistence-pending':
      return {
        state,
        label: 'Drive persistence pending',
        shortLabel: 'Drive Pending',
        tone: 'neutral',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'drive-persistence-in-progress':
      return {
        state,
        label: 'Drive persistence in progress',
        shortLabel: 'Persisting...',
        tone: 'info',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'drive-persistence-verified':
      return {
        state,
        label: 'Drive persistence verified',
        shortLabel: 'Drive Verified',
        tone: 'success',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
    case 'recovery-required':
      return {
        state,
        label: 'Recovery required',
        shortLabel: 'Recovery Required',
        tone: 'danger',
        allowAutomaticRetry: false,
        blocksCrmSaves: false,
      };
  }
}
