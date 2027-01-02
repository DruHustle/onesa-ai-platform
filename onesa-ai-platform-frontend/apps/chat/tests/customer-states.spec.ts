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

for (const [state, note] of [
  ["low", "Today's free AI allowance is running low. It renews at 01:00 your time."],
  ["used_up", "Today's free AI allowance is used up. It renews at 01:00 your time. Your conversations and documents are still available until then."],
  ["available", null],
  ["unmetered", null],
] as const)
  test(`the composer shows today's ${state} allowance only when it matters`, async ({ page }) => {
    await page.route("**/api/v1/usage", route => json(route, {
      state, resets_at: state === "unmetered" ? null : "2026-12-11T00:00:00Z",
    }));
    const answered = page.waitForResponse("**/api/v1/usage");
    await page.goto("/");
    const box = page.getByLabel("Message Onesa AI");
    await expect(box).toBeVisible();
    await answered;
    const notice = page.locator(".composer .allowance-note");
    if (note) {
      await expect(notice).toHaveText(note);
      await expect(notice).toHaveAttribute("role", "status");
      // The note informs; typing stays possible so the draft is ready when it renews.
      await box.fill("Draft for later");
      await expect(box).toHaveValue("Draft for later");
      expect(await accessibilityViolations(page)).toEqual([]);
    } else {
      await expect(notice).toHaveCount(0);
    }
  });

test("account settings show today's allowance without numbers, and hide it for local models", async ({ page }) => {
  let state = "available";
  await page.route("**/api/v1/usage", route => json(route, {
    state, resets_at: state === "unmetered" ? null : "2026-12-11T00:00:00Z",
  }));
  await page.goto("/settings");
  const card = page.getByRole("region", { name: "Today's AI allowance" });
  await expect(card).toContainText("Available today");
  await expect(card).toContainText("Everyone shares one free AI allowance. It renews every day at 01:00 your time.");
  await expect(card).not.toContainText(/\d+\s*(%|neurons)/);
  expect(await accessibilityViolations(page)).toEqual([]);
  state = "unmetered";
  await page.reload();
  await expect(page.getByRole("heading", { name: "Active sessions" }).or(page.getByRole("heading", { name: "Onesa AI sessions" }))).toBeVisible();
  await expect(page.getByRole("region", { name: "Today's AI allowance" })).toHaveCount(0);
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

for (const locale of ["en", "de"] as const)
  test(`${locale}: only the note about mistakes stands under the message box`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
    const answered = page.waitForResponse("**/api/v1/models");
    await page.goto("/");
    await answered;
    const caption = page.locator(".composer .caption");
    await expect(caption).toHaveText(locale === "de"
      ? "KI kann Fehler machen. Prüfen Sie wichtige Informationen."
      : "AI can make mistakes. Check important information.");
    await expect(page.locator(".composer a")).toHaveCount(0);
    await expect(page.getByText("fixture-model")).toHaveCount(0);
  });

test("saved answers show list markers, readable links and one row of actions", async ({ page }) => {
  await page.goto("/?conversation=saved-conversation");
  const answer = page.locator(".message.assistant");
  await expect(answer.getByRole("listitem")).toHaveCount(2);
  expect(await answer.locator("ul").evaluate(list => getComputedStyle(list).listStyleType)).toBe("disc");
  const link = answer.getByRole("link", { name: "guide" });
  expect(await link.evaluate(anchor => getComputedStyle(anchor).textDecorationLine)).toContain("underline");
  await expect(answer.getByRole("button", { name: "Copy message" })).toBeVisible();
  expect(await accessibilityViolations(page)).toEqual([]);
});

for (const [locale, words] of Object.entries({
  en: { box: "Message Onesa AI", note: "This answer was shortened.", button: "Continue",
    request: "Please continue exactly where your last answer stopped, in the same language." },
  de: { box: "Nachricht an Onesa AI", note: "Diese Antwort wurde gekürzt.", button: "Fortsetzen",
    request: "Bitte genau dort weitermachen, wo die letzte Antwort aufgehört hat, in derselben Sprache." },
}))
  test(`${locale}: a shortened answer stays, says so and can be continued`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
    await page.setViewportSize({ width: 320, height: 720 });
    const messages = [
      { id: "question", role: "user", content: { text: "Plan" } },
      { id: "first-half", role: "assistant", content: { text: "1. Agenda", sources: [], truncated: true } },
    ];
    const sent: { [name: string]: unknown }[] = [];
    const arrived = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
    await page.route("**/conversations/saved-conversation", route => json(route, { messages }));
    await page.route("**/api/v1/chat/completions", async route => {
      sent.push(route.request().postDataJSON());
      arrived.resolve();
      await answered.promise;
      await route.fulfill({ contentType: "text/event-stream", body: stream(
        ["message_start", { conversation_id: "saved-conversation", run_id: "synthetic-run" }],
        ["content_delta", { text: "2. Invitations" }],
        ["message_end", { message_id: "second-half", model, metrics: {}, truncated: false }],
      ) });
    });
    await page.goto("/?conversation=saved-conversation");
    const answer = page.locator(".message.assistant").first(), button = answer.getByRole("button", { name: words.button, exact: true });
    await expect(answer).toContainText("Agenda");
    await expect(answer.getByText(words.note, { exact: true })).toBeVisible();
    await expect(page.locator(".conversation-status")).toHaveText(words.note);
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await accessibilityViolations(page)).toEqual([]);

    // The draft in the box is the person's own: it is neither sent nor lost. A second press sends nothing.
    const box = page.getByLabel(words.box);
    await box.fill("My next question");
    await button.dblclick();
    await arrived.promise;
    await expect(button).toBeDisabled();
    expect(sent).toEqual([{ conversation_id: "saved-conversation", content: words.request, stream: true, document_ids: [] }]);
    messages.push({ id: "request", role: "user", content: { text: words.request } },
      { id: "second-half", role: "assistant", content: { text: "2. Invitations", sources: [] } } as typeof messages[number]);
    answered.resolve();
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(page.locator(".message.assistant").last()).toContainText("Invitations");
    await expect(box).toHaveValue("My next question");
    // The note stays with its answer, also after a reload; only the newest answer can be continued.
    await page.reload();
    await expect(answer.getByText(words.note, { exact: true })).toBeVisible();
    await expect(page.getByText(words.note, { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: words.button, exact: true })).toHaveCount(0);
    expect(sent).toHaveLength(1);
  });

test("a refused Continue can be pressed again and puts no words into the message box", async ({ page }) => {
  await page.route("**/conversations/saved-conversation", route => json(route, { messages: [
    { id: "question", role: "user", content: { text: "Plan" } },
    { id: "first-half", role: "assistant", content: { text: "1. Agenda", truncated: true } },
  ] }));
  await page.route("**/api/v1/chat/completions", route =>
    json(route, { error: { code: "model_capacity", message: "Capacity exceeded" } }, 429));
  await page.goto("/?conversation=saved-conversation");
  const button = page.getByRole("button", { name: "Continue", exact: true });
  await button.click();
  await expect(page.locator(".composer [role=alert]")).toHaveText("Onesa AI is busy with other requests. Wait a few seconds, then press Continue again.");
  await expect(page.getByLabel("Message Onesa AI")).toHaveValue("");
  await expect(button).toBeEnabled();
});

const shortenedChat = [
  { id: "question", role: "user", content: { text: "Plan" } },
  { id: "first-half", role: "assistant", content: { text: "1. Agenda", truncated: true } },
];
const secondHalf = stream(
  ["message_start", { conversation_id: "saved-conversation", run_id: "synthetic-run" }],
  ["content_delta", { text: "2. Invitations" }],
  ["message_end", { message_id: "second-half", model, metrics: {}, truncated: false }],
);

for (const state of ["slow", "failing"] as const)
  test(`an answered Continue cannot be pressed again while reading the saved chat is ${state}`, async ({ page }) => {
    const sent: string[] = [], saved = [...shortenedChat] as unknown[], firstRead = Promise.withResolvers<void>();
    let reads = 0;
    await page.route("**/conversations/saved-conversation", async route => {
      const messages = [...saved], read = sent.length ? ++reads : 0;
      if (read && state === "failing") return json(route, { error: { code: "service_unavailable", message: "Unavailable" } }, 503);
      if (read === 1) await firstRead.promise;
      return json(route, { messages });
    });
    await page.route("**/api/v1/chat/completions", route => {
      const content = route.request().postDataJSON().content, answer = `answer-${sent.push(content)}`;
      saved.push({ id: `to-${answer}`, role: "user", content: { text: content } }, { id: answer, role: "assistant", content: { text: "2. Invitations" } });
      return route.fulfill({ contentType: "text/event-stream", body: secondHalf.replace("second-half", answer) });
    });
    await page.goto("/?conversation=saved-conversation");
    const button = page.getByRole("button", { name: "Continue", exact: true }), box = page.getByLabel("Message Onesa AI");
    await button.click();
    // The new answer is the newest one at once, whatever becomes of reading the chat again.
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(page.locator(".message.assistant").last()).toContainText("Invitations");
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
    await expect(button).toHaveCount(0);
    // The next question follows it. Nothing appears twice, and a late reply to the first reading takes nothing away.
    await box.fill("And the costs?");
    await box.press("Enter");
    await expect(page.locator(".message")).toHaveCount(6);
    await expect.poll(() => reads).toBe(2);
    if (state === "slow") {
      const late = page.waitForResponse("**/conversations/saved-conversation");
      firstRead.resolve();
      await (await late).finished();
    }
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(page.locator(".message")).toHaveCount(6);
    await expect(page.locator(".message.user").last()).toContainText("And the costs?");
    await expect(button).toHaveCount(0);
    expect(sent).toHaveLength(2);
  });

for (const [locale, words] of Object.entries({
  en: { button: "Continue", failed: "Onesa AI could not be reached. Check your connection, then press Continue again." },
  de: { button: "Fortsetzen", failed: "Onesa AI ist nicht erreichbar. Prüfen Sie Ihre Verbindung und klicken Sie dann erneut auf Fortsetzen." },
}))
  for (const saved of [true, false])
    test(`${locale}: after a lost connection Continue ${saved ? "shows the answer that was saved" : "asks again only when nothing was saved"}`, async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
      let online = true, sent = 0;
      const messages = [...shortenedChat] as unknown[];
      const answered = () => messages.push({ id: "request", role: "user", content: { text: "Go on" } }, { id: "second-half", role: "assistant", content: { text: "2. Invitations" } });
      await page.route("**/conversations/saved-conversation", route => online ? json(route, { messages }) : route.abort("connectionreset"));
      await page.route("**/api/v1/chat/completions", route => {
        if (++sent === 1) { online = false; return route.abort("connectionreset"); }
        answered();
        return route.fulfill({ contentType: "text/event-stream", body: secondHalf });
      });
      await page.goto("/?conversation=saved-conversation");
      const button = page.getByRole("button", { name: words.button, exact: true }), failure = page.locator(".composer [role=alert]");
      // Still without a connection the second press cannot know more, so it asks nothing either.
      for (let press = 1; press <= 2; press++) {
        await button.click();
        await expect(failure).toHaveText(words.failed);
        await expect(button).toBeEnabled();
      }
      expect(sent).toBe(1);
      online = true;
      if (saved) answered();
      await button.click();
      await expect(page.locator(".message")).toHaveCount(4);
      await expect(page.locator(".message.assistant").last()).toContainText("Invitations");
      await expect(button).toHaveCount(0);
      await expect(failure).toHaveCount(0);
      expect(sent).toBe(saved ? 1 : 2);
    });

for (const action of ["Continue", "the same question"] as const)
  for (const saved of [true, false])
    test(`after an interrupted answer ${action} ${saved ? "shows the answer that was saved late" : "is sent again when nothing was saved"}`, async ({ page }) => {
      const messages = [...shortenedChat] as unknown[], sent: string[] = [];
      const save = (id: string, text: string) => messages.push({ id, role: "assistant", content: { text } });
      await page.route("**/conversations/saved-conversation", route => json(route, { messages }));
      await page.route("**/api/v1/chat/completions", route => {
        const content = route.request().postDataJSON().content, id = `answer-${sent.push(content)}`, body = secondHalf.replace("second-half", id);
        messages.push({ id: `to-${id}`, role: "user", content: { text: content } });
        // The line breaks while the first answer arrives. The service does not notice and goes on with it.
        if (sent.length === 1) return route.fulfill({ contentType: "text/event-stream", body: body.slice(0, body.indexOf("event: message_end")) });
        save(id, "2. Invitations");
        return route.fulfill({ contentType: "text/event-stream", body });
      });
      await page.goto("/?conversation=saved-conversation");
      const box = page.getByLabel("Message Onesa AI"), failure = page.locator(".composer [role=alert]");
      const press = () => page.getByRole("button", { name: action === "Continue" ? "Continue" : "Send message", exact: true }).click();
      await expect(page.locator(".message")).toHaveCount(2);
      if (action !== "Continue") await box.fill("And the costs?");
      await press();
      await expect(failure).toContainText("The answer was interrupted.");
      await expect(box).toHaveValue(action === "Continue" ? "" : "And the costs?");
      await expect(page.locator(".message.user")).toHaveCount(2);
      if (saved) save("late", "Saved late");
      await press();
      await expect(page.locator(".message.assistant").last()).toContainText(saved ? "Saved late" : "Invitations");
      await expect(page.locator(".message.assistant")).toHaveCount(2);
      await expect(page.getByText("Interrupted")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
      await expect(failure).toHaveCount(0);
      await expect(box).toHaveValue("");
      expect(sent).toHaveLength(saved ? 1 : 2);
      // Once it is answered, the same words are a new question.
      await box.fill(sent[0]);
      await box.press("Enter");
      await expect(page.locator(".message.assistant")).toHaveCount(3);
      expect(sent).toHaveLength(saved ? 2 : 3);
    });

for (const second of ["is answered", "is refused", "does not arrive"] as const)
  test(`the same question with another document selection is a new question, also when it ${second}`, async ({ page }) => {
    const messages = [...shortenedChat] as unknown[], sent: string[][] = [];
    let online = true;
    const turn = (id: string, role: string, text: string) => messages.push({ id, role, content: { text } });
    await page.route("**/api/v1/knowledge/documents{,?*}", route => json(route, { items: [{ id: "handbook", title: "Handbook.txt" }], total: 1, limit: 50, offset: 0 }));
    await page.route("**/conversations/saved-conversation", route => online ? json(route, { messages }) : route.abort("connectionreset"));
    await page.route("**/api/v1/chat/completions", route => {
      const count = sent.push(route.request().postDataJSON().document_ids), id = `answer-${count}`, body = secondHalf.replace("second-half", id);
      if (count === 2 && second === "is refused") return json(route, { error: { code: "model_capacity", message: "Capacity exceeded" } }, 429);
      if (count === 2 && second === "does not arrive") { online = false; return route.abort("connectionreset"); }
      turn(`to-${id}`, "user", "And the costs?");
      if (count === 1) return route.fulfill({ contentType: "text/event-stream", body: body.slice(0, body.indexOf("event: message_end")) });
      turn(id, "assistant", "From the handbook");
      return route.fulfill({ contentType: "text/event-stream", body });
    });
    await page.goto("/?conversation=saved-conversation");
    const box = page.getByLabel("Message Onesa AI"), failure = page.locator(".composer [role=alert]"), answers = page.locator(".message.assistant");
    const press = () => page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(answers).toHaveCount(1);
    await box.fill("And the costs?");
    await press();
    await expect(failure).toContainText("The answer was interrupted.");
    // The service saves the first answer late. It was made without the document that is selected now.
    turn("late", "assistant", "Without the handbook");
    await page.getByText("Use documents (0 selected)").click();
    await page.getByRole("checkbox", { name: "Handbook.txt" }).check();
    await press();
    if (second !== "is answered") {
      await expect(failure).toContainText("Your message is back in the box.");
      if (second === "is refused") await expect(answers.last()).toContainText("Without the handbook");
      await expect(box).toHaveValue("And the costs?");
      online = true;
      await press();
    }
    await expect(answers.last()).toContainText("From the handbook");
    await expect(answers).toHaveCount(3);
    await expect(failure).toHaveCount(0);
    await expect(box).toHaveValue("");
    expect(sent).toEqual([[], ["handbook"], ["handbook"]].slice(0, second === "is answered" ? 2 : 3));
  });

test("the same question with the same documents is looked up first", async ({ page }) => {
  const messages = [...shortenedChat] as unknown[];
  let sent = 0;
  await page.route("**/api/v1/knowledge/documents{,?*}", route => json(route, { items: [{ id: "handbook", title: "Handbook.txt" }, { id: "notes", title: "Notes.txt" }], total: 2, limit: 50, offset: 0 }));
  await page.route("**/conversations/saved-conversation", route => json(route, { messages }));
  await page.route("**/api/v1/chat/completions", route => {
    sent++;
    messages.push({ id: "costs", role: "user", content: { text: "And the costs?" } });
    return route.fulfill({ contentType: "text/event-stream", body: secondHalf.slice(0, secondHalf.indexOf("event: message_end")) });
  });
  await page.goto("/?conversation=saved-conversation");
  const box = page.getByLabel("Message Onesa AI"), handbook = page.getByRole("checkbox", { name: "Handbook.txt" });
  await expect(page.locator(".message")).toHaveCount(2);
  await page.getByText("Use documents (0 selected)").click();
  await handbook.check();
  await page.getByRole("checkbox", { name: "Notes.txt" }).check();
  await box.fill("And the costs?");
  await box.press("Enter");
  await expect(page.locator(".composer [role=alert]")).toContainText("Your message is back in the box.");
  messages.push({ id: "late", role: "assistant", content: { text: "From both documents" } });
  // Taken out and put back, the selection is still the same one.
  await handbook.uncheck();
  await handbook.check();
  await box.press("Enter");
  await expect(page.locator(".message.assistant").last()).toContainText("From both documents");
  await expect(box).toHaveValue("");
  expect(sent).toBe(1);
});

for (const place of ["a saved chat", "a new chat", "a chat that is being answered"] as const)
  for (const account of ["the same", "another"] as const)
    test(`a session that ends in ${place} ${account === "the same" ? "keeps the question for the same account" : "leaves no question for another account"}`, async ({ page }) => {
      const messages = [...shortenedChat] as unknown[], question = "And the costs?";
      const ended = (route: Route) => json(route, { error: { code: "unauthorized", message: "Sign in to continue" } }, 401);
      let signedIn = true, sent = 0;
      await page.route("**/api/v1/auth/onesa/config", route => json(route, { enabled: false, account_url: null }));
      await page.route("**/api/v1/auth/login", route => { signedIn = true; return json(route, account === "the same" ? user : { ...user, id: "another-user" }); });
      await page.route("**/api/v1/conversations", route => signedIn ? route.fallback() : ended(route));
      await page.route("**/conversations/saved-conversation", route => signedIn ? json(route, { messages }) : ended(route));
      await page.route("**/api/v1/chat/completions", route => {
        sent++;
        if (place === "a chat that is being answered") return;
        messages.push({ id: "costs", role: "user", content: { text: question } });
        return route.fulfill({ contentType: "text/event-stream", body: secondHalf.slice(0, secondHalf.indexOf("event: message_end")) });
      });
      await page.goto(place === "a new chat" ? "/" : "/?conversation=saved-conversation");
      const box = page.getByLabel("Message Onesa AI"), press = () => page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(box).toBeVisible();
      await expect(page.locator(".message")).toHaveCount(place === "a new chat" ? 0 : 2);
      await box.fill(question);
      if (place === "a saved chat") {
        const readAgain = page.waitForResponse("**/conversations/saved-conversation");
        await press();
        await expect(page.locator(".composer [role=alert]")).toContainText("Your message is back in the box.");
        await readAgain;
      }
      signedIn = false;
      await press();
      const end = () => page.evaluate(() => window.dispatchEvent(new Event("onesa-session-expired")));
      if (place === "a chat that is being answered") {
        await expect.poll(() => sent).toBe(1);
        await end();
      }
      // A second time as well: nothing of the first account waits in the background.
      for (const time of [1, 2]) {
        if (time === 2) await end();
        await expect(page.getByText("Sign in with the same account to continue your draft.", { exact: false })).toBeVisible();
        await expect(box).toHaveCount(0);
        await page.getByLabel("Email", { exact: true }).fill("synthetic@example.test");
        await page.getByLabel("Password", { exact: true }).fill("Synthetic-only-password");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(box).toHaveValue(account === "the same" ? question : "");
      }
      // Nothing is sent by itself.
      expect(sent).toBe(place === "a new chat" ? 0 : 1);
    });

test("an answer that was saved although its end got lost leaves nothing to send again", async ({ page }) => {
  const messages = [...shortenedChat] as unknown[];
  await page.route("**/conversations/saved-conversation", route => json(route, { messages }));
  await page.route("**/api/v1/chat/completions", route => {
    messages.push({ id: "costs", role: "user", content: { text: "And the costs?" } }, { id: "second-half", role: "assistant", content: { text: "2. Invitations" } });
    return route.fulfill({ contentType: "text/event-stream", body: secondHalf.slice(0, secondHalf.indexOf("event: message_end")) });
  });
  await page.goto("/?conversation=saved-conversation");
  const box = page.getByLabel("Message Onesa AI");
  await expect(page.locator(".message")).toHaveCount(2);
  await box.fill("And the costs?");
  await box.press("Enter");
  await expect(page.locator(".message")).toHaveCount(4);
  await expect(page.locator(".composer [role=alert]")).toHaveCount(0);
  await expect(box).toHaveValue("");
});

test("a deleted chat stays away when a reading of it arrives late", async ({ page }) => {
  const messages = [...shortenedChat] as unknown[], reading = Promise.withResolvers<void>();
  let sent = false, held = false;
  await page.route("**/conversations/saved-conversation", async route => {
    if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
    if (sent) { held = true; await reading.promise; }
    return json(route, { messages });
  });
  await page.route("**/api/v1/chat/completions", route => { sent = true; return route.fulfill({ contentType: "text/event-stream", body: secondHalf }); });
  page.on("dialog", dialog => dialog.accept());
  await page.goto("/?conversation=saved-conversation");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator(".message")).toHaveCount(4);
  await expect.poll(() => held).toBe(true);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.locator(".message")).toHaveCount(0);
  const late = page.waitForResponse("**/conversations/saved-conversation");
  reading.resolve();
  await (await late).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(page.locator(".message")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Great ideas start with questions." })).toBeVisible();
});

for (const [locale, words] of Object.entries({
  en: { three: "Handbook.pdf, 3 passages", one: "Notes.txt, 1 passage" },
  de: { three: "Handbook.pdf, 3 Textstellen", one: "Notes.txt, 1 Textstelle" },
}))
  for (const colorScheme of ["light", "dark"] as const)
    test(`${locale}, ${colorScheme}: the passages behind an answer open under its document as plain text`, async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 720 });
      const hostile = '<img src=x onerror="document.title=1"> **not bold** [link](https://example.test)\nSecond line ' + "x".repeat(400);
      const passage = (document_id: string, title: string, chunk: number, text: string) => ({ document_id, title, chunk, text, distance: 0.2, embedding_version: "fixture" });
      await page.route("**/conversations/saved-conversation", route => json(route, { messages: [
        { id: "question", role: "user", content: { text: "Plan" } },
        { id: "answer", role: "assistant", content: { text: "The plan.", sources: [
          passage("one", "Handbook.pdf", 7, "Last passage"), passage("two", "Notes.txt", 0, "Only passage"),
          passage("one", "Handbook.pdf", 2, hostile), passage("one", "Handbook.pdf", 0, "First passage"),
        ] } },
      ] }));
      await page.goto("/?conversation=saved-conversation");
      const sources = page.locator(".message.assistant .sources"), line = sources.getByText(words.three, { exact: true });
      await expect(sources.locator("summary")).toHaveText([words.three, words.one]);
      await expect(sources.getByText("First passage")).toBeHidden();
      expect((await line.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // The keyboard opens and closes it. Checked before the mouse is used: afterwards Firefox shows no focus frame.
      await line.focus();
      await page.keyboard.press("Enter");
      await expect(sources.getByText("First passage")).toBeVisible();
      // The focus frame stays inside the line, clear of the texts above and below it.
      expect(await line.evaluate(element => {
        const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
        return outlineStyle !== "none" && parseFloat(outlineWidth) >= 2 && parseFloat(outlineOffset) + parseFloat(outlineWidth) <= 0;
      })).toBe(true);
      await page.keyboard.press("Space");
      await expect(sources.getByText("First passage")).toBeHidden();
      await line.click();
      const passages = sources.locator("details").first().locator("p");
      await expect(passages).toHaveText(["First passage", hostile, "Last passage"]);
      await expect(passages.nth(1)).toBeVisible();
      await expect(sources.locator("img, a, strong, b")).toHaveCount(0);
      await expect(sources.getByText("Only passage")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator(".messages").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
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

for (const [width, scheme, textZoom] of [[1280, "light", 1], [320, "light", 1], [320, "dark", 1], [320, "light", 2], [1280, "dark", 2]] as const)
  test(`the Onesa lockup follows the brand standard at ${width}px, ${scheme}, ${textZoom * 100}% text`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: scheme });
    for (const route of ["/this-page-does-not-exist", "/settings"]) {
      await page.goto(route);
      if (textZoom !== 1) await page.evaluate(zoom => { document.documentElement.style.fontSize = `${zoom * 100}%`; }, textZoom);
      const lockup = page.getByRole("img", { name: "Onesa AI", exact: true }).first();
      await expect(lockup).toBeVisible();
      await expect.poll(() => lockup.locator("img").evaluate(mark => (mark as HTMLImageElement).complete && (mark as HTMLImageElement).naturalWidth > 0)).toBe(true);
      const shape = await lockup.evaluate(element => {
        const word = element.querySelector<HTMLElement>(".onesa-lockup-word")!;
        const product = element.querySelector<HTMLElement>(".onesa-lockup-product")!;
        const mark = element.querySelector<HTMLImageElement>(".onesa-lockup-mark")!;
        const size = (node: Element) => parseFloat(getComputedStyle(node).fontSize);
        // An empty inline block rests exactly on the baseline, whatever the typeface.
        const baseline = (node: Element) => {
          const probe = document.createElement("span");
          probe.style.display = "inline-block";
          node.append(probe);
          const { bottom } = probe.getBoundingClientRect();
          probe.remove();
          return bottom;
        };
        const channel = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
        const luminance = (value: string) => {
          const [r, g, b] = channel(value).map(c => c / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        let surface: Element | null = element, background = "";
        while (surface) {
          const color = getComputedStyle(surface).backgroundColor;
          if (color && !/rgba\(.*,\s*0\)$/.test(color) && color !== "transparent") { background = color; break; }
          surface = surface.parentElement;
        }
        if (!background) background = matchMedia("(prefers-color-scheme: dark)").matches ? "rgb(11, 21, 35)" : "rgb(255, 255, 255)";
        const [light, dark] = [luminance(getComputedStyle(product).color), luminance(background)].sort((a, b) => b - a);
        const box = element.getBoundingClientRect();
        return {
          hiddenParts: element.querySelector(".onesa-lockup-text")!.getAttribute("aria-hidden"),
          markLoaded: mark.complete && mark.naturalWidth > 0 && mark.getAttribute("alt") === "",
          wordText: word.textContent, productText: product.textContent,
          wordWeight: Number(getComputedStyle(word).fontWeight) >= 700,
          ratio: Math.round(size(product) / size(word) * 100) / 100,
          productWeight: getComputedStyle(product).fontWeight,
          sameBaseline: Math.abs(baseline(word) - baseline(product)) <= 1,
          oneLine: box.height < size(word) * 1.6,
          fits: box.left >= 0 && box.right <= innerWidth + 1,
          contrast: (light + 0.05) / (dark + 0.05) >= 4.5,
        };
      });
      expect(shape).toEqual({
        hiddenParts: "true", markLoaded: true, wordText: "onesa", productText: "ai",
        wordWeight: true, ratio: 0.42, productWeight: "400", sameBaseline: true, oneLine: true, fits: true, contrast: true,
      });
    }
  });
