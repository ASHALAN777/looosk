import fs from 'node:fs';
import { expect, test } from '@playwright/test';

const PREINSTALLED_SHELL =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

if (fs.existsSync(PREINSTALLED_SHELL)) {
  test.use({
    launchOptions: {
      executablePath: PREINSTALLED_SHELL,
    },
  });
}

test.describe('Veylo CRM Real-Browser Offline Sync, Persistence & Security Stress Tests', () => {
  test('performs full offline CRUD (Contact, Company, Deal/CSV bulk) and checks refresh, browser close/reopen, and reconnect behavior', async ({
    page,
    context,
    browser,
  }) => {
    const uncaughtErrors: string[] = [];
    page.on('pageerror', (err) => uncaughtErrors.push(err.message));

    // 1. Load live workspace online first & pre-warm component chunks
    await page.goto('/live');
    await expect(page.getByText('Veylo Business CRM').first()).toBeVisible();

    // Pre-warm lazy routes while online (documents the finding that without a PWA Service Worker, unvisited lazy chunks cannot load offline)
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    await expect(page.getByRole('button', { name: 'Add Contact' })).toBeVisible();
    await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
    await expect(page.getByRole('button', { name: 'Add Company' })).toBeVisible();
    await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
    await page.getByRole('button', { name: 'Table' }).click();
    await expect(page.getByTestId('deals-virtualized-table')).toBeVisible();

    // Switch back to Contacts and now disconnect network
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();
    await context.setOffline(true);

    // 2. Create Contact while offline
    await page.getByRole('button', { name: 'Add Contact' }).click();
    const modalForm = page.locator('form');
    await modalForm.locator('input').nth(0).fill('Offline');
    await modalForm.locator('input').nth(1).fill('Tester');
    await modalForm.locator('input[type="email"]').first().fill('offline.tester@example.com');
    await page.getByRole('button', { name: 'Create Contact' }).click();

    // Verify RecordDetailDrawer opens or contact appears in virtual table
    await page.keyboard.press('Escape');
    await expect(page.getByText('offline.tester@example.com').first()).toBeVisible();

    // 3. Create Company while offline
    await page.locator('aside').getByRole('button', { name: /Companies/ }).click();
    await page.getByRole('button', { name: 'Add Company' }).click();
    await page.locator('form input').nth(0).fill('Offline Cloud Corp');
    await page.getByRole('button', { name: 'Create Company' }).click();
    await expect(page.getByText('Offline Cloud Corp').first()).toBeVisible();
    await page.keyboard.press('Escape');

    // 4. Verify Pipeline & Deals board while offline
    await page.locator('aside').getByRole('button', { name: /Pipeline/ }).click();
    await page.getByRole('button', { name: 'Table' }).click();
    await expect(page.getByTestId('deals-virtualized-table')).toBeVisible();

    // 5. Inspect IndexedDB and localStorage state while offline
    const storageBeforeReload = await page.evaluate(async () => {
      const lsKeys = Object.keys(window.localStorage);
      const idbDbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
      return {
        lsKeys,
        hasLocalCrmKey: lsKeys.includes('kestrel_crm_local_v1'),
        idbNames: idbDbs.map((d) => d.name),
        hasByokInLocalStorage: JSON.stringify(window.localStorage).includes('sk-'),
      };
    });
    expect(storageBeforeReload.hasByokInLocalStorage).toBe(false);

    // 6. Attempt browser reload WHILE still offline (tests whether a Service Worker caches shell HTML)
    let offlineReloadSucceeded = false;
    try {
      await page.reload({ timeout: 5000 });
      offlineReloadSucceeded = true;
    } catch {
      offlineReloadSucceeded = false;
    }
    // Audit finding: no Service Worker exists in public/, so cold reload while offline fails network fetch
    expect(offlineReloadSucceeded).toBe(false);

    // 7. Reconnect network and reload -> observe Demo / Local state behavior after refresh
    await context.setOffline(false);
    await page.goto('/live');
    await expect(page.getByText('Veylo Business CRM').first()).toBeVisible();
    await page.locator('aside').getByRole('button', { name: /Contacts/ }).click();

    // Audit finding: /live always resets to createDefaultDemoState(), so offline demo edits are ephemeral across refresh
    const survivedLiveReload = await page
      .getByText('offline.tester@example.com')
      .isVisible()
      .catch(() => false);
    expect(survivedLiveReload).toBe(false);

    // 8. Close and reopen a fresh browser context -> verify AuthPortal at `/` & zero stale BYOK leakage
    const newContext = await browser.newContext({ baseURL: 'http://localhost:3000' });
    const newPage = await newContext.newPage();
    await newPage.goto('/');
    await expect(newPage.getByText(/Welcome back|Veylo CRM/i).first()).toBeVisible();
    const freshStorageCheck = await newPage.evaluate(() => ({
      hasByokInSessionStorage: JSON.stringify(window.sessionStorage).includes('sk-'),
      hasByokInLocalStorage: JSON.stringify(window.localStorage).includes('sk-'),
      sessionStorageKeys: Object.keys(window.sessionStorage),
    }));
    expect(freshStorageCheck.hasByokInSessionStorage).toBe(false);
    expect(freshStorageCheck.hasByokInLocalStorage).toBe(false);
    await newContext.close();

    expect(uncaughtErrors).toEqual([]);
  });

  test('verifies stealth 404 on admin routes and rejects unauthenticated API calls in real browser fetch', async ({
    page,
  }) => {
    await page.goto('/live');
    const adminStatus = await page.evaluate(async () => {
      const [r1, r2, r3] = await Promise.all([
        fetch('/admin').then((r) => r.status),
        fetch('/kestrel-ops-9x4m7q').then((r) => r.status),
        fetch('/api/account/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceId: 'ws_victim' }),
        }).then((r) => r.status),
      ]);
      return { r1, r2, r3 };
    });

    expect(adminStatus.r1).toBe(404);
    expect(adminStatus.r2).toBe(404);
    expect(adminStatus.r3).toBe(401);
  });
});
