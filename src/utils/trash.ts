export const TRASH_RETENTION_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseDeletedAtMs(deletedAt: string | null | undefined): number | null {
  if (!deletedAt || typeof deletedAt !== 'string') return null;
  const ms = Date.parse(deletedAt);
  return Number.isFinite(ms) ? ms : null;
}

export function getDaysRemainingInTrash(
  deletedAt: string | null | undefined,
  nowMs: number = Date.now()
): number {
  const deletedMs = parseDeletedAtMs(deletedAt);
  if (deletedMs === null) return TRASH_RETENTION_DAYS;
  const elapsedDays = Math.floor(Math.max(0, nowMs - deletedMs) / MS_PER_DAY);
  return Math.max(0, TRASH_RETENTION_DAYS - elapsedDays);
}

export function isExpiredTrashRecord(
  deletedAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const deletedMs = parseDeletedAtMs(deletedAt);
  if (deletedMs === null) return false;
  return nowMs - deletedMs > TRASH_RETENTION_DAYS * MS_PER_DAY;
}

export function isRecordTrashed(record: { deletedAt?: string | null }): boolean {
  return typeof record.deletedAt === 'string' && record.deletedAt.trim().length > 0;
}
