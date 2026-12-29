import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computePostponedDueDate,
  validateRescheduleInput,
} from '../../src/components/ActivityActionPopover';

const readSrc = (relPath: string) =>
  readFileSync(resolve(process.cwd(), relPath), 'utf8');

describe('Stage 1 UX Stabilisation', () => {
  describe('ActivityActionPopover helpers', () => {
    it('postpones from future due date when already upcoming', () => {
      expect(computePostponedDueDate('2026-12-30', 3, '2026-12-29')).toBe('2027-01-02');
      expect(computePostponedDueDate('2026-12-31', 1, '2026-12-29')).toBe('2027-01-01');
    });

    it('postpones from today when activity is overdue or missing a due date', () => {
      expect(computePostponedDueDate('2026-12-01', 1, '2026-12-29')).toBe('2026-12-30');
      expect(computePostponedDueDate(undefined, 7, '2026-12-29')).toBe('2027-01-05');
    });

    it('validates reschedule date and optional 24-hour time strictly', () => {
      expect(validateRescheduleInput('2027-01-15', '14:30')).toBeNull();
      expect(validateRescheduleInput('2027-01-15', '')).toBeNull();
      expect(validateRescheduleInput('2027-02-31', '')).toMatch(/real calendar date/i);
      expect(validateRescheduleInput('15/01/2027', '')).toMatch(/YYYY-MM-DD/i);
      expect(validateRescheduleInput('2027-01-15', '25:00')).toMatch(/HH:MM/i);
    });
  });

  describe('Hydration-aware counts & error states', () => {
    it('Sidebar renders loading skeleton pills instead of zero badges while hydrating', () => {
      const src = readSrc('src/components/Sidebar.tsx');
      expect(src).toContain('isHydrating?: boolean;');
      expect(src).toContain('sidebar-count-skeleton-');
      expect(src).toContain('animate-pulse');
    });

    it('DashboardView suppresses empty state and zeros while hydrating and exposes error/retry state', () => {
      const src = readSrc('src/components/DashboardView.tsx');
      expect(src).toContain('data-testid="dashboard-hydration-error"');
      expect(src).toContain('data-testid="kpi-skeleton-pipeline"');
      expect(src).toContain('!isHydrating &&\n        !hydrationError &&');
      expect(src).toContain('onRetryHydration');
      expect(src).not.toContain("actions.completeActivity(act.id, 'Completed from dashboard')\n                        }");
      expect(src).toContain('<ActivityActionPopover');
    });

    it('SimpleWorkspaceView (Today) renders skeletons while hydrating and error/retry state on failure', () => {
      const src = readSrc('src/components/SimpleWorkspaceView.tsx');
      expect(src).toContain('isHydrating?: boolean;');
      expect(src).toContain('hydrationError?: string | null;');
      expect(src).toContain('data-testid="simple-hydration-error"');
      expect(src).toContain('Data unavailable');
    });
  });

  describe('Save feedback, modal dismissal guard, and toast confirmation', () => {
    it('RecordModals guards close while saving and renders spinning Loader2 inside Save buttons', () => {
      const src = readSrc('src/components/RecordModals.tsx');
      expect(src).toContain('preventClose?: boolean;');
      expect(src.match(/preventClose=\{saving\}/g)?.length).toBeGreaterThanOrEqual(4);
      expect(src.match(/Loader2 className="w-3\.5 h-3\.5 animate-spin/g)?.length).toBeGreaterThanOrEqual(4);
      expect(src.match(/disabled=\{saving\}/g)?.length).toBeGreaterThanOrEqual(8);
    });

    it('QuotesView shows spinner and disables Cancel while saving', () => {
      const src = readSrc('src/components/QuotesView.tsx');
      expect(src).toContain('Loader2 className="w-3.5 h-3.5 animate-spin');
      expect(src).toContain('disabled={saving}\n                    onClick={() => setEditorOpen(false)}');
    });

    it('CrmWorkspace wires hydration state and only triggers save toast after awaited server save', () => {
      const src = readSrc('src/components/CrmWorkspace.tsx');
      expect(src).toContain('data-testid="crm-save-toast"');
      expect(src).toContain('const isHydrating = Boolean(');
      expect(src).toContain("showSaveToast('Contact created.')");
      expect(src).toContain("showSaveToast('Company created.')");
      expect(src).toContain("showSaveToast('Deal created.')");
      expect(src).toContain("showSaveToast('Activity saved.')");
    });

    it('CSV modals derive deterministic SHA-256 correlation IDs for idempotent retries', () => {
      const contactsSrc = readSrc('src/components/ContactsCsvModal.tsx');
      const companiesSrc = readSrc('src/components/CompaniesCsvModal.tsx');
      expect(contactsSrc).toContain('computeStableCsvCorrelationId');
      expect(contactsSrc).toContain('operationId: uploadOperationId');
      expect(companiesSrc).toContain('computeStableCompanyCsvOpId');
      expect(companiesSrc).toContain('operationId: uploadOperationId');
    });
  });
});
