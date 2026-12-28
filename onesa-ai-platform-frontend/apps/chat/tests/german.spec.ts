import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { openAccountMenu } from "./account-menu";

// Synthetic browser fixtures: the German workspace in formal "Sie", with no English left behind.
const user = { id: "synthetic-user", display_name: "Synthetic customer", email: "synthetic@example.com" };
const model = { backend: "cloudflare", model_identifier: "@cf/synthetic/fixture-model", real_inference: true };
const tools = [
  { name: "text_stats", effect: "local computation", schema: { properties: { text: {} }, required: ["text"] } },
  { name: "knowledge_search", effect: "read-only owned evidence", schema: { properties: { query: {} } } },
];
const json = (route: Route, value: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
const stream = (...frames: [string, unknown][]) =>
  frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

async function accessibilityViolations(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  return result.violations.map(violation => ({ id: violation.id, nodes: violation.nodes.map(node => node.target) }));
}

/** English words in visible text and in labels, outside parts deliberately marked lang="en". */
async function englishLeaks(page: Page) {
  return page.evaluate(() => {
    const words = /\b(the|your|and|with|you|this|for|are|is|to|of|sign in|loading|send|delete|settings|search|upload|history|account|message|conversations?)\b/i;
    const english = (element: Element) => element.closest("[lang]")?.getAttribute("lang")?.startsWith("en");
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script, style, noscript, [hidden]") || english(parent)) continue;
      const text = node.textContent?.trim();
      if (text && words.test(text)) found.push(text);
    }
    for (const element of document.querySelectorAll("[aria-label], [placeholder], [title], [alt]")) {
      if (english(element)) continue;
      for (const name of ["aria-label", "placeholder", "title", "alt"]) {
        const value = element.getAttribute(name);
        if (value && words.test(value)) found.push(`${name}="${value}"`);
      }
    }
    return found;
  });
}

const fitsWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeEach(async ({ page, context, baseURL }) => {
  const origin = baseURL || "http://localhost:3100";
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname))
    throw new Error("German workspace fixtures require a loopback-only frontend");
  await context.addCookies([{ name: "onesa_ui_locale", value: "de", url: origin }]);
  await page.route("**/api/v1/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/auth/me")) return json(route, user);
    if (path.endsWith("/documentation/access")) return json(route, { engineering: false });
    if (path.endsWith("/models")) return json(route, { items: [model] });
    if (path.endsWith("/usage")) return json(route, { state: "available", resets_at: "2026-12-11T00:00:00Z" });
    if (path.endsWith("/agents/tools")) return json(route, { items: tools });
    if (path.endsWith("/auth/sessions")) return json(route, { total: 1, limit: 20, items: [
      { id: "synthetic-session", current: true, created_at: "2026-12-03T08:05:00Z", expires_at: "2026-12-10T08:05:00Z" },
    ] });
    if (path.endsWith("/conversations") && request.method() === "POST")
      return json(route, { id: "fixture-conversation", title: "Synthetic conversation" });
    if (path.endsWith("/conversations/fixture-conversation")) return json(route, { messages: [] });
    return json(route, { items: [], total: 0, limit: 20, offset: 0 });
  });
});

test("de: the sign-in card reads in German and fits 320px", async ({ page }) => {
  await page.route("**/api/v1/auth/me", route => json(route, { error: { code: "unauthorized", message: "Sign in to continue" } }, 401));
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Gemeinsam weiterdenken\.|Willkommen zurück|Ihr Onesa-Arbeitsbereich/);
  await expect(page.getByRole("combobox").last()).toHaveValue("de");
  await expect(page.getByRole("option", { name: "Deutsch", exact: true })).toHaveCount(1);
  expect(await englishLeaks(page)).toEqual([]);
  expect(await fitsWidth(page)).toBe(true);
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("de: the empty chat invites a first question in German", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".welcome h2")).toContainText("Große Ideen beginnen");
  await expect(page.getByRole("textbox", { name: "Nachricht an Onesa AI" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Nachricht senden" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Eine komplexe Idee einfach erklären" })).toBeVisible();
  await expect(page.locator(".composer .caption")).toHaveText("KI kann Fehler machen. Prüfen Sie wichtige Informationen.");
  await openAccountMenu(page);
  await expect(page.getByRole("link", { name: "Einstellungen", exact: true })).toHaveAttribute("href", "/settings");
  expect(await englishLeaks(page)).toEqual([]);
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("de: a used-up allowance explains itself in German and keeps the draft", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-10T15:00:00Z"));
  await page.route("**/api/v1/chat/completions", route => route.fulfill({
    contentType: "text/event-stream",
    body: stream(
      ["message_start", { conversation_id: "fixture-conversation", run_id: "synthetic-run" }],
      ["error", { code: "model_budget", message: "Provider budget exhausted", request_id: "synthetic-request" }],
    ),
  }));
  await page.goto("/");
  const box = page.getByRole("textbox", { name: "Nachricht an Onesa AI" });
  await box.fill("Fassen Sie meine Notizen zusammen");
  await page.getByRole("button", { name: "Nachricht senden" }).click();
  // Playwright runs in Europe/Berlin: the 00:00 UTC reset is 01:00 local time in winter.
  await expect(page.locator(".composer [role=alert]")).toHaveText(
    "Das kostenlose KI-Kontingent für heute ist aufgebraucht. Es erneuert sich um 01:00 Uhr Ihrer Zeit. " +
    "Ihre Gespräche und Dokumente bleiben bis dahin verfügbar. Ihre Nachricht steht wieder im Eingabefeld.");
  await expect(box).toHaveValue("Fassen Sie meine Notizen zusammen");
  await expect(page.getByText("Provider budget exhausted")).toHaveCount(0);
  expect(await englishLeaks(page)).toEqual([]);
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("de: an API error from the server is shown in German", async ({ page }) => {
  await page.route("**/api/v1/travel/trips", route => route.request().method() === "POST"
    ? json(route, { error: { code: "planning_failed", message: "Unable to produce a valid itinerary; retry" } }, 502)
    : route.fallback());
  await page.goto("/travel");
  await page.getByLabel("Reiseziel").fill("Lissabon");
  await page.getByRole("button", { name: "Plan erstellen" }).click();
  await expect(page.locator(".error[role=alert]")).toHaveText(
    "Es konnte kein gültiger Reiseplan erstellt werden; versuchen Sie es erneut " +
    "Ihre Eingaben bleiben erhalten. Prüfen Sie das Ergebnis, bevor Sie es erneut versuchen.");
  await expect(page.getByLabel("Reiseziel")).toHaveValue("Lissabon");
  await expect(page.getByText("Unable to produce a valid itinerary")).toHaveCount(0);
});

test("de: account settings use German dates, allowance and confirmation", async ({ page }) => {
  await page.goto("/settings");
  await expect(page).toHaveTitle("Kontoeinstellungen | Onesa AI");
  await expect(page.getByRole("heading", { name: "Kontoeinstellungen", exact: true })).toBeVisible();
  await expect(page.getByText(/angemeldet am 03\.12\.2026, 09:05; läuft ab am 10\.12\.2026, 09:05\./)).toBeVisible();
  const allowance = page.getByRole("region", { name: "KI-Kontingent heute" });
  await expect(allowance).toContainText("Heute verfügbar");
  await expect(allowance).toContainText("Alle teilen sich ein kostenloses KI-Kontingent. Es erneuert sich täglich um 01:00 Uhr Ihrer Zeit.");
  await expect(page.getByLabel("Geben Sie zur Bestätigung MEIN KONTO LÖSCHEN ein")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mein Konto endgültig löschen" })).toHaveClass(/danger/);
  expect(await englishLeaks(page)).toEqual([]);
  expect(await accessibilityViolations(page)).toEqual([]);
});

for (const path of ["/", "/knowledge", "/work", "/plugins", "/agents", "/travel", "/settings", "/explore", "/this-page-does-not-exist"])
  test(`de: ${path} has no English left, passes axe and fits 320px`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(path);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("h1").first()).toBeVisible();
    // Let catalogs and lists finish loading so their wording is checked too.
    await expect(page.getByRole("status").filter({ hasText: /wird geladen|werden geladen|Wird geladen/ })).toHaveCount(0);
    expect(await englishLeaks(page)).toEqual([]);
    expect(await fitsWidth(page)).toBe(true);
    expect(await accessibilityViolations(page)).toEqual([]);
  });
