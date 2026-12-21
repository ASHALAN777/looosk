# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: crm.spec.ts >> Veylo CRM Core Flows & CSV Schema Validation >> navigates views, switches Simple/Complete mode, and opens Command Palette (Cmd+K)
- Location: tests/e2e/crm.spec.ts:11:3

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: getByRole('dialog', { name: 'Command palette' })
Expected: visible
Timeout: 8000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" getByRole('dialog', { name: 'Command palette' }) with timeout 8000ms
  - waiting for getByRole('dialog', { name: 'Command palette' })

```

```yaml
- img "Veylo CRM workspace"
- img "Veylo"
- text: Veylo Dual-Mode Revenue CRM
- button "Try Live Demo"
- text: Verified Zero-Trust Firestore Sync
- heading "Sign in to sync pipelines, contacts, quotes & backups across every device." [level=1]
- text: Strict per-owner ABAC security rules with verified identity checks Instant switch between Simple daily CRM & Complete enterprise suite 1-click JSON database export & restore anytime with zero lock-in
- paragraph: Protected by Firebase Authentication, rate-limited API proxy & strict server headers.
- paragraph: Firebase Environment Configuration Needed
- paragraph: Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_PROJECT_ID, and VITE_FIREBASE_APP_ID in .env (or hosting secrets) to enable account sign-in, or explore the Interactive Live Demo below.
- tablist "Authentication mode":
  - tab "Sign In" [selected]
  - tab "Sign Up"
  - tab "Reset"
- heading "Welcome back" [level=2]
- paragraph: Sign in with Google or your workspace email and password.
- button "Continue with Google"
- button "Continue with Microsoft"
- text: or with email Work Email
- textbox "Work Email" [required]:
  - /placeholder: you@company.com
- text: Password
- button "Forgot password?"
- textbox "Password" [required]:
  - /placeholder: ••••••••
- button "Show password"
- button "Sign In"
- text: New to Veylo CRM?
- button "Create an account"
```

# Test source

```ts
  1   | import { expect, test } from '@playwright/test';
  2   | 
  3   | test.describe('Veylo CRM Core Flows & CSV Schema Validation', () => {
  4   |   test.beforeEach(async ({ page }) => {
  5   |     await page.goto('/');
  6   |     await page.evaluate(() => window.localStorage.clear());
  7   |     await page.reload();
  8   |     await expect(page.getByText('Veylo CRM').first()).toBeVisible();
  9   |   });
  10  | 
  11  |   test('navigates views, switches Simple/Complete mode, and opens Command Palette (Cmd+K)', async ({
  12  |     page,
  13  |   }) => {
  14  |     // Open Command Palette via keyboard shortcut
  15  |     await page.keyboard.press('Control+k');
  16  |     const palette = page.getByRole('dialog', { name: 'Command palette' });
> 17  |     await expect(palette).toBeVisible();
      |                           ^ Error: expect(locator).toBeVisible() failed
  18  |     await page.keyboard.press('Escape');
  19  |     await expect(palette).toBeHidden();
  20  | 
  21  |     // Switch between Simple and Complete modes
  22  |     await page.getByRole('tab', { name: 'Simple' }).click();
  23  |     await expect(page.getByRole('button', { name: 'Today' })).toBeVisible();
  24  |     await page.getByRole('tab', { name: 'Complete' }).click();
  25  |     await expect(page.getByRole('button', { name: 'Companies' })).toBeVisible();
  26  |   });
  27  | 
  28  |   test('ContactsView CSV import blocks sync on unmapped headers and unblocks when mapped against DEFAULT_CUSTOM_FIELDS', async ({
  29  |     page,
  30  |   }) => {
  31  |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  32  |     await page.getByTestId('contacts-open-csv-import').click();
  33  | 
  34  |     const textarea = page.getByTestId('contact-csv-textarea');
  35  |     const syncBtn = page.getByTestId('contact-csv-sync-button');
  36  |     const banner = page.getByTestId('contact-csv-validation-banner');
  37  | 
  38  |     // Paste CSV with an unknown header that does not match DEFAULT_CUSTOM_FIELDS or Contact schema
  39  |     await textarea.fill(
  40  |       `Full Name,Email,Preferred Contact Channel,UnknownHeaderX\nElena Vance,elena.vance@testco.io,WhatsApp,abc`
  41  |     );
  42  | 
  43  |     // Sync button must be disabled and banner must explain why sync is blocked
  44  |     await expect(banner).toContainText('Sync blocked');
  45  |     await expect(banner).toContainText('UnknownHeaderX');
  46  |     await expect(syncBtn).toBeDisabled();
  47  | 
  48  |     // Explicitly map UnknownHeaderX -> Ignore Column
  49  |     await page
  50  |       .getByLabel('Map header UnknownHeaderX')
  51  |       .selectOption('ignore');
  52  | 
  53  |     // Validation clears and Sync button becomes enabled
  54  |     await expect(banner).toContainText('Schema validated');
  55  |     await expect(syncBtn).toBeEnabled();
  56  | 
  57  |     await syncBtn.click();
  58  |     await expect(textarea).toBeHidden();
  59  |     await expect(page.getByText('Elena Vance')).toBeVisible();
  60  | 
  61  |     // Verify Audit Log captured BULK_CONTACTS_IMPORTED
  62  |     await page.locator('aside').getByRole('button', { name: 'Settings' }).click();
  63  |     await page.getByTestId('settings-tab-security').click();
  64  |     await expect(page.getByText('BULK CONTACTS IMPORTED')).toBeVisible();
  65  |   });
  66  | 
  67  |   test('CompaniesView CSV import validates headers against schema before syncing', async ({
  68  |     page,
  69  |   }) => {
  70  |     await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
  71  |     await page.getByTestId('companies-open-csv-import').click();
  72  | 
  73  |     const textarea = page.getByTestId('company-csv-textarea');
  74  |     const syncBtn = page.getByTestId('company-csv-sync-button');
  75  |     const banner = page.getByTestId('company-csv-validation-banner');
  76  | 
  77  |     // Bad header blocks sync
  78  |     await textarea.fill(
  79  |       `Company Name,Industry,BogusCompanyHeader\nApex Robotics,Automation,value1`
  80  |     );
  81  |     await expect(banner).toContainText('Sync blocked');
  82  |     await expect(syncBtn).toBeDisabled();
  83  | 
  84  |     // Resolve by ignoring the bogus column
  85  |     await page.getByLabel('Map company header BogusCompanyHeader').selectOption('ignore');
  86  |     await expect(banner).toContainText('Schema validated');
  87  |     await expect(syncBtn).toBeEnabled();
  88  | 
  89  |     await syncBtn.click();
  90  |     await expect(textarea).toBeHidden();
  91  |     await expect(page.getByText('Apex Robotics')).toBeVisible();
  92  |   });
  93  | 
  94  |   test('navigates to separate /signup, /login, and /reset pages without rendering Live Demo underneath', async ({
  95  |     page,
  96  |   }) => {
  97  |     await page.locator('aside').getByRole('button', { name: 'Sign Up' }).click();
  98  |     await expect(page).toHaveURL(/\/signup$/);
  99  |     await expect(page.getByTestId('auth-standalone-page')).toBeVisible();
  100 |     await expect(page.getByText('Create your Veylo account')).toBeVisible();
  101 |     await expect(page.getByText('Password strength')).toBeVisible();
  102 |     await expect(page.locator('aside')).toHaveCount(0);
  103 | 
  104 |     await page.getByRole('tab', { name: 'Sign In' }).click();
  105 |     await expect(page).toHaveURL(/\/login$/);
  106 |     await expect(page.getByText('Welcome back')).toBeVisible();
  107 |     await expect(page.locator('aside')).toHaveCount(0);
  108 | 
  109 |     await page.getByRole('tab', { name: 'Reset' }).click();
  110 |     await expect(page).toHaveURL(/\/reset$/);
  111 |     await expect(page.getByText('Reset your password')).toBeVisible();
  112 |     await expect(page.locator('aside')).toHaveCount(0);
  113 | 
  114 |     await page.getByRole('button', { name: 'Back to Live Demo' }).first().click();
  115 |     await expect(page).toHaveURL(/\/$/);
  116 |     await expect(page.locator('aside')).toBeVisible();
  117 |   });
```