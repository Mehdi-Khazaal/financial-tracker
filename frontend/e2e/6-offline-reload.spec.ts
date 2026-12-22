import { expect, loginViaUi, test } from './fixtures';

// The service worker in public/sw.js always takes HTML from the network when
// there is one: a stored index.html served online would pin the installed PWA
// to an old JS bundle after a deploy. It keeps one copy for when there is no
// network at all; `14-phone.spec.ts` opens the app from it.
test('service worker registers and controls the page', async ({ page, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await page.goto('/');

  const controlled = await page.waitForFunction(async () => {
    if (!('serviceWorker' in navigator)) return false;
    const reg = await navigator.serviceWorker.ready.catch(() => null);
    return !!reg && !!reg.active;
  }, undefined, { timeout: 15_000 });

  expect(await controlled.jsonValue()).toBe(true);
});


test('the page comes from the network whenever there is one, never from the stored copy', async ({ page, registeredUser }) => {
  await loginViaUi(page, registeredUser.email, registeredUser.password);
  await page.waitForFunction(() => navigator.serviceWorker.ready.then(reg => !!reg.active && !!navigator.serviceWorker.controller));
  await page.reload();
  // Poison the stored copy. If it were ever served online, this would show.
  await page.evaluate(async () => {
    const name = (await caches.keys())[0];
    const cache = await caches.open(name);
    await cache.put('/', new Response('<title>old version</title>', { headers: { 'Content-Type': 'text/html' } }));
  });
  await page.reload();
  await expect(page).not.toHaveTitle('old version');
  await expect(page.locator('.app-topbar')).toBeVisible();
});
