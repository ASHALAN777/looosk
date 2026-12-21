# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: offlineStress.spec.ts >> Veylo CRM Real-Browser Offline Sync, Persistence & Security Stress Tests >> performs full offline CRUD (Contact, Company, Deal/CSV bulk) and checks refresh, browser close/reopen, and reconnect behavior
- Location: tests/e2e/offlineStress.spec.ts:16:3

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: getByText('Veylo Business CRM').first()
Expected: visible
Timeout: 8000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" getByText('Veylo Business CRM').first() with timeout 8000ms
  - waiting for getByText('Veylo Business CRM').first()

```

```yaml
- complementary:
  - img "Veylo"
  - img "Veylo"
  - text: Live Demo CRM
  - button "Collapse sidebar"
  - navigation:
    - paragraph: Overview
    - button "Dashboard"
    - button "Veylo AI"
    - button "Team Hub 2"
    - paragraph: Sales CRM
    - button "Pipeline 5"
    - button "Contacts & Leads 8"
    - button "Companies 5"
    - button "Quotes & Invoices 4"
    - button "Activities 4"
    - button "Files 3"
    - paragraph: Outreach
    - button "Email Outreach"
    - button "WhatsApp"
    - paragraph: Growth & Insights
    - button "Lead Forms"
    - button "Scheduler"
    - button "Reports"
    - button "History"
    - paragraph: Workspace
    - button "Pricing & Billing"
    - button "Feedback"
    - button "Settings"
  - text: WO
  - paragraph: Workspace Owner
  - paragraph: Live Demo
  - button "Quick Tour and Setup"
  - button "Sign In"
- text: Interactive Live Demo — Changes reset on refresh.
- button "Sign Up to Save Your Data"
- banner:
  - heading "Executive Overview" [level=1]
  - tablist "CRM interface complexity":
    - tab "Simple"
    - tab "Complete" [selected]
  - textbox "Search CRM..."
  - button "Open Command Palette": K
  - button "Switch to Dark Mode"
  - button "View Pricing & Billing or sign up to activate a cloud workspace"
  - button "Veylo AI — Chat or extract CRM records from notes, audio & photos"
  - button "Sign In"
  - button "Sign Up"
  - button "New Record"
- main:
  - region "Key Performance Metrics":
    - article:
      - text: Open Pipeline Value
      - paragraph: $63,700.00
      - paragraph: 5 active deals · weighted $42.6K
    - article:
      - text: Won Revenue
      - paragraph: $21,000.00
      - paragraph: 60% of $35K goal
    - article:
      - text: Active Deals
      - paragraph: "5"
      - paragraph: 2 closing this week · 2 won / 1 lost
    - article:
      - text: Win Rate
      - paragraph: 67%
      - paragraph: 3 closed deals
  - region "CRM Record Totals":
    - button "Total Contacts 8"
    - button "Total Companies 5"
    - text: Won Deals 2 Lost Deals 1
  - article:
    - heading "Monthly Closed Revenue" [level=2]
    - paragraph: Last 6 UTC months from won deals
    - text: Dec · $21,000.00 (2 deals)
    - group "Monthly Revenue Bars":
      - 'button "Jul: $0.00 (0 won deals)"': $0
      - 'button "Aug: $0.00 (0 won deals)"': $0
      - 'button "Sep: $0.00 (0 won deals)"': $0
      - 'button "Oct: $0.00 (0 won deals)"': $0
      - 'button "Nov: $0.00 (0 won deals)"': $0
      - 'button "Dec: $21,000.00 (2 won deals)"': $21K
    - text: Jul Aug Sep Oct Nov Dec
  - article:
    - heading "Priority Follow-Up Tasks" [level=2]
    - paragraph: Open touchpoints requiring rep action
    - text: 4 open · 1 overdue
    - checkbox "Follow up on Bluebell Dental proposal signature Task · Daniel Ortiz · Bluebell Dental Studio"
    - paragraph: Follow up on Bluebell Dental proposal signature
    - paragraph: Task · Daniel Ortiz · Bluebell Dental Studio
    - text: Overdue
    - checkbox "Final MSA & pricing alignment call with Rachel Call · Rachel Kovacs · Vanguard Freight & Logistics"
    - paragraph: Final MSA & pricing alignment call with Rachel
    - paragraph: Call · Rachel Kovacs · Vanguard Freight & Logistics
    - text: Today
    - checkbox "Partner portal workflow walkthrough Meeting · Priya Nair · Clearwater Advisory Group"
    - paragraph: Partner portal workflow walkthrough
    - paragraph: Meeting · Priya Nair · Clearwater Advisory Group
    - text: Dec 23, 2026
    - checkbox "Send onboarding checklist & setup video to Hannah Email · Hannah Kim · Bluebell Dental Studio"
    - paragraph: Send onboarding checklist & setup video to Hannah
    - paragraph: Email · Hannah Kim · Bluebell Dental Studio
    - text: Dec 24, 2026
    - button "Log Task"
    - button "View Full Queue →"
  - article:
    - heading "Active Pipeline Deals" [level=2]
    - paragraph: Latest opportunities with probability and close forecast
    - button "Open Pipeline Board →"
    - table:
      - rowgroup:
        - row "Deal Name Company Stage Value Close Date":
          - columnheader "Deal Name"
          - columnheader "Company"
          - columnheader "Stage"
          - columnheader "Value"
          - columnheader "Close Date"
      - rowgroup:
        - row "Loom & Timber Studio Seat Expansion Loom & Timber Architecture Discovery $4,800.00 Jan 20, 2027":
          - cell "Loom & Timber Studio Seat Expansion"
          - cell "Loom & Timber Architecture"
          - cell "Discovery"
          - cell "$4,800.00"
          - cell "Jan 20, 2027"
        - row "Clearwater Partner Portal Setup Clearwater Advisory Group Qualified $11,200.00 Jan 11, 2027":
          - cell "Clearwater Partner Portal Setup"
          - cell "Clearwater Advisory Group"
          - cell "Qualified"
          - cell "$11,200.00"
          - cell "Jan 11, 2027"
        - row "Bluebell Patient Intake & CRM Rollout Bluebell Dental Studio Proposal $8,400.00 Jan 4, 2027":
          - cell "Bluebell Patient Intake & CRM Rollout"
          - cell "Bluebell Dental Studio"
          - cell "Proposal"
          - cell "$8,400.00"
          - cell "Jan 4, 2027"
        - row "Northstar 4-Cafe Rollout Onboarding Northstar Roasters Co. Team Training $14,800.00 Dec 27, 2026":
          - cell "Northstar 4-Cafe Rollout Onboarding"
          - cell "Northstar Roasters Co."
          - cell "Team Training"
          - cell "$14,800.00"
          - cell "Dec 27, 2026"
        - row "Vanguard 3-Hub Operations Suite Vanguard Freight & Logistics Negotiation $24,500.00 Dec 25, 2026":
          - cell "Vanguard 3-Hub Operations Suite"
          - cell "Vanguard Freight & Logistics"
          - cell "Negotiation"
          - cell "$24,500.00"
          - cell "Dec 25, 2026"
  - article:
    - heading "Stage Distribution" [level=2]
    - button "Add Deal"
    - text: Discovery 1 ($4.8K) Qualified 1 ($11.2K) Proposal 1 ($8.4K) Negotiation 1 ($24.5K) Closed Won 2 ($21K)
    - heading "Recent Activities" [level=3]
    - button "All (7)"
    - list:
      - listitem: Email · Send onboarding checklist & setup video to Hannah Dec 24, 2026
      - listitem: Meeting · Partner portal workflow walkthrough Dec 23, 2026
      - listitem: Call · Final MSA & pricing alignment call with Rachel Dec 21, 2026
```

# Test source

```ts
  1   | import fs from 'node:fs';
  2   | import { expect, test } from '@playwright/test';
  3   | 
  4   | const PREINSTALLED_SHELL =
  5   |   '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';
  6   | 
  7   | if (fs.existsSync(PREINSTALLED_SHELL)) {
  8   |   test.use({
  9   |     launchOptions: {
  10  |       executablePath: PREINSTALLED_SHELL,
  11  |     },
  12  |   });
  13  | }
  14  | 
  15  | test.describe('Veylo CRM Real-Browser Offline Sync, Persistence & Security Stress Tests', () => {
  16  |   test('performs full offline CRUD (Contact, Company, Deal/CSV bulk) and checks refresh, browser close/reopen, and reconnect behavior', async ({
  17  |     page,
  18  |     context,
  19  |     browser,
  20  |   }) => {
  21  |     const uncaughtErrors: string[] = [];
  22  |     page.on('pageerror', (err) => uncaughtErrors.push(err.message));
  23  | 
  24  |     // 1. Load live workspace online first & pre-warm component chunks
  25  |     await page.goto('/live');
> 26  |     await expect(page.getByText('Veylo Business CRM').first()).toBeVisible();
      |                                                                ^ Error: expect(locator).toBeVisible() failed
  27  | 
  28  |     // Pre-warm lazy routes while online (documents the finding that without a PWA Service Worker, unvisited lazy chunks cannot load offline)
  29  |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  30  |     await expect(page.getByRole('button', { name: 'Add Contact' })).toBeVisible();
  31  |     await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
  32  |     await expect(page.getByRole('button', { name: 'Add Company' })).toBeVisible();
  33  |     await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
  34  |     await page.getByRole('button', { name: 'Table' }).click();
  35  |     await expect(page.getByTestId('deals-virtualized-table')).toBeVisible();
  36  | 
  37  |     // Switch back to Contacts and now disconnect network
  38  |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  39  |     await context.setOffline(true);
  40  | 
  41  |     // 2. Create Contact while offline
  42  |     await page.getByRole('button', { name: 'Add Contact' }).click();
  43  |     const modalForm = page.locator('form');
  44  |     await modalForm.locator('input').nth(0).fill('Offline');
  45  |     await modalForm.locator('input').nth(1).fill('Tester');
  46  |     await modalForm.locator('input[type="email"]').first().fill('offline.tester@example.com');
  47  |     await page.getByRole('button', { name: 'Create Contact' }).click();
  48  | 
  49  |     // Verify RecordDetailDrawer opens or contact appears in virtual table
  50  |     await page.keyboard.press('Escape');
  51  |     await expect(page.getByText('offline.tester@example.com').first()).toBeVisible();
  52  | 
  53  |     // 3. Create Company while offline
  54  |     await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
  55  |     await page.getByRole('button', { name: 'Add Company' }).click();
  56  |     await page.locator('form input').nth(0).fill('Offline Cloud Corp');
  57  |     await page.getByRole('button', { name: 'Create Company' }).click();
  58  |     await expect(page.getByText('Offline Cloud Corp').first()).toBeVisible();
  59  |     await page.keyboard.press('Escape');
  60  | 
  61  |     // 4. Verify Pipeline & Deals board while offline
  62  |     await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
  63  |     await page.getByRole('button', { name: 'Table' }).click();
  64  |     await expect(page.getByTestId('deals-virtualized-table')).toBeVisible();
  65  | 
  66  |     // 5. Inspect IndexedDB and localStorage state while offline
  67  |     const storageBeforeReload = await page.evaluate(async () => {
  68  |       const lsKeys = Object.keys(window.localStorage);
  69  |       const idbDbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
  70  |       return {
  71  |         lsKeys,
  72  |         hasLocalCrmKey: lsKeys.includes('veylo_crm_local_v1'),
  73  |         idbNames: idbDbs.map((d) => d.name),
  74  |         hasByokInLocalStorage: JSON.stringify(window.localStorage).includes('sk-'),
  75  |       };
  76  |     });
  77  |     expect(storageBeforeReload.hasByokInLocalStorage).toBe(false);
  78  | 
  79  |     // 6. Attempt browser reload WHILE still offline (tests whether a Service Worker caches shell HTML)
  80  |     let offlineReloadSucceeded = false;
  81  |     try {
  82  |       await page.reload({ timeout: 5000 });
  83  |       offlineReloadSucceeded = true;
  84  |     } catch {
  85  |       offlineReloadSucceeded = false;
  86  |     }
  87  |     // Audit finding: no Service Worker exists in public/, so cold reload while offline fails network fetch
  88  |     expect(offlineReloadSucceeded).toBe(false);
  89  | 
  90  |     // 7. Reconnect network and reload -> observe Demo / Local state behavior after refresh
  91  |     await context.setOffline(false);
  92  |     await page.goto('/live');
  93  |     await expect(page.getByText('Veylo Business CRM').first()).toBeVisible();
  94  |     await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
  95  | 
  96  |     // Audit finding: /live always resets to createDefaultDemoState(), so offline demo edits are ephemeral across refresh
  97  |     const survivedLiveReload = await page
  98  |       .getByText('offline.tester@example.com')
  99  |       .isVisible()
  100 |       .catch(() => false);
  101 |     expect(survivedLiveReload).toBe(false);
  102 | 
  103 |     // 8. Close and reopen a fresh browser context -> verify AuthPortal at `/` & zero stale BYOK leakage
  104 |     const newContext = await browser.newContext({ baseURL: 'http://localhost:3000' });
  105 |     const newPage = await newContext.newPage();
  106 |     await newPage.goto('/');
  107 |     await expect(newPage.getByText(/Welcome back|Veylo CRM/i).first()).toBeVisible();
  108 |     const freshStorageCheck = await newPage.evaluate(() => ({
  109 |       hasByokInSessionStorage: JSON.stringify(window.sessionStorage).includes('sk-'),
  110 |       hasByokInLocalStorage: JSON.stringify(window.localStorage).includes('sk-'),
  111 |       sessionStorageKeys: Object.keys(window.sessionStorage),
  112 |     }));
  113 |     expect(freshStorageCheck.hasByokInSessionStorage).toBe(false);
  114 |     expect(freshStorageCheck.hasByokInLocalStorage).toBe(false);
  115 |     await newContext.close();
  116 | 
  117 |     expect(uncaughtErrors).toEqual([]);
  118 |   });
  119 | 
  120 |   test('verifies stealth 404 on admin routes and rejects unauthenticated API calls in real browser fetch', async ({
  121 |     page,
  122 |   }) => {
  123 |     await page.goto('/live');
  124 |     const adminStatus = await page.evaluate(async () => {
  125 |       const [r1, r2, r3] = await Promise.all([
  126 |         fetch('/admin').then((r) => r.status),
```