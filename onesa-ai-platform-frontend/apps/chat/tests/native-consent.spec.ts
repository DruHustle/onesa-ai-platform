import { expect, test, type Route } from '@playwright/test';

const id = '765fd0f2-9f1b-48a6-bf1e-b5887b871458';
const user = { id, email: 'native@example.invalid', display_name: 'Native fixture' };
const pending = { request_id: id, app_name: 'Onesa AI', platform: 'ios', expires_at: '2099-01-01T00:00:00Z', status: 'pending', user };

test.beforeEach(async ({ page, baseURL }) => {
  if (!baseURL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL).hostname)) throw new Error('Native consent fixture requires loopback.');
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/v1/auth/onesa/config') return route.fulfill({ json: { enabled: true, account_url: 'https://onesa.eu/account' } });
    if (path === `/api/v1/auth/native/requests/${id}`) return route.fulfill({ json: pending });
    if (path === '/api/v1/auth/me') return route.fulfill({ json: user });
    return route.fulfill({ status: 404, json: { error: { code: 'fixture_route_unavailable', message: 'Fixture route unavailable' } } });
  });
});

test('native consent displays the bound account and waits for explicit approval', async ({ page }) => {
  let approvals = 0;
  await page.route(`**/api/v1/auth/native/requests/${id}/approve`, route => { approvals++; return route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'Fixture unavailable' } } }); });
  await page.goto(`/auth/native?request=${id}`);
  await expect(page.getByRole('heading', { name: 'Connect Onesa AI', exact: true })).toBeVisible();
  await expect(page.getByText(user.email, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve and return to app' })).toBeEnabled();
  expect(approvals).toBe(0);
  await page.getByRole('button', { name: 'Approve and return to app' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Approval could not be confirmed');
  await expect(page.getByRole('button', { name: 'Approve and return to app' })).toBeDisabled();
  expect(approvals).toBe(1);
});

test('a foreign return URL cannot receive the authorization code', async ({ page }) => {
  await page.route(`**/api/v1/auth/native/requests/${id}/approve`, route => route.fulfill({ json: { redirect_url: 'https://example.invalid/steal?code=synthetic' } }));
  await page.goto(`/auth/native?request=${id}`);
  await page.getByRole('button', { name: 'Approve and return to app' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Approval could not be confirmed');
  expect(new URL(page.url()).pathname).toBe('/auth/native');
  await expect(page.getByRole('link', { name: 'Return to Onesa AI' })).toHaveCount(0);
});

test('invalid or expired requests never offer approval', async ({ page }) => {
  await page.goto('/auth/native?request=invalid');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Open sign-in from the installed');
  await expect(page.getByRole('button', { name: 'Approve and return to app' })).toHaveCount(0);
  await page.route(`**/api/v1/auth/native/requests/${id}`, route => route.fulfill({ json: { ...pending, expires_at: '2000-01-01T00:00:00Z' } }));
  await page.goto(`/auth/native?request=${id}`);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('unavailable or expired');
  await expect(page.getByRole('button', { name: 'Approve and return to app' })).toHaveCount(0);
});

for (const [cause, answer] of Object.entries({
  'a sign-in problem at Onesa': (route: Route) => route.fulfill({ status: 503, json: { error: { code: 'identity_unavailable', message: 'Onesa sign-in is temporarily unavailable' } } }),
  'too many requests': (route: Route) => route.fulfill({ status: 429, json: { error: { code: 'rate_limited', message: 'Too many requests' } } }),
  'an answer from something in between': (route: Route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html>Please wait</html>' }),
  'no connection': (route: Route) => route.abort('connectionfailed'),
})) test(`${cause} checks the same request again`, async ({ page }) => {
  let reply: (route: Route) => Promise<void> = answer, checks = 0;
  await page.route(`**/api/v1/auth/native/requests/${id}`, route => { checks++; return reply(route); });
  await page.goto(`/auth/native?request=${id}`);
  const main = page.getByRole('main'), retry = main.getByRole('button', { name: 'Try again', exact: true });
  await expect(main.getByRole('alert')).toHaveText('Onesa AI cannot be reached right now. Please try again in a moment.');
  await expect(main.getByText('unavailable or expired')).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  const before = checks;
  await retry.click();
  await expect.poll(() => checks).toBeGreaterThan(before);
  await expect(main.getByRole('alert')).toBeVisible();
  reply = route => route.fulfill({ json: pending });
  await retry.click();
  await expect(page.getByRole('button', { name: 'Approve and return to app' })).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Connect Onesa AI', exact: true })).toBeFocused();
  await expect(retry).toHaveCount(0);
});

test('a missing sign-in still leads to the sign-in', async ({ page }) => {
  await page.route(`**/api/v1/auth/native/requests/${id}`, route => route.fulfill({ status: 401, json: { error: { code: 'unauthorized', message: 'Sign in to continue' } } }));
  await page.goto(`/auth/native?request=${id}`);
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
});
