import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import { ensureCategory, expect, loginViaUi, test } from './fixtures';

/**
 * The owner's own example on a phone: money set aside for a trip, a flight
 * bought with it, and the trip goal going down by exactly that much.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const API = 'http://127.0.0.1:8000';
const day = (back: number) => {
  const d = new Date(Date.now() - back * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function seed(page: Page, request: APIRequestContext, cardPurchase = false) {
  const cookies = await page.context().cookies();
  const headers = {
    Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '), 'Content-Type': 'application/json', Origin: 'http://localhost:3000',
  };
  const send = async (method: 'post' | 'put' | 'get', path: string, data?: unknown) => {
    const res = await request[method](`${API}${path}`, { headers, data });
    expect([200, 201], `${path}: ${await res.text()}`).toContain(res.status());
    return res.json();
  };
  const travel = await ensureCategory(request, headers, { name: 'Travel', type: 'expense', color: '#1f4fd8' });
  const checking = await send('post', '/accounts/', { name: 'Everyday', type: 'checking', balance: 4500 });
  const card = await send('post', '/accounts/', { name: 'Visa', type: 'credit_card', balance: 0, credit_limit: 5000 });
  const flight = await send('post', '/transactions/', {
    account_id: cardPurchase ? card.id : checking.id, category_id: travel.id, amount: -500, description: 'Delta flight', transaction_date: day(1),
  });
  const trip = await send('post', '/collections', { name: 'Spain', emoji: '' });
  await send('put', `/transactions/${flight.id}/collections`, { collection_ids: [trip.id] });
  const goal = await send('post', '/savings-goals/', { name: 'Trip', target_amount: 5000, collection_id: trip.id });
  await send('put', `/savings-goals/${goal.id}/allocations`, { allocations: [{ account_id: checking.id, amount: 2000 }] });
  await page.evaluate(() => localStorage.removeItem('ft_device_user'));
  return { send, goal, flight };
}

const serious = async (page: Page, selector: string) =>
  (await new AxeBuilder({ page }).include(selector).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze())
    .violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => `${v.id}: ${v.nodes.map(n => n.html).join(' | ')}`);

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test('a flight is paid from the trip goal, seen on it, and undone', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { send, goal } = await seed(page, request);

  await page.goto('/transactions?tab=list');
  await page.getByText('Delta flight').first().tap();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: /Pay from Trip/ }).tap();
  await expect(sheet.getByText('This purchase is in Spain')).toBeVisible();
  await expect(sheet.getByText('$1,500.00')).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/goal-pay.png' });
  expect(await serious(page, '[role="dialog"]')).toEqual([]);
  await sheet.getByRole('button', { name: 'Pay $500.00 from Trip' }).tap();
  await expect(sheet.getByText('Paid from Trip')).toBeVisible();

  const [paid] = await send('get', '/savings-goals/');
  expect([paid.used_amount, paid.set_aside_amount, paid.remaining_amount].map(Number)).toEqual([500, 1500, 3000]);

  await page.goto(`/portfolio?tab=savings&focusGoal=${goal.id}`);
  const item = page.locator(`#goal-${goal.id}`);
  await expect(item.getByText('$500.00 used')).toBeVisible();
  await expect(item.getByText('$1,500.00 set aside', { exact: true })).toBeVisible();
  await expect(item.getByText('$3,000.00 still to save')).toBeVisible();
  // One list: the goal is named once as something to open.
  await expect(page.locator('main').getByRole('button', { name: /^Trip/ })).toHaveCount(1);
  await noSideScroll(page);

  const details = item.getByRole('button', { name: /^Trip/ });
  if (await details.getAttribute('aria-expanded') !== 'true') await details.tap();
  await expect(item.getByText(/cost \$500\.00 in total/)).toBeVisible();
  await expect(item.getByText('Delta flight')).toBeVisible();
  await item.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/goal-light.png', fullPage: true });
  expect(await serious(page, 'main')).toEqual([]);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/goal-dark.png', fullPage: true });
  expect(await serious(page, 'main')).toEqual([]);
  await page.emulateMedia({ colorScheme: 'light' });

  await item.getByRole('button', { name: 'Undo Delta flight' }).tap();
  await page.getByRole('button', { name: 'Take it off' }).tap();
  await expect(item.getByText('$2,000.00 set aside', { exact: true })).toBeVisible();
  const [back] = await send('get', '/savings-goals/');
  expect([back.used_amount, back.set_aside_amount, back.remaining_amount].map(Number)).toEqual([0, 2000, 3000]);
});

test('spending from the goal starts from the bank purchase and holds money for the card', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { send, goal } = await seed(page, request, true);

  await page.goto(`/portfolio?tab=savings&focusGoal=${goal.id}`);
  const item = page.locator(`#goal-${goal.id}`);
  await item.getByRole('button', { name: 'Spend from goal' }).tap();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: /Delta flight/ }).tap();
  await expect(sheet.getByText(/held for your card payment/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Pay $500.00 from Trip' }).tap();
  await expect(item.getByText('held for your card payment')).toBeVisible();

  // 4,500 less 1,500 set aside and 500 owed on the card.
  const free = page.getByRole('button', { name: /^Unallocated/ });
  await expect(free).toContainText('$2,500.00');
  await free.tap();
  await expect(page.getByText(/\$500\.00 held for a card payment/)).toBeVisible();

  await item.getByRole('button', { name: 'Visa is already paid' }).tap();
  await expect(free).toContainText('$3,000.00');
  const [after] = await send('get', '/savings-goals/');
  expect(Number(after.set_aside_amount)).toBe(1500);
});

test('trying numbers saves nothing until the goal form does', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { send } = await seed(page, request);

  await page.goto('/portfolio?tab=savings');
  await page.getByRole('button', { name: 'What would it take?' }).first().tap();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Extra each month').fill('1000');
  await expect(sheet.getByText(/^Finishes /)).toBeVisible();
  await sheet.getByLabel('Target').fill('4000');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'test-results/goal-whatif.png' });
  expect(await serious(page, '[role="dialog"]')).toEqual([]);
  await sheet.getByRole('button', { name: 'Use this' }).tap();
  await expect(page.locator('#goal-emergency')).toBeVisible();
  expect(Number((await send('get', '/savings-goals/'))[0].target_amount)).toBe(5000);
  await page.getByRole('dialog').getByRole('button', { name: /save/i }).tap();
  await expect.poll(async () => Number((await send('get', '/savings-goals/'))[0].target_amount)).toBe(4000);
});
