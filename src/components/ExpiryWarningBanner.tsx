import React, { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  LEGACY_KESTREL_STORAGE_KEYS,
  readStorageWithLegacyFallback,
  VEYLO_STORAGE_KEYS,
  writeStorageKey,
} from '../lib/browserStorage';
import { WorkspaceBillingSummary } from '../lib/billingPlans';

interface ExpiryWarningBannerProps {
  workspaceId?: string;
  billingSummary?: WorkspaceBillingSummary;
  isCompanyAdmin: boolean;
  isDemoMode?: boolean;
  isAuthenticated?: boolean;
  onOpenUpgradeModal?: () => void;
}

const DISMISS_STORAGE_PREFIX = VEYLO_STORAGE_KEYS.expiryBannerDismissedPrefix;
const LEGACY_DISMISS_STORAGE_PREFIX = LEGACY_KESTREL_STORAGE_KEYS.expiryBannerDismissedPrefix;

export const ExpiryWarningBanner: React.FC<ExpiryWarningBannerProps> = ({
  workspaceId = 'default',
  billingSummary,
  isCompanyAdmin,
  isDemoMode = false,
  isAuthenticated = false,
  onOpenUpgradeModal,
}) => {
  const storageKey = `${DISMISS_STORAGE_PREFIX}${workspaceId}`;
  const legacyStorageKey = `${LEGACY_DISMISS_STORAGE_PREFIX}${workspaceId}`;
  const [dismissed, setDismissed] = useState<boolean>(() => {
    return readStorageWithLegacyFallback('session', storageKey, legacyStorageKey) === '1';
  });

  if (
    isDemoMode ||
    !isAuthenticated ||
    !billingSummary ||
    !billingSummary.isPlanActive ||
    billingSummary.effectiveStatus === 'expired' ||
    !billingSummary.expiresAt ||
    (!billingSummary.inGracePeriod &&
      (billingSummary.daysRemaining === null || billingSummary.daysRemaining > 7)) ||
    dismissed
  ) {
    return null;
  }

  const inGrace = Boolean(billingSummary.inGracePeriod);
  const graceDays = Math.max(1, billingSummary.graceDaysRemaining ?? 1);
  const days = Math.max(0, billingSummary.daysRemaining ?? 0);
  const isUrgent24h = inGrace || days <= 1;
  const formattedDate = (inGrace && billingSummary.graceEndsAt
    ? billingSummary.graceEndsAt
    : billingSummary.expiresAt
  ).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  const countdownText =
    days === 0
      ? 'today (within 24 hours)'
      : `${days} ${days === 1 ? 'day' : 'days'}`;

  const handleDismiss = () => {
    setDismissed(true);
    writeStorageKey('session', storageKey, '1');
  };

  return (
    <div
      data-testid={inGrace ? 'grace-period-banner' : 'seven-day-renewal-banner'}
      role="alert"
      className={`p-3.5 sm:px-4 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
        isUrgent24h
          ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/70 text-red-950 dark:text-red-200'
          : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-200'
      }`}
    >
      <div className="flex items-start sm:items-center gap-2.5 min-w-0">
        <AlertTriangle
          className={`w-4 h-4 shrink-0 mt-0.5 sm:mt-0 ${
            isUrgent24h ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'
          }`}
        />
        <p className="min-w-0 leading-relaxed">
          {inGrace ? (
            <>
              <strong className="font-semibold">
                5-Day Grace Period Active ({graceDays} {graceDays === 1 ? 'day' : 'days'} left until{' '}
                <span className="font-mono tabular-nums">{formattedDate}</span>):
              </strong>{' '}
              <span>
                Your {billingSummary.planName} has passed its nominal expiry, but full CRM access and team seats remain active during grace.{' '}
                {isCompanyAdmin
                  ? 'Renew or activate a queued pass now to prevent interruption.'
                  : 'Ask your Company Admin to renew your workspace pass.'}
              </span>
            </>
          ) : (
            <>
              <strong className="font-semibold">
                Reminder: Your {billingSummary.planName} expires in {countdownText} on{' '}
                <span className="font-mono tabular-nums">{formattedDate}</span>.
              </strong>{' '}
              <span>
                {isCompanyAdmin
                  ? 'Extend or upgrade your pass now to avoid workspace interruption.'
                  : 'Ask your Company Admin to extend or upgrade your workspace pass to avoid interruption.'}
              </span>
            </>
          )}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
        {isCompanyAdmin && onOpenUpgradeModal && (
          <button
            type="button"
            data-testid="extend-upgrade-pass-btn"
            onClick={onOpenUpgradeModal}
            className={`studio-press h-8 px-3 font-semibold rounded-lg text-white whitespace-nowrap shrink-0 cursor-pointer ${
              isUrgent24h
                ? 'bg-red-700 hover:bg-red-800'
                : 'bg-[#0B1120] hover:bg-[#1E293B]'
            }`}
          >
            Extend / Upgrade Pass
          </button>
        )}
        <button
          type="button"
          data-testid="dismiss-seven-day-banner"
          onClick={handleDismiss}
          aria-label="Dismiss expiry reminder"
          className={`studio-press h-8 px-2.5 font-medium rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
            isUrgent24h
              ? 'text-red-900 hover:bg-red-100/80'
              : 'text-amber-900 hover:bg-amber-100/80'
          }`}
        >
          <X className="w-3.5 h-3.5" />
          <span>Dismiss</span>
        </button>
      </div>
    </div>
  );
};
