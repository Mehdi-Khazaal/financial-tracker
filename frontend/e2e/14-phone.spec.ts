import type { APIRequestContext, Page } from '@playwright/test';
import { ensureCategory, expect, loginViaUi, test } from './fixtures';

/**
 * The phone, on a bad connection.
 *
 * The app is opened from an iPhone's home screen, often while the free server
 * is asleep. These check that it opens on the last known figures, never
 * mistakes a silent server for a signed-out one, keeps what was typed until
 * the server has it, and leaves the Review queue room to be used.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const API = 'http://127.0.0.1:8000';
const day = (back: number) => {
  const d = new Date(Date.now() - back * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function api(page: Page, request: APIRequestContext) {
  const cookies = await page.context().cookies();
  const headers = {
    Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '),
    'Content-Type': 'application/json',
    Origin: 'http://localhost:3000',
  };
  const post = async (path: string, data: unknown) => {
    const res = await request.post(`${API}${path}`, { headers, data });
    expect([200, 201], `${path}: ${await res.text()}`).toContain(res.status());
    return res.json();
  };
  return { headers, post };
}

const breakServer = (page: Page, status = 503) =>
  page.route('**/api/**', route => route.fulfill({ status, contentType: 'text/html', body: '<h1>Service unavailable</h1>' }));

const netWorth = (page: Page) => page.locator('.value-display').first();

test('a server that is not answering is not a sign-out', async ({ page, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await expect(page.locator('.app-topbar')).toBeVisible();
  // As on a phone that has never saved a copy.
  await page.evaluate(() => localStorage.removeItem('ft_device_user'));

  await breakServer(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /can.t reach the server/i })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('link', { name: /sign in|log in/i })).toHaveCount(0);

  await page.goto('/transactions');
  await expect(page.getByRole('heading', { name: /can.t reach the server/i })).toBeVisible({ timeout: 10_000 });
  expect(new URL(page.url()).pathname).toBe('/transactions');

  await page.unroute('**/api/**');
  await page.getByRole('button', { name: 'Try now' }).click();
  await expect(page.locator('.app-topbar')).toBeVisible({ timeout: 10_000 });
});

test('opens on the last figures while the server is away, and offline', async ({ page, registeredUser, request, context }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { post } = await api(page, request);
  await post('/accounts', { name: 'Checking', type: 'checking', balance: 4321, currency: 'USD' });
  await page.waitForFunction(() => navigator.serviceWorker.ready.then(reg => !!reg.active));
  await page.goto('/');
  await expect(netWorth(page)).toHaveText('$4,321.00');
  await page.waitForTimeout(2500); // the copy is saved a moment after the page settles

  await breakServer(page);
  await page.goto('/');
  await expect(netWorth(page)).toHaveText('$4,321.00', { timeout: 3_000 });
  await expect(page.getByText(/Updated .*(AM|PM)/)).toBeVisible();
  await expect(page.getByText(/can.t reach the server/i)).toBeVisible({ timeout: 10_000 });
  await page.unroute('**/api/**');

  await context.setOffline(true);
  await page.reload();
  await expect(netWorth(page)).toHaveText('$4,321.00', { timeout: 5_000 });
  await context.setOffline(false);
});

test('a rejected session shows nothing from the saved copy, and signing out erases it', async ({ page, registeredUser, request, context }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { post } = await api(page, request);
  await post('/accounts', { name: 'Checking', type: 'checking', balance: 4321, currency: 'USD' });
  await page.goto('/');
  await expect(netWorth(page)).toHaveText('$4,321.00');
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => localStorage.getItem('ft_device_user'))).not.toBeNull();

  await context.clearCookies();
  await page.goto('/accounts');
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
  await expect(page.getByText('4,321')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('ft_device_user'))).toBeNull();

  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await expect(netWorth(page)).toHaveText('$4,321.00');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.locator('.app-topbar')).toHaveCount(0);
  const left = await page.evaluate(() => new Promise<number>(resolve => {
    const open = indexedDB.open('ftrack-copy', 1);
    open.onsuccess = () => {
      const count = open.result.transaction('copy').objectStore('copy').count();
      count.onsuccess = () => resolve(count.result);
    };
  }));
  expect(left).toBe(0);
});

test('the add button works from any page, and an entry the server missed is kept and sent once', async ({ page, registeredUser, request }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { post, headers } = await api(page, request);
  await post('/accounts', { name: 'Checking', type: 'checking', balance: 1000, currency: 'USD' });
  await page.goto('/transactions');

  let refuse = true;
  await page.route('**/api/transactions', route => (route.request().method() === 'POST' && refuse
    ? route.fulfill({ status: 502, contentType: 'text/html', body: 'Bad gateway' })
    : route.continue()));

  await page.getByRole('button', { name: 'Add expense' }).click();
  await page.locator('#transaction-amount').fill('12.50');
  await page.locator('#transaction-note').fill('Corner cafe');
  await page.getByRole('button', { name: /^save expense/i }).click();

  // On the Timeline, which is the tab this page opens on.
  await expect(page.getByRole('heading', { name: 'Waiting to send' })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Waiting to send' })).toBeVisible();
  await expect(page.getByText('Corner cafe')).toBeVisible();

  refuse = false;
  await expect(page.getByRole('heading', { name: 'Waiting to send' })).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText('Corner cafe')).toBeVisible();
  const rows = await (await request.get(`${API}/transactions`, { headers })).json();
  expect(rows).toHaveLength(1);
});

test('an entry the server refuses can be corrected, also after a reload', async ({ page, registeredUser, request }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { post, headers } = await api(page, request);
  await post('/accounts', { name: 'Checking', type: 'checking', balance: 1000, currency: 'USD' });
  await page.goto('/transactions');
  await page.route('**/api/transactions', route => (route.request().method() === 'POST'
    ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ detail: 'That date is not allowed.' }) })
    : route.continue()));

  await page.getByRole('button', { name: 'Add expense' }).click();
  await page.locator('#transaction-amount').fill('8');
  await page.locator('#transaction-note').fill('Bus ticket');
  await page.getByRole('button', { name: /^save expense/i }).click();
  await expect(page.getByRole('heading', { name: 'Not saved' })).toBeVisible();

  await page.unroute('**/api/transactions');
  await page.reload();
  await expect(page.getByText('That date is not allowed.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('#transaction-amount')).toHaveValue('8');
  await expect(page.locator('#transaction-note')).toHaveValue('Bus ticket');
  await page.locator('#transaction-amount').fill('9');
  await page.getByRole('button', { name: /^send expense/i }).click();
  await expect(page.getByRole('heading', { name: 'Not saved' })).toHaveCount(0);
  await expect(async () => {
    const rows = await (await request.get(`${API}/transactions`, { headers })).json();
    expect(rows.map((r: { amount: string }) => Number(r.amount))).toEqual([-9]);
  }).toPass({ timeout: 10_000 });
});

test('Review leaves room for the queue and covers every month', async ({ page, registeredUser, request }, testInfo) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { post, headers } = await api(page, request);
  const food = await ensureCategory(request, headers, { name: 'Groceries', type: 'expense', color: '#22aa66' });
  const checking = await post('/accounts', { name: 'Checking', type: 'checking', balance: 5000, currency: 'USD' });
  const savings = await post('/accounts', { name: 'Savings', type: 'savings', balance: 100, currency: 'USD' });
  // Three moves between the user's own accounts, which used to fill the page.
  for (const [i, amount] of [310, 420, 530].entries()) {
    await post('/transactions', { account_id: checking.id, amount: -amount, description: 'Online Transfer to SAV', transaction_date: day(i + 1) });
    await post('/transactions', { account_id: savings.id, amount, description: 'Online Transfer from CHK', transaction_date: day(i + 1) });
  }
  await post('/transactions', { account_id: checking.id, category_id: food.id, amount: -31, description: 'GREEN MARKET', transaction_date: day(3) });
  await post('/transactions', { account_id: checking.id, amount: -27, description: 'GREEN MARKET', transaction_date: day(70) });

  await page.goto('/');
  const card = page.getByRole('link', { name: /7 transactions need a category/ });
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByText('7 without a category')).toBeVisible();

  const moves = page.getByRole('button', { name: /3 moves to check/ });
  await expect(moves).toBeVisible();
  const queue = page.locator('.mobile-tabs-spacer:visible').first();
  const box = (await queue.boundingBox())!;
  expect(box.height).toBeGreaterThan(300);
  await page.screenshot({ path: testInfo.outputPath('review.png') });

  await moves.tap();
  await expect(page.getByRole('dialog', { name: 'Moves between your accounts' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('moves.png') });
  await page.getByRole('button', { name: 'Close' }).tap();

  // The same merchant was Groceries before, so that is offered first.
  await page.getByRole('button', { name: /GREEN MARKET/i }).tap();
  const sheet = page.getByRole('dialog', { name: 'Pick a category' });
  await expect(sheet.getByText('Used before for this merchant')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('categorize.png') });
  await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();

  // Swipe it away by the handle.
  await page.waitForTimeout(500); // the sheet has finished rising
  const from = (await sheet.boundingBox())!;
  const client = await page.context().newCDPSession(page);
  const touch = (type: string, y: number) => client.send('Input.dispatchTouchEvent', {
    type: type as 'touchStart', touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y }],
  });
  await touch('touchStart', from.y + 12);
  for (let step = 1; step <= 10; step += 1) await touch('touchMove', from.y + 12 + step * 40);
  await touch('touchEnd', 0);
  await expect(sheet).toHaveCount(0);
});
