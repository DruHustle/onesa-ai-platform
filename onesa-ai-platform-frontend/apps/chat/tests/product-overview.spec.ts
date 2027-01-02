import { expect, test } from "@playwright/test";

test("the product overview requires no workspace API and opens the chosen feature", async ({ page, request }) => {
  // Where chat without an account is configured, the tour opens it instead of the sign-in page.
  const guest = (await request.get("/api/v1/guest")).status() !== 404;
  const initialApiCalls: string[] = [];
  const collectApi = (url: string) => {
    const path = new URL(url).pathname;
    if (path.startsWith("/api/")) initialApiCalls.push(path);
  };
  await page.route("**/api/**", route => {
    collectApi(route.request().url());
    return route.abort();
  });
  await page.goto("/explore");
  await expect(page.getByRole("heading", { level: 1, name: "Bring your biggest questions." })).toBeVisible();
  if (guest) await expect(page.getByRole("link", { name: "Start chatting" })).toHaveAttribute("href", "/start");
  else await expect(page.getByRole("link", { name: "Create account" })).toHaveAttribute(
    "href", "https://account.onesa.eu/register?product=ai&platform=web&audience=user",
  );
  const screen = page.getByRole("img", { name: /chat with a synthetic question, its answer and the document/ });
  await expect(screen).toBeVisible();
  await expect.poll(() => screen.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(page.getByText("Real screens from the platform, filled with synthetic data.")).toBeVisible();
  await expect(page.locator("main li")).toHaveCount(6);
  // Features switched off in production are not advertised to prospects.
  await expect(page.getByRole("link", { name: "Open Industrial AI" })).toHaveCount(0);
  for (const card of await page.locator("main li").all()) {
    await expect(card.locator("svg[aria-hidden=true]")).toHaveCount(1);
    expect((await card.locator("p").innerText()).split(/\s+/).length).toBeLessThanOrEqual(12);
  }
  // The chat opens without an account, where nothing is saved, so its card promises no return to earlier chats.
  const chat = page.locator("main li").filter({ has: page.getByRole("heading", { name: "Chat", exact: true }) }).locator("p");
  await expect(chat).toHaveText("Ask, draft and think things through.");
  await page.getByLabel("Interface language").selectOption("de");
  await expect(page.getByRole("heading", { name: "Alles, um größer zu denken" })).toBeVisible();
  await expect(chat).toHaveText("Fragen, entwerfen und Gedanken ordnen.");
  await expect(page.getByRole("link", { name: "Chat öffnen" })).toHaveAttribute("href", guest ? "/start" : "/?sign-in=1");
  expect(initialApiCalls).toEqual([]);
  await page.unroute("**/api/**");
  await page.getByRole("link", { name: "Wissen öffnen" }).click();
  await expect(page).toHaveURL(/\/knowledge$/);
});

test("the product overview stays visual and readable at 320px in light and dark", async ({ page }) => {
  await page.route("**/api/**", route => route.abort());
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/explore");
    const screen = page.getByRole("img", { name: /chat with a synthetic question, its answer and the document/ });
    await screen.scrollIntoViewIfNeeded();
    await expect.poll(() => screen.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const layout = await page.evaluate(() => {
      const images = [...document.querySelectorAll('main img[alt]:not([alt=""])')].map(image => image.getBoundingClientRect());
      const lead = document.querySelector("main h1 + p")!.textContent!.trim();
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        imagesFit: images.length === 4 && images.every(image => image.left >= 0 && image.right <= window.innerWidth),
        shortLead: lead.split(/\s+/).length <= 16,
      };
    });
    expect(layout).toEqual({ overflow: false, imagesFit: true, shortLead: true });
  }
});
