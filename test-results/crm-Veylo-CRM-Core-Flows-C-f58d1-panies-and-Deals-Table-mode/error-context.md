# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: crm.spec.ts >> Veylo CRM Core Flows & CSV Schema Validation >> renders virtualized sticky-header tables for Contacts, Companies, and Deals Table mode
- Location: tests/e2e/crm.spec.ts:119:3

# Error details

```
Test timeout of 30000ms exceeded.
```

```
Error: locator.click: Test timeout of 30000ms exceeded.
Call log:
  - waiting for locator('aside').getByRole('button', { name: /Contacts/ })

```

# Page snapshot

```yaml
- generic [ref=f1e3]:
  - generic [ref=f1e4]:
    - img "Veylo CRM workspace"
    - generic [ref=f1e5]:
      - generic [ref=f1e6]:
        - img "Veylo" [ref=f1e8]
        - generic [ref=f1e9]:
          - generic [ref=f1e10]: Veylo
          - generic [ref=f1e11]: Dual-Mode Revenue CRM
      - button "Try Live Demo" [ref=f1e12] [cursor=pointer]
    - generic [ref=f1e14]:
      - generic [ref=f1e15]: Verified Zero-Trust Firestore Sync
      - heading "Sign in to sync pipelines, contacts, quotes & backups across every device." [level=1] [ref=f1e20]
      - generic [ref=f1e21]:
        - generic [ref=f1e22]: Strict per-owner ABAC security rules with verified identity checks
        - generic [ref=f1e26]: Instant switch between Simple daily CRM & Complete enterprise suite
        - generic [ref=f1e30]: 1-click JSON database export & restore anytime with zero lock-in
    - paragraph [ref=f1e34]: Protected by Firebase Authentication, rate-limited API proxy & strict server headers.
  - generic [ref=f1e37]:
    - generic [ref=f1e38]:
      - paragraph [ref=f1e39]: Firebase Environment Configuration Needed
      - paragraph [ref=f1e40]: Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_PROJECT_ID, and VITE_FIREBASE_APP_ID in .env (or hosting secrets) to enable account sign-in, or explore the Interactive Live Demo below.
    - tablist "Authentication mode" [ref=f1e41]:
      - tab "Sign In" [selected] [ref=f1e42] [cursor=pointer]
      - tab "Sign Up" [ref=f1e43] [cursor=pointer]
      - tab "Reset" [ref=f1e44] [cursor=pointer]
    - generic [ref=f1e45]:
      - heading "Welcome back" [level=2] [ref=f1e46]
      - paragraph [ref=f1e47]: Sign in with Google or your workspace email and password.
    - generic [ref=f1e48]:
      - button "Continue with Google" [ref=f1e49] [cursor=pointer]
      - button "Continue with Microsoft" [ref=f1e56] [cursor=pointer]
    - generic [ref=f1e63]: or with email
    - generic [ref=f1e67]:
      - generic [ref=f1e68]:
        - generic [ref=f1e69]: Work Email
        - textbox "Work Email" [required] [ref=f1e70]:
          - /placeholder: you@company.com
      - generic [ref=f1e71]:
        - generic [ref=f1e72]:
          - generic [ref=f1e73]: Password
          - button "Forgot password?" [ref=f1e74] [cursor=pointer]
        - generic [ref=f1e75]:
          - textbox "Password" [required] [ref=f1e76]:
            - /placeholder: ••••••••
          - button "Show password" [ref=f1e77] [cursor=pointer]
      - button "Sign In" [ref=f1e81] [cursor=pointer]
    - generic [ref=f1e86]:
      - generic [ref=f1e87]: New to Veylo CRM?
      - button "Create an account" [ref=f1e88] [cursor=pointer]
```

# Test source

```ts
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
  118 | 
  119 |   test('renders virtualized sticky-header tables for Contacts, Companies, and Deals Table mode', async ({
  120 |     page,
  121 |   }) => {
  122 |     // Contacts virtualized table
> 123 |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
      |                                                                           ^ Error: locator.click: Test timeout of 30000ms exceeded.
  124 |     const contactsTable = page.getByTestId('contacts-virtualized-table');
  125 |     await expect(contactsTable).toBeVisible();
  126 |     await expect(contactsTable.locator('thead')).toHaveClass(/sticky/);
  127 | 
  128 |     // Companies virtualized table
  129 |     await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
  130 |     const companiesTable = page.getByTestId('companies-virtualized-table');
  131 |     await expect(companiesTable).toBeVisible();
  132 |     await expect(companiesTable.locator('thead')).toHaveClass(/sticky/);
  133 | 
  134 |     // Deals Pipeline -> Table view lazy-loads DealsTableView with virtualization
  135 |     await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
  136 |     await page.getByRole('button', { name: 'Table' }).click();
  137 |     const dealsTable = page.getByTestId('deals-virtualized-table');
  138 |     await expect(dealsTable).toBeVisible();
  139 |     await expect(dealsTable.locator('thead')).toHaveClass(/sticky/);
  140 | 
  141 |     // Import 120 contacts and verify DOM row count stays windowed (<= 35 rendered rows vs >= 120 total)
  142 |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  143 |     await page.getByTestId('contacts-open-csv-import').click();
  144 |     const bulkRows = Array.from({ length: 120 }, (_, i) =>
  145 |       `Bulk Contact ${i + 1},bulk${i + 1}@example.com,555-010-${String(i).padStart(4, '0')},Bulk Org ${i % 10}`
  146 |     ).join('\n');
  147 |     await page.getByTestId('contact-csv-textarea').fill(`Full Name,Email,Phone,Company\n${bulkRows}`);
  148 |     await expect(page.getByTestId('contact-csv-validation-banner')).toContainText('Schema validated');
  149 |     await page.getByTestId('contact-csv-sync-button').click();
  150 |     await expect(page.getByTestId('contact-csv-textarea')).toBeHidden();
  151 | 
  152 |     const tbody = contactsTable.locator('tbody');
  153 |     await expect.poll(async () => Number(await tbody.getAttribute('data-virtual-total'))).toBeGreaterThanOrEqual(120);
  154 |     const renderedCount = Number(await tbody.getAttribute('data-virtual-rendered'));
  155 |     expect(renderedCount).toBeGreaterThan(0);
  156 |     expect(renderedCount).toBeLessThanOrEqual(35);
  157 |   });
  158 | 
  159 |   test('keeps master admin unlinked in customer app and returns strict 404 on /admin and /kestrel-ops-9x4m7q without admin claim', async ({
  160 |     page,
  161 |   }) => {
  162 |     const publicHtml = await page.content();
  163 |     expect(publicHtml).not.toContain('/kestrel-ops-9x4m7q');
  164 |     expect(publicHtml).not.toContain('admin.html');
  165 |     expect(publicHtml).not.toContain('Master Admin');
  166 | 
  167 |     const adminRes = await page.goto('/admin');
  168 |     expect(adminRes?.status()).toBe(404);
  169 | 
  170 |     const privateRes = await page.goto('/kestrel-ops-9x4m7q');
  171 |     expect(privateRes?.status()).toBe(404);
  172 |   });
  173 | 
  174 |   test('replays 5-step Quick Tour walkthrough and exposes Multi-Cloud Storage & Email Adapters in Settings', async ({
  175 |     page,
  176 |   }) => {
  177 |     await page.getByTestId('sidebar-quick-tour').click();
  178 |     const modal = page.getByTestId('onboarding-walkthrough-modal');
  179 |     await expect(modal).toBeVisible();
  180 |     await expect(modal).toContainText('Contacts & Leads');
  181 | 
  182 |     await page.getByTestId('walkthrough-next-button').click();
  183 |     await expect(modal).toContainText('Pipeline Deals');
  184 |     await page.getByTestId('walkthrough-next-button').click();
  185 |     await expect(modal).toContainText('Quotes & Invoices');
  186 |     await page.getByTestId('walkthrough-next-button').click();
  187 |     await expect(modal).toContainText('Veylo AI Copilot');
  188 |     await page.getByTestId('walkthrough-next-button').click();
  189 |     await expect(modal).toContainText('Tasks & Daily Follow-Ups');
  190 | 
  191 |     await page.getByTestId('walkthrough-finish-button').click();
  192 |     await expect(modal).toBeHidden();
  193 | 
  194 |     await page.locator('aside').getByRole('button', { name: 'Settings' }).click();
  195 |     await page.getByTestId('settings-tab-byos').click();
  196 |     await expect(page.getByText('Microsoft OneDrive')).toBeVisible();
  197 |     await expect(page.getByText('Dropbox (App Folder)')).toBeVisible();
  198 |     await page.getByTestId('settings-tab-byok').click();
  199 |     await expect(page.getByTestId('settings-ai-models-card')).toBeVisible();
  200 |   });
  201 | 
  202 |   test('separates Outreach (email-only) and Lead Forms in sidebar navigation', async ({
  203 |     page,
  204 |   }) => {
  205 |     await page.locator('aside').getByTestId('sidebar-nav-outreach').click();
  206 |     await expect(page.getByTestId('outreach-tab-compose')).toBeVisible();
  207 |     await expect(page.getByTestId('outreach-recipient-count')).toBeVisible();
  208 |     await expect(page.getByTestId('outreach-primary-send-btn')).toBeVisible();
  209 |     // No WhatsApp or LinkedIn channel chrome inside Outreach
  210 |     await expect(page.getByText(/WhatsApp Message/i)).toHaveCount(0);
  211 |     await expect(page.getByText(/LinkedIn DM/i)).toHaveCount(0);
  212 | 
  213 |     await page.locator('aside').getByTestId('sidebar-nav-campaigns').click();
  214 |     await expect(page.getByTestId('lead-forms-topbar')).toBeVisible();
  215 |     await expect(page.getByTestId('lead-form-title-input')).toHaveValue(/Request-a-Quote/i);
  216 |     await expect(page.getByTestId('lead-forms-enquiries')).toBeVisible();
  217 |   });
  218 | 
  219 |   test('records component mount times & virtualization savings via performance monitor hook', async ({
  220 |     page,
  221 |   }) => {
  222 |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  223 |     await page.getByTestId('contacts-open-csv-import').click();
```