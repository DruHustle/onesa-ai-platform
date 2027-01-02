import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { accountMenu, openAccountMenu } from "./account-menu";

// Synthetic people on a loopback page: one button opens the same menu in the chat and on every other page.
const person = { id: "synthetic-person", display_name: "Synthetic Person", email: "person@example.test", identity_mode: "onesa", administrator: false };
const administrator = { ...person, id: "synthetic-administrator", display_name: "Synthetic Administrator", administrator: true };
const accountUrl = "https://account.example.test/account";
const json = (route: Route, value: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });

test.beforeEach(async ({ baseURL }) => {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL!).hostname)) throw new Error("Loopback fixtures only");
});

async function signIn(page: Page, user = person, documents = {}) {
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if (path === "/auth/me") return json(route, user);
    if (path === "/auth/onesa/config") return json(route, { enabled: true, account_url: accountUrl });
    if (path === "/documentation/access") return json(route, { engineering: false, independent_documents: false, ...documents });
    if (/readiness$|^\/industrial/.test(path)) return json(route, {}, 404);
    return json(route, { items: [], total: 0, limit: 20, offset: 0, next_cursor: null });
  });
}

/** The visible rows from top to bottom, "|" for each line between two groups. */
const rows = (page: Page) => page.locator(".account-menu-panel:visible").evaluate(panel => [...panel.children].map(group =>
  [...group.querySelectorAll<HTMLElement>("a, summary, label > span, p, button")].filter(row => row.checkVisibility())
    .map(row => row.innerText.trim())).flatMap((group, index) => index ? ["|", ...group] : group));

async function inside(page: Page, target: Locator) {
  const box = (await target.boundingBox())!, view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
}

/** What a click in the middle of this element would reach. */
const topmost = (target: Locator) => target.evaluate(element => {
  const box = element.getBoundingClientRect();
  return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.tagName;
});

async function accessible(page: Page) {
  // An open menu covers parts of the links behind it, which counts as "too small" there. The phone test measures the rows itself.
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).disableRules("target-size").analyze();
  expect(violations.map(violation => ({ id: violation.id, targets: violation.nodes.map(node => node.target) }))).toEqual([]);
}

const pages = [["/", "chat"], ["/knowledge", "another page"]] as const;

for (const [path, place] of pages) {
  test(`${place}: an ordinary person finds everything in one menu`, async ({ page }) => {
    await signIn(page);
    await page.goto(path);
    const button = accountMenu(page);
    await expect(button).toHaveAccessibleName("Account menu: Synthetic Person");
    await expect(button).toHaveAttribute("aria-expanded", "false");
    for (const name of ["Settings", "Documentation"]) await expect(page.getByRole("link", { name, exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Interface language")).toBeHidden();
    await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(`[id="${await button.getAttribute("aria-controls")}"]`)).toBeVisible();
    expect(await rows(page)).toEqual(["Settings", "Language", "|", "Documentation", "Onesa applications", "|", "Sign out of Onesa"]);
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("href", "/settings");
    // A click anywhere in the language row reaches the list, also on the word beside it.
    expect(await topmost(page.getByText("Language", { exact: true }))).toBe("SELECT");
    // The applications open inside the menu, and each says that it leaves this workspace.
    await page.getByText("Onesa applications", { exact: true }).click();
    const applications = page.getByRole("navigation", { name: "Onesa applications" }).getByRole("link");
    await expect(applications).toHaveCount(4);
    for (const application of await applications.all()) await expect(application).toHaveAccessibleName(/leaves this workspace$/);
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await accessible(page);
  });

  test(`${place}: an administrator also finds the administration`, async ({ page }) => {
    await signIn(page, administrator, { independent_documents: true });
    await page.goto(path);
    await openAccountMenu(page);
    await expect(page.getByRole("link", { name: "Internal Documents" })).toBeVisible();
    expect(await rows(page)).toEqual(["Settings", "Language", "|", "Documentation", "Internal Documents", "Onesa applications",
      "|", "Administration", "Manage applications", "Manage administrators", "|", "Sign out of Onesa"]);
    const administration = page.getByRole("group", { name: "Administration" });
    await expect(administration.getByRole("link", { name: "Manage applications" })).toHaveAttribute("href", accountUrl + "?tab=access");
    await expect(administration.getByRole("link", { name: "Manage administrators" })).toHaveAttribute("href", "https://account.example.test/admin?product=ai");
    await accessible(page);
  });

  test(`${place}: the menu works with the keyboard and closes when it is left`, async ({ page, browserName }) => {
    // Safari's engine reaches links with Option+Tab unless the person changes a system setting.
    const next = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    await signIn(page);
    await page.goto(path);
    const button = accountMenu(page), settings = page.getByRole("link", { name: "Settings", exact: true });
    // The menu is complete only once the person is known. Two tests below cover the keys pressed before that.
    await expect(button).toHaveAccessibleName("Account menu: Synthetic Person");
    for (const key of ["Enter", "Space"]) {
      await button.focus();
      await page.keyboard.press(key);
      await expect(settings).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(button).toBeFocused();
    }
    // Closed, nothing in the menu takes the focus.
    await page.keyboard.press(next);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest(".account-menu")))).toBe(false);

    await button.focus();
    await page.keyboard.press("Enter");
    for (const target of [settings, page.getByLabel("Interface language"), page.getByRole("link", { name: "Documentation", exact: true }),
      page.locator(".account-menu-panel:visible summary"), page.getByRole("button", { name: "Sign out of Onesa" })]) {
      await page.keyboard.press(next);
      await expect(target).toBeFocused();
    }
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();

    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Sign out of Onesa" }).focus();
    await page.keyboard.press(next);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(button).not.toBeFocused();
  });

  test(`${place}: a click beside the menu closes it, the language stays in it`, async ({ page }) => {
    await signIn(page);
    await page.goto(path);
    const button = await openAccountMenu(page);
    await page.getByLabel("Interface language").selectOption("de");
    await expect(button).toHaveAccessibleName("Kontomenü: Synthetic Person");
    await expect(page.getByRole("link", { name: "Einstellungen", exact: true })).toBeVisible();
    await page.getByRole("heading", { level: 1 }).click();
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await button.click();
    await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "false");
  });

  test(`${place}: the German menu fits a small phone with full-size targets`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: "de", url: baseURL! }]);
    await signIn(page, administrator, { independent_documents: true });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(path);
    if (path === "/") await page.getByRole("button", { name: "Gespräche ein- oder ausblenden" }).click();
    await openAccountMenu(page);
    await expect(page.getByRole("link", { name: "Interne Dokumente" })).toBeVisible();
    expect(await rows(page)).toEqual(["Einstellungen", "Sprache", "|", "Dokumentation", "Interne Dokumente", "Onesa-Anwendungen",
      "|", "Verwaltung", "Anwendungen verwalten", "Administratoren verwalten", "|", "Von Onesa abmelden"]);
    const panel = page.locator(".account-menu-panel:visible");
    await inside(page, panel);
    await panel.locator("summary").click();
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    for (const target of [accountMenu(page), ...await panel.locator("a, button, select, summary").all()])
      expect((await target.boundingBox())!.height, await target.innerText()).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await accessible(page);
  });

  test(`${place}: in a low window the menu scrolls and signing out stays in view`, async ({ page, browserName }) => {
    const next = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    await signIn(page, administrator, { independent_documents: true });
    await page.setViewportSize({ width: 1024, height: 340 });
    await page.goto(path);
    await inside(page, await openAccountMenu(page));
    const panel = page.locator(".account-menu-panel:visible");
    await inside(page, panel);
    expect(await panel.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    const signOut = page.getByRole("button", { name: "Sign out of Onesa" }), settings = page.getByRole("link", { name: "Settings", exact: true });
    await inside(page, signOut);
    await inside(page, settings);
    await settings.focus();
    for (const target of [page.getByLabel("Interface language"), page.getByRole("link", { name: "Documentation", exact: true }),
      page.getByRole("link", { name: "Internal Documents" }), panel.locator("summary"),
      page.getByRole("link", { name: "Manage applications" }), page.getByRole("link", { name: "Manage administrators" })]) {
      await page.keyboard.press(next);
      await expect(target).toBeFocused();
      const row = (await target.boundingBox())!, end = (await signOut.boundingBox())!;
      expect(row.y + row.height, await target.innerText()).toBeLessThanOrEqual(end.y);
      await inside(page, target);
    }
  });
}

test("a second click on the applications never reaches one of them", async ({ page }) => {
  await signIn(page, administrator, { independent_documents: true });
  const left: string[] = [];
  await page.route(url => url.hostname.endsWith("onesa.eu"), route => { left.push(route.request().url()); return route.abort(); });
  await page.goto("/");
  const row = page.locator(".account-menu-panel summary"), application = page.getByRole("link", { name: /^Onesa Developer Docs/ });
  const middle = async () => { const box = (await row.boundingBox())!; return [box.x + box.width / 2, box.y + box.height / 2] as const; };
  // The list opens away from the row, so the same place opens and closes it.
  const button = await openAccountMenu(page), place = await middle();
  await page.mouse.click(...place);
  await expect(application).toBeVisible();
  expect(await middle()).toEqual(place);
  await page.mouse.click(...place);
  await expect(application).toBeHidden();
  // In a low window the row stays in view above signing out.
  await page.setViewportSize({ width: 1280, height: 420 });
  await row.click();
  await expect.poll(async () => { const box = (await row.boundingBox())!; return box.y + box.height; })
    .toBeLessThanOrEqual((await page.getByRole("button", { name: "Sign out of Onesa" }).boundingBox())!.y);
  await inside(page, row);
  await row.click();
  await expect(application).toBeHidden();
  // On a small phone the menu is higher than the window and the row has to move.
  await page.setViewportSize({ width: 360, height: 640 });
  await page.getByRole("button", { name: "Toggle conversations" }).click();
  await openAccountMenu(page);
  await page.mouse.dblclick(...await middle());
  await expect(application).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  expect(left).toEqual([]);
});

test("an answer that arrives leaves the open menu alone", async ({ page }) => {
  await signIn(page);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/conversations", route => json(route, route.request().method() === "POST"
    ? { id: "synthetic-chat", title: "A question" } : { items: [], total: 0, limit: 20, offset: 0, next_cursor: null }));
  await page.route("**/api/v1/conversations/synthetic-chat", route => json(route, { messages: [] }));
  await page.route("**/api/v1/chat/completions", async route => { await held; await json(route, { error: { code: "unavailable", message: "Try again shortly" } }, 503); });
  await page.goto("/");
  const draft = page.getByLabel("Message Onesa AI");
  await draft.fill("A question");
  await draft.press("Enter");
  const button = await openAccountMenu(page), signOut = page.getByRole("button", { name: "Sign out of Onesa" });
  // Signing out waits for the answer, and looks like it.
  await expect(signOut).toBeDisabled();
  await signOut.hover();
  expect(await signOut.evaluate(element => { const { cursor, backgroundColor } = getComputedStyle(element); return [cursor, backgroundColor]; }))
    .toEqual(["not-allowed", "rgba(0, 0, 0, 0)"]);
  // The list is read again at the very end, together with the return to the question box.
  const end = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/conversations"));
  release();
  await end;
  await expect(signOut).toBeEnabled();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(draft).not.toBeFocused();
});

test("in the phone drawer, Escape closes the menu first and the drawer second", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(accountMenu(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Toggle conversations" }).click();
  const drawer = page.getByRole("dialog", { name: "Conversation navigation" }), button = await openAccountMenu(page);
  await inside(page, page.locator(".account-menu-panel:visible"));
  await page.keyboard.press("Escape");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
});

test("choosing the page that is already open closes the menu", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  const button = await openAccountMenu(page), settings = page.getByRole("link", { name: "Settings", exact: true });
  await expect(settings).toHaveAttribute("aria-current", "page");
  await settings.click();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();
});

test("another page shows a neutral button until the person is known, without moving anything", async ({ page }) => {
  await signIn(page);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/auth/me", async route => { await held; await json(route, person); });
  await page.goto("/knowledge");
  const button = accountMenu(page);
  await expect(button).toHaveAccessibleName("Account menu");
  await page.evaluate(() => document.fonts.ready);
  const before = await button.boundingBox();
  await button.click();
  expect(await rows(page)).toEqual(["Settings", "Language", "|", "Documentation", "Onesa applications"]);
  await page.getByRole("link", { name: "Settings", exact: true }).focus();
  release();
  await expect(button).toHaveAccessibleName("Account menu: Synthetic Person");
  expect(await button.boundingBox()).toEqual(before);
  // The page behind the menu was replaced: the menu is still open and the keyboard is back on its button.
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(button).toBeFocused();
  await expect(page.getByRole("button", { name: "Sign out of Onesa" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button).toHaveAttribute("aria-expanded", "false");
});

test("the header keeps the keyboard when the page behind it is replaced", async ({ page }) => {
  await signIn(page);
  const checks: Route[] = [];
  await page.route("**/api/v1/auth/me", route => { checks.push(route); });
  const link = (name: string) => page.getByRole("link", { name, exact: true }), button = accountMenu(page);
  for (const control of [link("Onesa AI home"), link("Chat"), link("Agents"), button]) {
    await page.goto("/knowledge");
    await expect.poll(() => checks.length).toBe(1);
    await control.focus();
    await json(checks.pop()!, person);
    await expect(button).toHaveAccessibleName("Account menu: Synthetic Person");
    await expect(control).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(link("Settings")).toBeVisible();
});

test("after Try again the page takes the keyboard, but not from someone already in the header", async ({ page }) => {
  await signIn(page);
  const checks: Route[] = [];
  await page.route("**/api/v1/auth/me", route => { checks.push(route); });
  const link = page.getByRole("link", { name: "Chat", exact: true }), heading = page.getByRole("heading", { level: 1 });
  for (const goesOn of [false, true]) {
    await page.goto("/knowledge");
    await expect.poll(() => checks.length).toBe(1);
    await json(checks.pop()!, { error: { code: "unavailable", message: "Try again shortly" } }, 503);
    await page.getByRole("button", { name: "Try again", exact: true }).press("Enter");
    await expect.poll(() => checks.length).toBe(1);
    if (goesOn) await link.focus();
    await json(checks.pop()!, person);
    await expect(accountMenu(page)).toHaveAccessibleName("Account menu: Synthetic Person");
    await expect(goesOn ? link : heading).toBeFocused();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => setTimeout(done))));
    await expect(goesOn ? link : heading).toBeFocused(); // Still there once the page has settled.
  }
});

test("a menu opened while the page is about to be replaced stays open", async ({ page }) => {
  await signIn(page);
  const checks: Route[] = [];
  await page.route("**/api/v1/auth/me", route => { checks.push(route); });
  // A busy device: the session answer has arrived, but the page has not drawn it yet.
  await page.addInitScript(() => {
    const send = MessagePort.prototype.postMessage, waiting: (() => void)[] = [];
    let busy = false;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...message: unknown[]) {
      const draw = () => Reflect.apply(send, this, message);
      if (busy) waiting.push(draw); else draw();
    };
    Object.assign(window, {
      drawings: () => waiting.length,
      setBusy: (value: boolean) => { busy = value; if (!busy) waiting.splice(0).forEach(draw => draw()); },
    });
  });
  const device = (script: string) => page.evaluate<number>(script), button = accountMenu(page);
  await page.goto("/knowledge");
  await expect.poll(() => checks.length).toBe(1);
  await button.focus();
  await device("setBusy(true)");
  await json(checks.pop()!, person);
  await expect.poll(() => device("drawings()")).toBeGreaterThan(0);
  await expect(button).toHaveAccessibleName("Account menu");
  await page.keyboard.press("Enter");
  await device("setBusy(false)");
  await expect(button).toHaveAccessibleName("Account menu: Synthetic Person");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(button).toBeFocused();
  await expect(page.getByRole("button", { name: "Sign out of Onesa" })).toBeVisible();
});

test("a person without a name still gets the page and can sign out", async ({ page }) => {
  await signIn(page);
  await page.route("**/api/v1/auth/me", route => json(route, { id: "synthetic-nameless" }));
  await page.goto("/knowledge");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const button = accountMenu(page);
  await expect(button).toHaveAccessibleName("Account menu");
  await button.click();
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
});

test("signing out on another page ends the session and says when Onesa stays signed in", async ({ page, baseURL }) => {
  await signIn(page);
  const requests: unknown[] = [];
  let answer = (route: Route) => json(route, { error: { code: "unavailable", message: "Try again shortly" } }, 503);
  await page.route("**/api/v1/auth/logout", route => { requests.push(route.request().postDataJSON()); return answer(route); });
  await page.goto("/work");
  // A failure keeps the person where they are.
  await openAccountMenu(page);
  await page.getByRole("button", { name: "Sign out of Onesa" }).click();
  await expect(page.locator(".error[role=alert]")).toHaveText("Try again shortly");

  answer = route => json(route, { error: { code: "identity_logout_incomplete", message: "Signed out here. Central sign-out could not be confirmed" } }, 503);
  await page.route("**/api/v1/auth/me", route => json(route, { error: { code: "unauthorized", message: "Sign in" } }, 401));
  await openAccountMenu(page);
  await page.getByRole("button", { name: "Sign out of Onesa" }).click();
  await expect(page.locator(".error[role=alert]")).toHaveText("Signed out here. Onesa sign-out could not be confirmed.");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  expect(new URL(page.url()).origin).toBe(new URL(baseURL!).origin);
  expect(requests).toEqual([{ browser: true }, { browser: true }]);
});

test("signing out on another page asks before unsaved work is lost", async ({ page }) => {
  await signIn(page);
  let requests = 0;
  await page.route("**/api/v1/auth/logout", route => { requests += 1; return json(route, {}, 503); });
  await page.goto("/travel");
  const destination = page.getByLabel("Destination", { exact: true });
  await destination.fill("Lisbon");
  await openAccountMenu(page);
  let question = "";
  page.once("dialog", dialog => { question = dialog.message(); return dialog.dismiss(); });
  await page.getByRole("button", { name: "Sign out of Onesa" }).click();
  expect(question).toContain("unsaved changes");
  await expect(destination).toHaveValue("Lisbon");
  expect(requests).toBe(0);
});
