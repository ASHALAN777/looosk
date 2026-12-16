import { expect, test } from '@playwright/test';

test.describe('Veylo CRM Core Flows & CSV Schema Validation', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await expect(page.getByText('Veylo CRM').first()).toBeVisible();
  });

  test('navigates views, switches Simple/Complete mode, and opens Command Palette (Cmd+K)', async ({
    page,
  }) => {
    // Open Command Palette via keyboard shortcut
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();

    // Switch between Simple and Complete modes
    await page.getByRole('tab', { name: 'Simple' }).click();
    await expect(page.getByRole('button', { name: 'Today' })).toBeVisible();
    await page.getByRole('tab', { name: 'Complete' }).click();
    await expect(page.getByRole('button', { name: 'Companies' })).toBeVisible();
  });

  test('ContactsView CSV import blocks sync on unmapped headers and unblocks when mapped against DEFAULT_CUSTOM_FIELDS', async ({
    page,
  }) => {
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    await page.getByTestId('contacts-open-csv-import').click();

    const textarea = page.getByTestId('contact-csv-textarea');
    const syncBtn = page.getByTestId('contact-csv-sync-button');
    const banner = page.getByTestId('contact-csv-validation-banner');

    // Paste CSV with an unknown header that does not match DEFAULT_CUSTOM_FIELDS or Contact schema
    await textarea.fill(
      `Full Name,Email,Preferred Contact Channel,UnknownHeaderX\nElena Vance,elena.vance@testco.io,WhatsApp,abc`
    );

    // Sync button must be disabled and banner must explain why sync is blocked
    await expect(banner).toContainText('Sync blocked');
    await expect(banner).toContainText('UnknownHeaderX');
    await expect(syncBtn).toBeDisabled();

    // Explicitly map UnknownHeaderX -> Ignore Column
    await page
      .getByLabel('Map header UnknownHeaderX')
      .selectOption('ignore');

    // Validation clears and Sync button becomes enabled
    await expect(banner).toContainText('Schema validated');
    await expect(syncBtn).toBeEnabled();

    await syncBtn.click();
    await expect(textarea).toBeHidden();
    await expect(page.getByText('Elena Vance')).toBeVisible();

    // Verify Audit Log captured BULK_CONTACTS_IMPORTED
    await page.locator('aside').getByRole('button', { name: 'Settings' }).click();
    await page.getByTestId('settings-tab-security').click();
    await expect(page.getByText('BULK CONTACTS IMPORTED')).toBeVisible();
  });

  test('CompaniesView CSV import validates headers against schema before syncing', async ({
    page,
  }) => {
    await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
    await page.getByTestId('companies-open-csv-import').click();

    const textarea = page.getByTestId('company-csv-textarea');
    const syncBtn = page.getByTestId('company-csv-sync-button');
    const banner = page.getByTestId('company-csv-validation-banner');

    // Bad header blocks sync
    await textarea.fill(
      `Company Name,Industry,BogusCompanyHeader\nApex Robotics,Automation,value1`
    );
    await expect(banner).toContainText('Sync blocked');
    await expect(syncBtn).toBeDisabled();

    // Resolve by ignoring the bogus column
    await page.getByLabel('Map company header BogusCompanyHeader').selectOption('ignore');
    await expect(banner).toContainText('Schema validated');
    await expect(syncBtn).toBeEnabled();

    await syncBtn.click();
    await expect(textarea).toBeHidden();
    await expect(page.getByText('Apex Robotics')).toBeVisible();
  });

  test('navigates to separate /signup, /login, and /reset pages without rendering Live Demo underneath', async ({
    page,
  }) => {
    await page.locator('aside').getByRole('button', { name: 'Sign Up' }).click();
    await expect(page).toHaveURL(/\/signup$/);
    await expect(page.getByTestId('auth-standalone-page')).toBeVisible();
    await expect(page.getByText('Create your Veylo account')).toBeVisible();
    await expect(page.getByText('Password strength')).toBeVisible();
    await expect(page.locator('aside')).toHaveCount(0);

    await page.getByRole('tab', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByText('Welcome back')).toBeVisible();
    await expect(page.locator('aside')).toHaveCount(0);

    await page.getByRole('tab', { name: 'Reset' }).click();
    await expect(page).toHaveURL(/\/reset$/);
    await expect(page.getByText('Reset your password')).toBeVisible();
    await expect(page.locator('aside')).toHaveCount(0);

    await page.getByRole('button', { name: 'Back to Live Demo' }).first().click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('aside')).toBeVisible();
  });

  test('renders virtualized sticky-header tables for Contacts, Companies, and Deals Table mode', async ({
    page,
  }) => {
    // Contacts virtualized table
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    const contactsTable = page.getByTestId('contacts-virtualized-table');
    await expect(contactsTable).toBeVisible();
    await expect(contactsTable.locator('thead')).toHaveClass(/sticky/);

    // Companies virtualized table
    await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
    const companiesTable = page.getByTestId('companies-virtualized-table');
    await expect(companiesTable).toBeVisible();
    await expect(companiesTable.locator('thead')).toHaveClass(/sticky/);

    // Deals Pipeline -> Table view lazy-loads DealsTableView with virtualization
    await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
    await page.getByRole('button', { name: 'Table' }).click();
    const dealsTable = page.getByTestId('deals-virtualized-table');
    await expect(dealsTable).toBeVisible();
    await expect(dealsTable.locator('thead')).toHaveClass(/sticky/);

    // Import 120 contacts and verify DOM row count stays windowed (<= 35 rendered rows vs >= 120 total)
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    await page.getByTestId('contacts-open-csv-import').click();
    const bulkRows = Array.from({ length: 120 }, (_, i) =>
      `Bulk Contact ${i + 1},bulk${i + 1}@example.com,555-010-${String(i).padStart(4, '0')},Bulk Org ${i % 10}`
    ).join('\n');
    await page.getByTestId('contact-csv-textarea').fill(`Full Name,Email,Phone,Company\n${bulkRows}`);
    await expect(page.getByTestId('contact-csv-validation-banner')).toContainText('Schema validated');
    await page.getByTestId('contact-csv-sync-button').click();
    await expect(page.getByTestId('contact-csv-textarea')).toBeHidden();

    const tbody = contactsTable.locator('tbody');
    await expect.poll(async () => Number(await tbody.getAttribute('data-virtual-total'))).toBeGreaterThanOrEqual(120);
    const renderedCount = Number(await tbody.getAttribute('data-virtual-rendered'));
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThanOrEqual(35);
  });

  test('keeps master admin unlinked in customer app and returns strict 404 on /admin and /kestrel-ops-9x4m7q without admin claim', async ({
    page,
  }) => {
    const publicHtml = await page.content();
    expect(publicHtml).not.toContain('/kestrel-ops-9x4m7q');
    expect(publicHtml).not.toContain('admin.html');
    expect(publicHtml).not.toContain('Master Admin');

    const adminRes = await page.goto('/admin');
    expect(adminRes?.status()).toBe(404);

    const privateRes = await page.goto('/kestrel-ops-9x4m7q');
    expect(privateRes?.status()).toBe(404);
  });

  test('replays 5-step Quick Tour walkthrough and exposes Multi-Cloud Storage & Email Adapters in Settings', async ({
    page,
  }) => {
    await page.getByTestId('sidebar-quick-tour').click();
    const modal = page.getByTestId('onboarding-walkthrough-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Contacts & Leads');

    await page.getByTestId('walkthrough-next-button').click();
    await expect(modal).toContainText('Pipeline Deals');
    await page.getByTestId('walkthrough-next-button').click();
    await expect(modal).toContainText('Quotes & Invoices');
    await page.getByTestId('walkthrough-next-button').click();
    await expect(modal).toContainText('AI Copilot (BYOK)');
    await page.getByTestId('walkthrough-next-button').click();
    await expect(modal).toContainText('Tasks & Daily Follow-Ups');

    await page.getByTestId('walkthrough-finish-button').click();
    await expect(modal).toBeHidden();

    await page.locator('aside').getByRole('button', { name: 'Settings' }).click();
    await page.getByTestId('settings-tab-byos').click();
    await expect(page.getByText('Microsoft OneDrive')).toBeVisible();
    await expect(page.getByText('Dropbox (App Folder)')).toBeVisible();
    await page.getByTestId('settings-tab-byok').click();
    await expect(page.getByTestId('settings-ai-models-card')).toBeVisible();
  });

  test('queues async batch outreach from Outreach Templates into the non-blocking BackgroundJobsTray', async ({
    page,
  }) => {
    await page.locator('aside').getByRole('button', { name: /Outreach & Forms/ }).click();
    const queueBtn = page.getByTestId('campaigns-queue-batch-outreach');
    await expect(queueBtn).toBeVisible();
    await queueBtn.click();

    const tray = page.getByTestId('background-jobs-tray');
    await expect(tray).toBeVisible();
    await expect(tray).toContainText('Background Queue');
    await expect(tray).toContainText('100%', { timeout: 8000 });

    await page.getByTestId('outreach-tab-forms').click();
    await expect(page.getByTestId('lead-forms-topbar')).toBeVisible();
    await expect(page.getByTestId('lead-form-title-input')).toHaveValue(/Request-a-Quote/i);
  });

  test('records component mount times & virtualization savings via performance monitor hook', async ({
    page,
  }) => {
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    await page.getByTestId('contacts-open-csv-import').click();
    const bulkRows = Array.from({ length: 120 }, (_, i) =>
      `Perf Contact ${i + 1},perf${i + 1}@example.com,555-019-${String(i).padStart(4, '0')},Perf Org`
    ).join('\n');
    await page.getByTestId('contact-csv-textarea').fill(`Full Name,Email,Phone,Company\n${bulkRows}`);
    await expect(page.getByTestId('contact-csv-validation-banner')).toContainText('Schema validated');
    await page.getByTestId('contact-csv-sync-button').click();
    await expect(page.getByTestId('contact-csv-textarea')).toBeHidden();

    const tbody = page.getByTestId('contacts-virtualized-table').locator('tbody');
    await expect
      .poll(async () => Number(await tbody.getAttribute('data-virtual-total')))
      .toBeGreaterThanOrEqual(120);

    const perfReport = await page.evaluate(() => {
      const api = (
        window as Window & {
          __KESTREL_PERF__?: {
            getReport: () => {
              entries: Array<{
                componentName: string;
                mountMs: number;
                totalItems?: number;
                renderedItems?: number;
                domReductionPct?: number;
              }>;
              chunks: { loadedJsChunks: number };
            };
          };
        }
      ).__KESTREL_PERF__;
      return api ? api.getReport() : null;
    });

    expect(perfReport).not.toBeNull();
    expect(perfReport!.chunks.loadedJsChunks).toBeGreaterThan(0);
    expect(
      perfReport!.entries.some((e) => e.componentName === 'ContactsView' && e.mountMs > 0)
    ).toBe(true);
    const tableMetrics = perfReport!.entries.filter(
      (e) =>
        e.componentName === 'contacts-virtualized-table' &&
        typeof e.domReductionPct === 'number' &&
        e.domReductionPct > 0
    );
    expect(tableMetrics.length).toBeGreaterThan(0);
  });

  test('adds, selects, and removes a custom AI chat & speech model inside AI Copilot and Settings without exposing key inputs', async ({
    page,
  }) => {
    await page.getByTestId('topbar-ai-copilot-button').click();
    await expect(page.getByTestId('ai-chat-panel')).toBeVisible();

    // Ensure no API key input field exists anywhere inside the modal
    const modal = page.getByRole('dialog', { name: 'Veylo AI Copilot' });
    await expect(modal.locator('input[type="password"]')).toHaveCount(0);

    await page.getByTestId('ai-add-custom-model-toggle').click();
    await page.getByTestId('custom-model-label-input').fill('Groq Llama 3.3 70B');
    await page.getByTestId('custom-model-id-input').fill('llama-3.3-70b-versatile');
    await page.getByTestId('custom-model-provider-select').selectOption('custom-api');
    await page.getByTestId('custom-model-endpoint-input').fill('https://api.groq.com/openai/v1');
    await page.getByTestId('save-custom-model-button').click();

    const modelSelect = page.getByTestId('ai-chat-model-select');
    await expect(modelSelect).toContainText('Groq Llama 3.3 70B');
    await expect(page.getByTestId('ai-chat-panel')).toContainText('https://api.groq.com/openai/v1');

    // Verify Voice Memo tab shows Speech-to-Text model selector
    await page.getByTestId('ai-tab-voice').click();
    await expect(page.getByTestId('ai-speech-model-select')).toBeVisible();

    // Verify custom model persists in localStorage and shows in SettingsView routing card
    const savedModels = await page.evaluate(() =>
      window.localStorage.getItem('kestrel_custom_ai_models')
    );
    expect(savedModels).toContain('llama-3.3-70b-versatile');

    await page.getByRole('button', { name: 'Close AI copilot' }).click();
    await page.locator('aside').getByRole('button', { name: 'Settings' }).click();
    await page.getByTestId('settings-tab-byok').click();
    const settingsAiCard = page.getByTestId('settings-ai-models-card');
    await expect(settingsAiCard).toBeVisible();
    await expect(settingsAiCard.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByTestId('settings-general-ai-select')).toContainText('Groq Llama 3.3 70B');

    // Remove the custom model cleanly from AI Copilot
    await page.getByTestId('topbar-ai-copilot-button').click();
    await page.getByTestId('ai-delete-custom-model').click();
    await expect(page.getByTestId('ai-chat-model-select')).not.toContainText('Groq Llama 3.3 70B');
  });
});
