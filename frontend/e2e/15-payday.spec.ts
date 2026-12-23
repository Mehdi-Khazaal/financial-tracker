import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import { ensureCategory, expect, loginViaUi, test } from './fixtures';

/**
 * Payday on the phone: the card appears with the paycheck, moves nothing that
 * was already on screen, never holds back net worth, and its retirement line
 * is finished by recording the deposit.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const API = 'http://127.0.0.1:8000';
const day = (back: number) => {
  const d = new Date(Date.now() - back * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function seed(page: Page, request: APIRequestContext) {
  const cookies = await page.context().cookies();
  const headers = {
    Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '), 'Content-Type': 'application/json', Origin: 'http://localhost:3000',
  };
  const send = async (method: 'post' | 'put', path: string, data: unknown) => {
    const res = await request[method](`${API}${path}`, { headers, data });
    expect([200, 201], `${path}: ${await res.text()}`).toContain(res.status());
    return res.json();
  };
  const salary = await ensureCategory(request, headers, { name: 'Salary', type: 'income', color: '#137333' });
  const spend = await send('post', '/accounts/', { name: 'Spend', type: 'checking', balance: 2000 });
  const roth = await send('post', '/accounts/', { name: 'Fidelity Roth IRA', type: 'capital', investment_kind: 'roth_ira', balance: 0 });
  for (const back of [1, 15, 29]) {
    await send('post', '/transactions/', {
      account_id: spend.id, category_id: salary.id, amount: 1000, description: 'PHILIPS', transaction_date: day(back),
    });
  }
  const goal = await send('post', '/savings-goals/', { name: 'Summer trip', target_amount: 5000 });
  await send('post', '/recurring/', {
    account_id: spend.id, amount: -25.4, description: 'Planet Fitness', period: 'monthly', next_date: day(-5),
  });
  const plan = await send('put', '/paycheck-plan', {
    sources: [{ merchant_key: 'philips', name: 'PHILIPS' }],
    lines: [{ goal_id: goal.id, amount: 200 }, { investment_account_id: roth.id, amount: 300 }],
  });
  expect(plan.latest.date).toBe(day(1));
  return { send, spend, roth };
}

const card = (page: Page) => page.locator('section[aria-labelledby="paycheck-heading"]');

test('the payday card waits for nobody and nobody waits for it', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const { send, spend, roth } = await seed(page, request);
  await page.evaluate(() => localStorage.removeItem('ft_device_user'));

  await page.route('**/api/paycheck-plan', async route => { await new Promise(r => setTimeout(r, 1500)); await route.continue(); });
  await page.route('**/PaycheckPlanCard*.js', async route => { await new Promise(r => setTimeout(r, 700)); await route.continue(); });
  await page.goto('/');
  await expect(page.locator('.value-display').first()).toContainText('5,000.00');
  await expect(card(page)).toHaveCount(0);

  // From the placeholder to the card, what is below stays where it was.
  const today = page.locator('#morning-brief-heading');
  await expect(today).toBeVisible();
  const before = (await today.boundingBox())!.y;
  await expect(card(page).getByText('Left from this paycheck')).toBeVisible();
  const after = (await today.boundingBox())!.y;
  expect(Math.abs(after - before)).toBeLessThanOrEqual(8);

  await expect(card(page).getByText('$474.60')).toBeVisible();
  for (const button of await card(page).getByRole('button').all()) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(36);
  }
  const axe = await new AxeBuilder({ page }).include('section[aria-labelledby="paycheck-heading"]').withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
  expect(axe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  await card(page).getByRole('button', { name: 'Mark Summer trip done' }).tap();
  await expect(card(page).getByRole('button', { name: 'Undo Summer trip' })).toBeVisible();
  await send('post', '/transfers/', { from_account_id: spend.id, to_account_id: roth.id, amount: 300, transfer_date: day(0) });
  await page.reload();
  // Everything is done, so the next visit has no card.
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible({ timeout: 10_000 });
  await expect(card(page)).toHaveCount(0);
});

test('a payday can be put away and stays away', async ({ page, request, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await seed(page, request);
  await page.goto('/');
  await card(page).getByRole('button', { name: 'Hide this payday' }).tap();
  await expect(card(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#morning-brief-heading')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  // The plan itself is still there.
  await page.goto('/portfolio?tab=savings');
  await expect(card(page).getByText('Left from this paycheck')).toBeVisible();
});
