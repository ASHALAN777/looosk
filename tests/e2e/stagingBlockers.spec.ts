import { expect, test, type Page } from '@playwright/test';

const CHROME_HEADLESS_PATH =
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

test.use({
  launchOptions: {
    executablePath: CHROME_HEADLESS_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  },
});

const MOCK_PUBLIC_FORM = {
  ok: true,
  form: {
    workspaceId: 'ws_staging_demo',
    formId: 'form_demo_1',
    title: 'Request a Product Demo',
    subtitle: 'Tell us about your team and we will follow up.',
    brandColor: '#2563eb',
    buttonText: 'Request Demo',
    thankYouMessage: 'Thanks! We received your request.',
    active: true,
    fields: [
      { id: 'f_name', type: 'full_name', label: 'Full Name', placeholder: 'Jordan Lee', required: true },
      { id: 'f_email', type: 'work_email', label: 'Work Email', placeholder: 'jordan@acme.com', required: true },
      { id: 'f_company', type: 'company_name', label: 'Company', placeholder: 'Acme Corp', required: false },
    ],
  },
};

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function enterDemoMode(page: Page, width: number) {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  const demoBtn = page.getByRole('button', { name: /Try Live Demo/i });
  await demoBtn.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
  if (await demoBtn.isVisible().catch(() => false)) {
    await demoBtn.click();
  }
  if (width >= 1024) {
    await expect(page.locator('aside')).toBeVisible();
  } else {
    await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible();
  }
}

async function clickNavItem(page: Page, width: number, name: RegExp) {
  if (width >= 1024) {
    await page.locator('aside').getByRole('button', { name }).click();
  } else {
    const dialog = page.getByRole('dialog', { name: 'Navigation sidebar' });
    if (!(await dialog.isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await expect(dialog).toBeVisible();
    }
    await dialog.getByRole('button', { name }).click();
  }
}

for (const vp of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]) {
  test.describe(`Staging Blockers & Custom Role Builder (${vp.name} ${vp.width}x${vp.height})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('Public Lead Form: light default, ?theme= overrides, ?embed=1, loading, 404, validation, submit, zero overflow', async ({
      page,
    }) => {
      // 1. Delayed response to verify loading state + default light theme
      await page.route('**/api/public/forms/ws_staging_demo/form_demo_1', async (route) => {
        await new Promise((r) => setTimeout(r, 350));
        await route.fulfill({ json: MOCK_PUBLIC_FORM });
      });
      await page.route('**/api/public/leads/ws_staging_demo', async (route) => {
        await route.fulfill({ json: { ok: true, id: 'lead_1' } });
      });

      await page.goto('/f/ws_staging_demo/form_demo_1');
      await expect(page.getByText('Loading form...')).toBeVisible();
      await expect(page.getByTestId('public-form-page')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await assertNoHorizontalOverflow(page);

      // 2. Required field validation blocks empty submit
      await page.getByRole('button', { name: 'Request Demo' }).click();
      await expect(page.getByTestId('public-form-thank-you')).toBeHidden();

      // 3. Valid submit shows thank-you screen
      await page.getByPlaceholder('Jordan Lee').fill('Jordan Lee');
      await page.getByPlaceholder('jordan@acme.com').fill('jordan@acme.com');
      await page.getByRole('button', { name: 'Request Demo' }).click();
      await expect(page.getByTestId('public-form-thank-you')).toBeVisible();
      await expect(page.getByText('Thanks! We received your request.')).toBeVisible();

      // 4. Saved dark preference opens dark theme; ?theme=light overrides it
      await page.evaluate(() => window.localStorage.setItem('veylo_dark_mode', '1'));
      await page.goto('/f/ws_staging_demo/form_demo_1');
      await expect(page.getByTestId('public-form-page')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await assertNoHorizontalOverflow(page);

      await page.goto('/f/ws_staging_demo/form_demo_1?theme=light');
      await expect(page.getByTestId('public-form-page')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      // 5. ?theme=dark&embed=1 overrides saved light preference and applies embed mode
      await page.evaluate(() => window.localStorage.setItem('veylo_dark_mode', '0'));
      await page.goto('/f/ws_staging_demo/form_demo_1?theme=dark&embed=1');
      await expect(page.getByTestId('public-form-page')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await assertNoHorizontalOverflow(page);

      // 6. 404 unavailable form state
      await page.route('**/api/public/forms/ws_staging_demo/missing_form', async (route) => {
        await route.fulfill({ status: 404, json: { ok: false, error: 'Not found' } });
      });
      await page.goto('/f/ws_staging_demo/missing_form');
      await expect(page.getByText(/unavailable or currently paused/i)).toBeVisible();
      await assertNoHorizontalOverflow(page);
    });

    test('Custom Role Builder: exact 5 groups, 15 permissions, Select All/Clear All, counter, light/dark, zero overflow', async ({
      page,
    }) => {
      await enterDemoMode(page, vp.width);
      await clickNavItem(page, vp.width, /Team Hub/i);
      await page.getByTestId('team-hub-tab-team-roles').click();

      const section = page.getByTestId('team-section-roles');
      await expect(section).toBeVisible();

      // Exact 5 groups present
      const groupIds = [
        'crm_operations',
        'team_collaboration',
        'sales_management',
        'analytics',
        'team_administration',
      ];
      for (const gid of groupIds) {
        await expect(page.getByTestId(`role-group-${gid}`)).toBeVisible();
      }
      await expect(page.locator('[data-testid^="role-group-select-all-"]')).toHaveCount(5);
      await expect(page.locator('[data-testid^="role-perm-"]')).toHaveCount(15);

      // Obsolete / admin-protected permissions must NOT exist
      for (const removed of [
        'manage_billing',
        'manage_team_members',
        'delete_workspace',
        'transfer_workspace_ownership',
        'view_team_overview',
        'manage_leads',
      ]) {
        await expect(page.getByTestId(`role-perm-${removed}`)).toHaveCount(0);
      }

      // Global Clear All -> 0 of 15 selected
      await page.getByTestId('custom-role-clear-all').click();
      await expect(page.getByTestId('custom-role-selected-counter')).toHaveText('0 of 15 selected');

      // Group Select All on Analytics -> 3 of 15 selected
      await page.getByTestId('role-group-select-all-analytics').click();
      await expect(page.getByTestId('custom-role-selected-counter')).toHaveText('3 of 15 selected');

      // Group Select All on Sales Management -> 5 of 15 selected
      await page.getByTestId('role-group-select-all-sales_management').click();
      await expect(page.getByTestId('custom-role-selected-counter')).toHaveText('5 of 15 selected');

      // Group Clear All on Analytics -> 2 of 15 selected
      await page.getByTestId('role-group-clear-all-analytics').click();
      await expect(page.getByTestId('custom-role-selected-counter')).toHaveText('2 of 15 selected');

      // Global Select All -> 15 of 15 selected
      await page.getByTestId('custom-role-select-all').click();
      await expect(page.getByTestId('custom-role-selected-counter')).toHaveText('15 of 15 selected');

      // Light mode overflow check + screenshot
      await assertNoHorizontalOverflow(page);
      await page.screenshot({
        path: `/tmp/veylo-roles-${vp.name}-light.png`,
        fullPage: true,
      });

      // Toggle dark mode via document class/attr check and verify zero overflow + screenshot
      await page.evaluate(() => {
        document.documentElement.classList.add('dark');
        document.documentElement.setAttribute('data-theme', 'dark');
      });
      await assertNoHorizontalOverflow(page);
      await page.screenshot({
        path: `/tmp/veylo-roles-${vp.name}-dark.png`,
        fullPage: true,
      });
    });

    test('Outreach view loads cleanly with no horizontal overflow and composer controls visible', async ({
      page,
    }) => {
      await enterDemoMode(page, vp.width);
      await clickNavItem(page, vp.width, /Outreach/i);
      await expect(page.getByTestId('outreach-tab-compose')).toBeVisible();
      await expect(page.getByTestId('outreach-tab-history')).toBeVisible();
      await assertNoHorizontalOverflow(page);

      await page.getByTestId('outreach-tab-history').click();
      await assertNoHorizontalOverflow(page);
    });
  });
}
