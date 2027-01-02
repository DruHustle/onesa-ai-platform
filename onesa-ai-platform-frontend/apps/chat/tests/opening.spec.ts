import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The signed-out first view: what a new visitor and a returning customer see before the workspace.
const phones = [{ width: 390, height: 844 }, { width: 375, height: 667 }, { width: 320, height: 568 }];

async function signedOut(page: Page) {
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/onesa/config"))
      return route.fulfill({ json: { enabled: true, account_url: "https://account.onesa.eu/account" } });
    return route.fulfill({ status: 401, json: { error: { code: "unauthorized", message: "Sign in to continue" } } });
  });
}

for (const [name, path] of [["overview", "/explore"], ["sign-in page", "/?sign-in=1"]] as const) {
  test(`the ${name} shows its main action without scrolling on phones`, async ({ page, baseURL }) => {
    await signedOut(page);
    for (const locale of ["en", "de"]) for (const viewport of phones) {
      await page.setViewportSize(viewport);
      await page.context().addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL! }]);
      await page.goto(path);
      const action = page.locator("main").getByRole(path === "/explore" ? "link" : "button", { name: locale === "de" ? "Anmelden" : "Sign in", exact: true });
      await expect(action).toBeVisible();
      // Without a configured identity provider the server first draws the local form with a disabled button
      // and replaces it once the sign-in method is known. Measure the button people can use.
      await expect(action).toBeEnabled();
      const box = (await action.boundingBox())!;
      const where = `${locale} ${viewport.width}x${viewport.height}`;
      expect(box.y + box.height, where).toBeLessThanOrEqual(viewport.height);
      expect(box.height, where).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), where).toBeLessThanOrEqual(0);
    }
  });

  test(`the ${name} has no accessibility violations in light and dark`, async ({ page }) => {
    await signedOut(page);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map(violation => ({ id: violation.id, nodes: violation.nodes.map(node => node.target) }))).toEqual([]);
    }
  });
}

test("the opening artwork and typeface load, and motion stops when people ask for less", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/explore");
  const art = page.locator(".opening-art img");
  await expect(art).toHaveAttribute("alt", /^Illustration: /);
  await expect.poll(() => art.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => document.fonts.check('700 16px "Onest"'))).toBe(true);
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test("public artwork may be cached while pages stay private", async ({ request }) => {
  for (const path of ["/opening/ai-portrait.webp", "/fonts/onest-latin.woff2", "/product/chat-en-light.webp"]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(response.headers()["cache-control"], path).toBe("public, max-age=86400");
  }
  for (const path of ["/explore", "/?sign-in=1", "/work", "/product/chat-en-light.webp.html"]) {
    expect((await request.get(path)).headers()["cache-control"], path).toContain("no-store");
  }
});

test("a returning customer waits on a calm screen instead of the sign-in page", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "onesa_session", value: "synthetic", url: baseURL! }]);
  await signedOut(page);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/auth/me", async route => {
    await held;
    await route.fulfill({ status: 401, json: { error: { code: "unauthorized", message: "Sign in to continue" } } });
  });
  await page.goto("/");
  await expect(page.getByText("Opening Onesa AI…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  release();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
});

test("every page names itself in the browser tab", async ({ page }) => {
  await signedOut(page);
  for (const [path, title] of [["/explore", /^What Onesa AI can do$/], ["/work", /^Work\b/], ["/plugins", /^Plugins\b/]] as const) {
    await page.goto(path);
    await expect(page).toHaveTitle(title);
  }
});
