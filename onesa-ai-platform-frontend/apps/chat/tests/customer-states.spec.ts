import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// Synthetic browser fixtures: they check what customers see and keep, not backend inference or quotas.
const user = { id: "synthetic-user", display_name: "Synthetic customer", email: "synthetic@example.com" };
const model = { backend: "cloudflare", model_identifier: "@cf/synthetic/fixture-model", real_inference: true };
const json = (route: Route, value: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
const stream = (...frames: [string, unknown][]) =>
  frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const savedAnswer = "Here is the plan:\n\n- Draft the agenda\n- Share it with the team\n\nRead the [guide](https://docs.example.test/guide).";

async function accessibilityViolations(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  return result.violations.map(violation => ({ id: violation.id, nodes: violation.nodes.map(node => node.target) }));
}

test.beforeEach(async ({ page, baseURL }) => {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL || "http://localhost:3100").hostname))
    throw new Error("Customer state fixtures require a loopback-only frontend");
  await page.route("**/api/v1/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/auth/me")) return json(route, user);
    if (path.endsWith("/documentation/access")) return json(route, { engineering: false });
    if (path.endsWith("/models")) return json(route, { items: [model] });
    if (path.endsWith("/conversations") && request.method() === "POST")
      return json(route, { id: "fixture-conversation", title: "Synthetic conversation" });
    if (path.endsWith("/conversations/fixture-conversation")) return json(route, { messages: [] });
    if (path.endsWith("/conversations/saved-conversation")) return json(route, { messages: [
      { id: "saved-question", role: "user", content: { text: "Plan the team meeting" } },
      { id: "saved-answer", role: "assistant", content: { text: savedAnswer } },
    ] });
    return json(route, { items: [], total: 0, limit: 20, offset: 0 });
  });
});

test("a used-up daily allowance says when it renews and keeps the message", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-10T15:00:00Z"));
  await page.route("**/api/v1/chat/completions", route => route.fulfill({
    contentType: "text/event-stream",
    body: stream(
      ["message_start", { conversation_id: "fixture-conversation", run_id: "synthetic-run" }],
      ["error", { code: "model_budget", message: "Provider budget exhausted", request_id: "synthetic-request" }],
    ),
  }));
  await page.goto("/");
  const box = page.getByLabel("Message Onesa AI");
  await box.fill("Summarise my notes");
  await page.getByRole("button", { name: "Send message" }).click();
  // Playwright runs in Europe/Berlin: the 00:00 UTC reset is 01:00 local time in winter.
  await expect(page.locator(".composer [role=alert]")).toHaveText(
    "Today's free AI allowance is used up. It renews at 01:00 your time. Your conversations and documents are still available until then. Your message is back in the box.");
  await expect(box).toHaveValue("Summarise my notes");
  await expect(page.getByText("Provider budget exhausted")).toHaveCount(0);
  await expect(page.locator(".message").filter({ hasText: "Interrupted" })).toHaveCount(0);
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("a busy model keeps the message to send again", async ({ page }) => {
  await page.route("**/api/v1/chat/completions", route =>
    json(route, { error: { code: "model_capacity", message: "Capacity exceeded" } }, 429));
  await page.goto("/");
  const box = page.getByLabel("Message Onesa AI");
  await box.fill("Draft a short reply");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".composer [role=alert]")).toHaveText(
    "Onesa AI is busy with other requests. Wait a few seconds, then send again. Your message is back in the box.");
  await expect(box).toHaveValue("Draft a short reply");
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
});

for (const width of [360, 1280]) test(`the message box keeps a full row at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await page.goto("/");
  const box = page.getByLabel("Message Onesa AI");
  await expect(box).toBeVisible();
  const composer = await page.locator(".input-wrap").boundingBox();
  const entry = await box.boundingBox();
  expect(entry!.width).toBeGreaterThan(composer!.width - 40);
  expect(entry!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("saved answers show list markers, readable links and one row of actions", async ({ page }) => {
  await page.goto("/?conversation=saved-conversation");
  const answer = page.locator(".message.assistant");
  await expect(answer.getByRole("listitem")).toHaveCount(2);
  expect(await answer.locator("ul").evaluate(list => getComputedStyle(list).listStyleType)).toBe("disc");
  const link = answer.getByRole("link", { name: "guide" });
  expect(await link.evaluate(anchor => getComputedStyle(anchor).textDecorationLine)).toContain("underline");
  await expect(answer.getByRole("button", { name: "Copy message" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Real inference" })).toContainText("@cf/synthetic/fixture-model");
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("account settings ask a signed-out visitor to sign in", async ({ page }) => {
  await page.route("**/api/v1/auth/me", route => json(route, { error: { code: "unauthorized", message: "Sign in" } }, 401));
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Account settings", exact: true })).toBeVisible();
  await expect(page.getByText("Sign in before starting work in your protected workspace.")).toBeVisible();
  await expect(page.getByText("Return to Chat to sign in.")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Delete/ })).toHaveCount(0);
});

test("account settings show dates in European format", async ({ page }) => {
  await page.route("**/api/v1/auth/sessions", route => json(route, { total: 1, limit: 20, items: [
    { id: "synthetic-session", current: true, created_at: "2026-12-03T08:05:00Z", expires_at: "2026-12-10T08:05:00Z" },
  ] }));
  await page.goto("/settings");
  await expect(page.getByText(/signed in 3 Dec 2026(,| at) 09:05/)).toBeVisible();
  await expect(page.getByRole("button", { name: /permanently/ })).toHaveClass(/danger/);
});

test("an unknown address keeps people inside the product", async ({ page }) => {
  const response = await page.goto("/this-page-does-not-exist");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "This page does not exist" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to Chat" })).toHaveAttribute("href", "/");
  await expect(page.getByRole("link", { name: "Product overview" })).toHaveAttribute("href", "/explore");
  expect(await accessibilityViolations(page)).toEqual([]);
});

test("the Onesa wordmark shows onesa with a small boxed product name on one line", async ({ page }) => {
  for (const route of ["/this-page-does-not-exist", "/settings"]) {
    await page.goto(route);
    const brand = page.locator(".brand").first();
    await expect(brand).toHaveText(/^onesa\s*AI Platform$/);
    const shape = await brand.evaluate(element => {
      const product = element.querySelector("span")!;
      const outer = element.getBoundingClientRect(), inner = product.getBoundingClientRect();
      const style = getComputedStyle(product);
      return {
        weight: getComputedStyle(element).fontWeight,
        border: style.borderTopWidth + " " + style.borderTopStyle,
        transform: style.textTransform,
        smaller: parseFloat(style.fontSize) < parseFloat(getComputedStyle(element).fontSize) / 2,
        oneLine: inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1 && inner.left > outer.left,
      };
    });
    expect(shape).toEqual({ weight: "700", border: "1px solid", transform: "uppercase", smaller: true, oneLine: true });
  }
});
