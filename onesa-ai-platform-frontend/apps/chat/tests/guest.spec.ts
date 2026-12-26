import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

// Chat without an account: the page people meet first. Answers are synthetic unless a test says otherwise.
const frames = (...events: [string, unknown][]) =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const started: [string, unknown] = ["message_start", { conversation_id: "guest", run_id: "synthetic-run" }];
const ended = (truncated = false): [string, unknown] => ["message_end", {
  message_id: "synthetic-run", truncated, model: { backend: "mock", model_identifier: "fixture-model", real_inference: false },
}];
const answer = (route: Route, text: string, truncated = false) => route.fulfill({
  contentType: "text/event-stream", body: frames(started, ["content_delta", { text }], ended(truncated)),
});
const refuse = (route: Route, code: string, status = 429) =>
  route.fulfill({ status, json: { error: { code, message: "Synthetic refusal", request_id: "synthetic" } } });
const german = (page: Page, baseURL?: string) =>
  page.context().addCookies([{ name: "onesa_ui_locale", value: "de", url: baseURL! }]);

test.beforeEach(async ({ page, request }) => {
  test.skip((await request.get("/api/v1/guest")).status() === 404, "Chat without an account is not configured here");
  await page.route("**/api/v1/guest", route => route.fulfill({ json: { enabled: true, state: "available", resets_at: null } }));
});

test("a visitor asks, reads the answer and continues without an account", async ({ page }) => {
  const calls: string[] = [], bodies: { messages: { role: string; content: string }[] }[] = [];
  page.on("request", request => { const path = new URL(request.url()).pathname; if (path.startsWith("/api/")) calls.push(path); });
  await page.route("**/api/v1/guest/chat", route => {
    bodies.push(route.request().postDataJSON());
    return answer(route, `## Answer ${bodies.length}\n\n- **first** point\n- second point`);
  });
  await page.goto("/start");
  await expect(page).toHaveTitle("Onesa AI");
  await expect(page.getByRole("heading", { level: 1, name: "Great ideas start with questions." })).toBeVisible();
  const box = page.getByLabel("Message Onesa AI");
  await page.getByRole("button", { name: "Help me plan my next project" }).click();
  await expect(box).toHaveValue("Help me plan my next project");
  await expect(box).toBeFocused();
  await box.press("Enter");
  await expect(page.locator(".message.assistant").getByRole("heading", { name: "Answer 1" })).toBeVisible();
  await expect(page.locator(".message.assistant li")).toHaveCount(2);
  await expect(box).toHaveValue("");
  await expect(box).toBeFocused();
  await box.fill("And then?\nPlease be brief.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message.assistant").getByRole("heading", { name: "Answer 2" })).toBeVisible();
  expect(bodies.map(body => body.messages.map(message => message.role))).toEqual([["user"], ["user", "assistant", "user"]]);
  expect(bodies[1].messages[2].content).toBe("And then?\nPlease be brief.");
  // Nothing but the guest endpoints is contacted, and no session or other cookie appears.
  expect([...new Set(calls)].sort()).toEqual(["/api/v1/guest", "/api/v1/guest/chat"]);
  expect(await page.context().cookies()).toEqual([]);
  // The tab keeps the conversation through a reload; a new chat clears it.
  await page.reload();
  await expect(page.locator(".message")).toHaveCount(4);
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.locator(".message")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Great ideas start with questions." })).toBeVisible();
});

test("the real gateway and API answer a visitor", async ({ page }) => {
  await page.unroute("**/api/v1/guest");
  await page.goto("/start");
  const box = page.getByLabel("Message Onesa AI");
  await box.fill("Synthetic visitor question");
  await box.press("Enter");
  await expect(page.locator(".message.assistant")).toContainText("Synthetic visitor question");
  await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
});

test("the API refuses a visitor who did not come through the website", async ({ request, baseURL }) => {
  const data = { messages: [{ role: "user", content: "Synthetic" }] };
  const foreign = await request.post("/api/v1/guest/chat", { data, headers: { origin: "https://elsewhere.example.test" } });
  expect(foreign.status()).toBe(403);
  const mixed = await request.post("/api/v1/guest/chat", { data: { messages: [{ role: "system", content: "Synthetic" }] }, headers: { origin: baseURL! } });
  expect(mixed.status()).toBe(422);
});

test("sign-in, sign-up, the tour and legal pages are one step away", async ({ page }) => {
  await page.goto("/start");
  const account = page.getByRole("navigation", { name: "Onesa AI account" });
  await expect(account.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/?sign-in=1");
  await expect(account.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", "https://account.onesa.eu/register?product=ai&platform=web&audience=user");
  await expect(page.getByRole("link", { name: "Legal Notice" })).toHaveAttribute("href", "https://onesa.eu/en/impressum");
  await expect(page.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "https://onesa.eu/en/privacy");
  await page.getByRole("link", { name: "What Onesa AI can do" }).first().click();
  await expect(page).toHaveURL(/\/explore$/);
  await page.getByRole("link", { name: "Start chatting" }).click();
  await expect(page).toHaveURL(/\/start$/);
});

for (const [code, status, text, signIn] of [
  ["guest_limit", 429, /That's today's free chat without an account\. Sign in to keep going/, true],
  ["guest_allowance", 429, /That's today's free chat without an account\. Sign in to keep going/, true],
  ["model_budget", 429, /Today's free AI allowance is used up/, false],
  ["model_capacity", 429, /Many people are asking right now/, false],
  ["guest_rejected", 403, /The answer was interrupted/, false],
] as const) {
  test(`a refusal (${code}) explains itself and keeps the question`, async ({ page }) => {
    await page.route("**/api/v1/guest/chat", route => refuse(route, code, status));
    await page.goto("/start");
    const box = page.getByLabel("Message Onesa AI");
    await box.fill("Keep this question");
    await box.press("Enter");
    const notice = page.locator(".guest-notice");
    await expect(notice).toHaveText(text);
    await expect(notice.getByRole("link", { name: "Sign in" })).toHaveCount(signIn ? 1 : 0);
    await expect(box).toHaveValue("Keep this question");
    await expect(page.locator(".message")).toHaveCount(0);
  });
}

test("stopping keeps what was written so far", async ({ page }) => {
  // A real stream that stays open, so the Stop button has something to stop.
  await page.addInitScript(text => {
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (!String(input).endsWith("/guest/chat")) return original(input, init);
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          init!.signal!.addEventListener("abort", () => controller.error(new DOMException("Stopped", "AbortError")));
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    };
  }, frames(started, ["content_delta", { text: "The first half" }]));
  await page.goto("/start");
  const box = page.getByLabel("Message Onesa AI");
  await box.fill("Tell me a long story");
  await box.press("Enter");
  await expect(page.locator(".message.assistant")).toContainText("The first half");
  await box.fill("A note for later");
  await box.press("Enter");
  await expect(box).toHaveValue("A note for later");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.locator(".guest-notice")).toHaveText("Stopped.");
  await expect(page.locator(".message.assistant")).toContainText("The first half");
  await expect(box).toHaveValue("A note for later");
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
});

test("a shortened answer says so", async ({ page }) => {
  await page.route("**/api/v1/guest/chat", route => answer(route, "Synthetic answer", true));
  await page.goto("/start");
  await page.getByLabel("Message Onesa AI").fill("Write a book");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".guest-shortened")).toContainText("This answer was shortened.");
});

test("today's used-up chat is announced before the first question", async ({ page }) => {
  await page.unroute("**/api/v1/guest");
  await page.route("**/api/v1/guest", route => route.fulfill({ json: { enabled: true, state: "used_up", resets_at: null } }));
  await page.goto("/start");
  await expect(page.locator(".guest-notice")).toContainText("That's today's free chat without an account.");
});

test("the chat gives way to the tour when it is switched off", async ({ page }) => {
  await page.unroute("**/api/v1/guest");
  await page.route("**/api/v1/guest", route => route.fulfill({ json: { enabled: false, state: "available", resets_at: null } }));
  await page.goto("/start");
  await expect(page).toHaveURL(/\/explore$/);
});

test("the chat fits phones and has no accessibility violations in either language and appearance", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  await page.route("**/api/v1/guest/chat", route => answer(route, "Eine Antwort mit `Code` und [Verweis](https://example.com).\n\n| A | B |\n|---|---|\n| 1 | 2 |"));
  for (const [width, height, colorScheme, locale] of [[1360, 820, "light", "en"], [390, 844, "dark", "de"], [320, 568, "light", "de"]] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    if (locale === "de") await german(page, baseURL);
    await page.goto("/start");
    const where = `${width}px ${colorScheme} ${locale}`;
    const box = page.getByLabel(locale === "de" ? "Nachricht an Onesa AI" : "Message Onesa AI");
    await expect(box).toBeEnabled();
    const audit = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map(violation => ({ id: violation.id, nodes: violation.nodes.map(node => node.target) })), where).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), where).toBe(true);
    };
    const bounds = (await box.boundingBox())!;
    expect(bounds.y + bounds.height, where).toBeLessThanOrEqual(height);
    await audit();
    await box.fill(locale === "de" ? "Eine Frage" : "A question");
    await box.press("Enter");
    await expect(page.locator(".message.assistant table")).toBeVisible();
    await audit();
    await page.evaluate(() => sessionStorage.clear());
  }
});

test("the sign-in page leads back to the open chat", async ({ page }) => {
  await page.route("**/api/v1/auth/me", route => route.fulfill({ status: 401, json: { error: { code: "unauthorized", message: "Sign in to continue" } } }));
  await page.goto("/?sign-in=1");
  await expect(page.getByRole("link", { name: "Chat without signing in" })).toHaveAttribute("href", "/start");
});
