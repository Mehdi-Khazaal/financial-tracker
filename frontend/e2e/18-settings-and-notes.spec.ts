import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures';

/**
 * On a phone, against the real server: a note, a tag, a refund that arrives,
 * and a second device signed out from this one while this one stays in.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const API = 'http://127.0.0.1:8000';
const day = (back: number) => {
  const d = new Date(Date.now() - back * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const sideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const serious = async (page: Page) =>
  (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze())
    .violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => `${v.id}: ${v.nodes.map(n => n.html).join(' | ')}`);

test('a note, a tag and a refund on a purchase', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const cookies = await page.context().cookies();
  const headers = { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '), 'Content-Type': 'application/json', Origin: 'http://localhost:3000' };
  const post = async (path: string, data: unknown) => {
    const res = await request.post(`${API}${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return res.json();
  };
  const account = await post('/accounts/', { name: 'Everyday', type: 'checking', balance: 900 });
  await post('/transactions/', { account_id: account.id, amount: -80, description: 'Corner Shoes', transaction_date: day(6) });

  await page.goto('/transactions?tab=list');
  await page.getByText('Corner Shoes').first().tap();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Add a note' }).tap();
  await sheet.getByLabel('Note').fill('Wrong size');
  await sheet.getByRole('button', { name: 'Save changes' }).tap();
  await expect(sheet.getByRole('button', { name: /^Note: Wrong size/ })).toBeVisible();

  await sheet.getByRole('button', { name: '+ Tag' }).tap();
  await sheet.getByLabel('New tag').fill('returns');
  await sheet.getByRole('button', { name: 'Add', exact: true }).tap();
  await expect(sheet.getByRole('button', { name: 'Remove tag returns' })).toBeVisible();

  await sheet.getByRole('button', { name: /Expecting a refund/ }).tap();
  await sheet.getByRole('button', { name: 'Watch for it' }).tap();
  await expect(sheet.getByText('Waiting for $80.00 back')).toBeVisible();
  await page.waitForTimeout(400);
  expect(await serious(page)).toEqual([]);
  await page.keyboard.press('Escape');

  // Search finds a note.
  await page.getByLabel('Search transactions').fill('wrong size');
  await expect(page.getByText('Corner Shoes').first()).toBeVisible();
  expect(await sideScroll(page)).toBeLessThanOrEqual(0);

  // The money comes back; Review points at it and the user says yes.
  await post('/transactions/', { account_id: account.id, amount: 80, description: 'Corner Shoes', transaction_date: day(0) });
  await page.goto('/transactions?tab=transactions');
  await page.getByRole('button', { name: /A refund may have arrived/ }).tap();
  await page.getByRole('button', { name: 'Yes, that is the refund for Corner Shoes' }).last().tap();
  await expect(page.getByText('Refund marked as received')).toBeVisible();
  await expect(page.getByRole('button', { name: /refund may have arrived/ })).toHaveCount(0);
});

test('page tabs sit in the page, and only the dock covers the bottom', async ({ page, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  for (const path of ['/', '/transactions', '/recurring', '/accounts', '/portfolio']) {
    await page.goto(path);
    const tabs = page.getByRole('tablist', { name: 'Page views' });
    await expect(tabs).toBeVisible({ timeout: 10_000 });
    // Polled: the header is redrawn once when the page's figures arrive.
    await expect.poll(async () => {
      const box = await tabs.boundingBox();
      return box ? box.y + box.height : Infinity;
    }, { message: path }).toBeLessThan(420);
    expect(await sideScroll(page), path).toBeLessThanOrEqual(0);
  }
  await page.goto('/recurring');
  await page.getByRole('tab', { name: 'Review' }).tap();
  await expect(page).toHaveURL(/\/transactions/);
});

test('signing out another device leaves this one signed in', async ({ page, browser, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const other = await browser.newContext({ baseURL: 'http://localhost:3000', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36' });
  const second = await other.newPage();
  await loginViaUi(second, registeredUser.email, registeredUser.password);

  await page.goto('/settings?tab=security');
  const row = page.getByRole('button', { name: /^Sign out .*Mac/ });
  await row.tap();
  await page.getByRole('button', { name: 'Sign out', exact: true }).last().tap();
  await expect(row).toHaveCount(0);

  await second.goto('/accounts');
  await expect(second.getByRole('button', { name: 'Sign In' }).or(second.getByRole('link', { name: 'Sign in' })).first()).toBeVisible({ timeout: 10_000 });
  await page.goto('/accounts');
  await expect(page.getByRole('heading', { name: 'Accounts' })).toBeVisible({ timeout: 10_000 });
  await other.close();
});
