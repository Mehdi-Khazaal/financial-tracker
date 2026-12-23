import { expect, loginViaUi, test } from './fixtures';

/**
 * Fin with the iPhone's keyboard up.
 *
 * Safari shrinks the visible part of the page and slides the page under it.
 * Chromium has no such keyboard, so the browser's report of one is faked.
 */
type WithKeyboard = { keyboard: (height: number, offsetTop: number) => void };

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('tapping the box keeps the whole chat on screen', async ({ page, registeredUser }) => {
  await page.addInitScript(() => {
    const fake = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: fake, configurable: true });
    (window as unknown as WithKeyboard).keyboard = (height: number, offsetTop: number) => {
      Object.assign(fake, { height, offsetTop });
      fake.dispatchEvent(new Event('resize'));
      fake.dispatchEvent(new Event('scroll'));
    };
  });
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await page.goto('/assistant');
  const box = page.getByLabel('Message Fin');
  const title = page.getByRole('heading', { name: 'Fin', exact: true });
  await expect(title).toBeVisible();

  await box.tap();
  for (const slide of [336, 120, 0]) {
    await page.evaluate(offset => (window as unknown as WithKeyboard).keyboard(508, offset), slide);
    await expect.poll(async () => Math.round((await page.locator('.assistant-page').boundingBox())!.y)).toBe(slide);
    const header = (await title.boundingBox())!;
    const composer = (await page.locator('.assistant-composer').boundingBox())!;
    expect(header.y).toBeGreaterThanOrEqual(slide);
    expect(composer.y + composer.height).toBeLessThanOrEqual(slide + 508);
  }
  await page.screenshot({ path: 'test-results/fin-keyboard.png' });

  // Nothing behind the chat to scroll to.
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
});

test('an answer is read from its start, with the rows folded away', async ({ page, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, label: `Shop ${i + 1}`, value: -12.5, date: '2026-12-18' }));
  await page.route('**/api/assistant/chat', route => route.fulfill({
    json: {
      conversation_id: 7, title: 'Shopping', pending_actions: [], sources: [],
      reply: 'Mostly one thing: **$817 at Best Buy**. Without it, you’d be about where you usually are.\n\nI’d hold off on anything else for the car until January. You keep about $3,500 in a normal month, so you’ll catch up quickly.',
      visual_blocks: [{ type: 'transaction_list', title: 'Transactions', scope: 'December', source: 'Fintrack ledger', rows }],
    },
  }));
  await page.goto('/assistant');
  await page.getByLabel('Message Fin').fill('Why am I spending more on shopping?');
  await page.getByRole('button', { name: 'Send message' }).tap();

  await expect(page.getByText('$817 at Best Buy')).toBeInViewport();
  await expect(page.getByText('Why am I spending more on shopping?')).toBeInViewport();
  await expect(page.getByText('Shop 1', { exact: true })).toBeHidden();
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'test-results/fin-answer.png' });

  await page.getByText('See the numbers behind this').tap();
  await expect(page.getByText('Shop 1', { exact: true })).toBeVisible();
});
