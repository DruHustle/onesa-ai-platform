import { test, expect, type Page, type Route } from "@playwright/test";
import { openAccountMenu } from "./account-menu";

const method = { enabled: true, account_url: "https://account.example.test/account" };
const user = { id: "shared-user", email: "shared@example.com", display_name: "Shared user", identity_mode: "onesa", global_admin: false, administrator: false };
async function json(route: Route, value: unknown, status = 200) {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
}

test.beforeEach(async ({ context, baseURL }) => {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL || "http://localhost:3100").hostname))
    throw new Error("Shared identity fixtures require a loopback-only frontend");
  await context.route("**/api/**", route => json(route, { error: { code: "fixture_missing", message: "No fixture" } }, 404));
  await context.route("**/api/v1/auth/onesa/config", route => json(route, method));
  await context.route("**/api/v1/auth/me", route => json(route, { error: { code: "unauthorized", message: "Sign in" } }, 401));
  await context.route("https://account.example.test/**", route => route.fulfill({ contentType: "text/html", body: "<h1>Synthetic central account</h1>" }));
});

for (const locale of ["en", "de"] as const) {
  test(`${locale}: one account entry is clear, keyboard reachable and fits mobile`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const button = page.getByRole("button", { name: locale === "de" ? "Anmelden" : "Sign in", exact: true });
    await expect(button).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: locale === "de" ? "Konto und Zugriff" : "Account and access" })).toHaveAttribute("href", method.account_url);
    for (const audience of ["user", "admin"]) {
      const entry = page.locator('a[href*="audience=' + audience + '"]');
      const url = new URL((await entry.getAttribute("href"))!);
      expect(url.origin + url.pathname).toBe(new URL(method.account_url).origin + "/register");
      expect(url.searchParams.get("product")).toBe("ai");
      expect(url.searchParams.get("platform")).toBe("web");
    }
    await button.focus();
    await expect(button).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("the shared sign-in button starts only the central code flow", async ({ page }) => {
  let starts = 0;
  await page.route("**/api/v1/auth/onesa/start", route => {
    starts += 1;
    expect(route.request().postDataJSON()).toEqual({ next: "/?next=%2Fknowledge", reauthenticate: false });
    return json(route, { authorize_url: "https://account.example.test/api/v1/identity/auth?state=synthetic" });
  });
  await page.goto("/?next=%2Fknowledge");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Synthetic central account" })).toBeVisible();
  expect(starts).toBe(1);
});

test("a sign-in failure gives a retry without showing a second password form", async ({ page }) => {
  await page.route("**/api/v1/auth/onesa/start", route => json(route, { error: { code: "identity_unavailable", message: "Onesa sign-in is temporarily unavailable" } }, 503));
  await page.goto("/");
  const button = page.getByRole("button", { name: "Sign in", exact: true });
  await button.click();
  await expect(page.getByRole("alert").filter({ hasText: "Onesa sign-in is temporarily unavailable" })).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

for (const [locale, state, text] of [
  ["en", "email_unconfirmed", "Please confirm your email first."],
  ["de", "email_unconfirmed", "Bitte bestätigen Sie zuerst Ihre E-Mail-Adresse."],
  ["en", "not_open", "Onesa AI is not open for your account yet."],
  ["de", "not_open", "Onesa AI ist für Ihr Konto noch nicht geöffnet."],
  ["en", "cancelled", "Sign-in was cancelled."],
] as const) {
  test(`${locale}: a sign-in sent back as ${state} says what to do next`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: locale, url: baseURL || "http://localhost:3100" }]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?identity=" + state);
    await expect(page.getByRole("alert").filter({ hasText: text })).toBeVisible();
    await expect(page.getByRole("button", { name: locale === "de" ? "Anmelden" : "Sign in", exact: true })).toBeEnabled();
    const finish = page.getByRole("link", { name: locale === "de" ? "Registrierung abschließen" : "Finish your sign-up" });
    await expect(finish).toHaveCount(state === "not_open" ? 1 : 0);
    if (state === "not_open")
      await expect(finish).toHaveAttribute("href", new URL(method.account_url).origin + "/login?product=ai&platform=web&audience=user");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("existing data is connected only after explicit local account proof", async ({ page }) => {
  let proofs = 0;
  await page.route("**/api/v1/auth/onesa/link", route => {
    proofs += 1;
    expect(route.request().postDataJSON().email).toBe("shared@example.com");
    return json(route, { error: { code: "identity_link_invalid", message: "The existing application credentials could not be verified" } }, 403);
  });
  await page.goto("/?identity=link_required");
  await expect(page.getByRole("heading", { name: "Connect your existing AI account" })).toBeVisible();
  expect(proofs).toBe(0);
  await page.getByLabel("Email", { exact: true }).fill("shared@example.com");
  await page.getByLabel("Existing AI password", { exact: true }).fill("synthetic-old-password");
  await page.getByRole("button", { name: "Connect account", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "could not be verified" })).toBeVisible();
  await expect(page.getByLabel("Existing AI password", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue("shared@example.com");
  expect(proofs).toBe(1);
});

test("product administrator sees personal account settings and explicit step-up", async ({ page }) => {
  await page.route("**/api/v1/auth/me", route => json(route, { ...user, global_admin: true, administrator: true }));
  await page.route("**/api/v1/auth/sessions", route => json(route, { items: [], total: 0, limit: 100 }));
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Your account" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open account and access" })).toHaveAttribute("href", method.account_url);
  await expect(page.getByRole("link", { name: "Manage access across applications" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Confirm sign-in in a new window" })).toHaveAttribute("target", "_blank");
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Delete AI workspace data" })).toBeVisible();
});

for (const administrator of [false, true]) {
  test(`${administrator ? "an administrator" : "an ordinary user"} reads what confirming a sign-in needs`, async ({ page }) => {
    await page.route("**/api/v1/auth/me", route => json(route, { ...user, administrator }));
    await page.route("**/api/v1/auth/sessions", route => json(route, { items: [], total: 0, limit: 100 }));
    await page.goto("/settings");
    const card = page.locator(".feature-card").filter({ has: page.getByRole("heading", { name: "Your account" }) });
    await expect(card).toContainText("Confirm your sign-in before you export or delete data or sign out other sessions. This counts for five minutes");
    await expect(card.getByText("also need a new security code")).toHaveCount(administrator ? 1 : 0);
  });
}

const unconfirmed = (route: Route) => json(route, { error: { code: "identity_reauthentication_required", message: "Confirm your Onesa sign-in to continue" } }, 403);

async function offersConfirmation(page: Page, action: string) {
  const main = page.getByRole("main"), confirm = main.getByRole("link", { name: "Confirm sign-in in a new window" });
  await expect(main.getByRole("button", { name: action, exact: true })).toBeEnabled();
  await expect(confirm).toHaveCount(0);
  await main.getByRole("button", { name: action, exact: true }).click();
  await expect(main.getByRole("alert")).toHaveText("Confirm your Onesa sign-in to continue");
  await expect(confirm).toHaveAttribute("href", "/auth/continue?next=/auth/complete&reauthenticate=true");
  await expect(confirm).toHaveAttribute("target", "_blank");
  await expect(confirm, "it looks like a link").toHaveCSS("text-decoration-line", "underline");
}

async function stubSecurity(page: Page, access: () => object) {
  await page.route("**/api/v1/auth/me", route => json(route, user));
  await page.route("**/api/v1/cybersecurity/readiness", route => json(route, { enabled: true, native_capture_configured: false, ai_enabled: false, demo_enabled: false, scope: "owner", ...access() }));
  await page.route("**/api/v1/cybersecurity/workspace?*", route => json(route, {
    assets: [], sources: [], events: [], findings: [], investigations: [], source_health: [], policies: [], baselines: [], mappings: [],
    coverage: { assets: 0, assessed: 0, stale: 0, unknown: 0, definition: "Synthetic", window: "Synthetic" },
    control_coverage: { assessed: 0, unknown: 0, stale: 0, denominator: 0, definition: "Synthetic", mode: "live", evaluated_at: "2026-12-27T00:00:00Z", by_asset: [] },
    counts: { findings: 0, affected_assets: 0, open_investigations: 0 }, bounded: { events: 0, findings: 0, investigations: 0 },
  }));
}

test("the security page says when evidence is hidden and shows it after a confirmation", async ({ page }) => {
  let confirmed = false;
  await stubSecurity(page, () => ({ operator: confirmed, operator_confirmation_required: !confirmed }));
  await page.goto("/industrial/cybersecurity");
  const main = page.getByRole("main"), hidden = main.getByText("Restricted security evidence is hidden.");
  await expect(hidden).toBeVisible();
  await expect(main.getByRole("link", { name: "Confirm sign-in in a new window" })).toBeVisible();
  await expect(main.getByText("Owned workspace", { exact: true })).toBeVisible();
  confirmed = true;
  await main.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await expect(main.getByText("Configured operator access", { exact: true })).toBeVisible();
  await expect(hidden).toHaveCount(0);
});

test("the security page offers the confirmation its export asks for", async ({ page }) => {
  await stubSecurity(page, () => ({ operator: false }));
  await page.route("**/api/v1/cybersecurity/export?*", unconfirmed);
  await page.goto("/industrial/cybersecurity?view=Sources");
  await offersConfirmation(page, "Export JSON page");
});

test("the equipment page offers the confirmation its credentials ask for", async ({ page }) => {
  const asset = {
    id: "synthetic-asset", name: "Synthetic pump", serial: "SYN-1", template_id: "synthetic", active_model_id: null, revision: 1,
    definition: { components: [{ id: "synthetic-part", template_component_id: "part", name: "Synthetic part", parent_id: null, external_id: "part-1" }], relationships: [], stage: "configured" },
  };
  await page.route("**/api/v1/auth/me", route => json(route, user));
  await page.route("**/api/v1/twins/catalog", route => json(route, { templates: [], assets: [asset] }));
  await page.route("**/api/v1/twins/readiness", route => json(route, { ready: true, storage: "synthetic", model_backend: "synthetic", simulation_enabled: false }));
  await page.route("**/api/v1/twins/assets/synthetic-asset?*", route => json(route, {
    asset, models: [], state: [], documents: [], files: [], notes: [], mode: "live", sources: [{ id: "synthetic-source", name: "Synthetic source", revoked: false }],
  }));
  await page.route("**/api/v1/twins/sources/synthetic-source", unconfirmed);
  await page.goto("/industrial/twins");
  await page.getByText("Connect read-only measurements", { exact: true }).click();
  await offersConfirmation(page, "Revoke source");
});

const trouble = {
  "identity_unavailable": (route: Route) => json(route, { error: { code: "identity_unavailable", message: "Onesa sign-in is temporarily unavailable" } }, 503),
  "too many requests": (route: Route) => json(route, { error: { code: "rate_limited", message: "Too many requests" } }, 429),
  "no connection": (route: Route) => route.abort("connectionfailed"),
};
const ended = (route: Route) => json(route, { error: { code: "unauthorized", message: "Sign in to continue" } }, 401);

for (const [cause, fail] of Object.entries(trouble)) for (const path of ["/", "/settings"]) {
  test(`${path}: ${cause} offers the check again and never a sign-in`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_session", value: "synthetic", url: baseURL || "http://localhost:3100" }]);
    await stubChatWorkspace(page);
    await page.route("**/api/v1/auth/sessions", route => json(route, { items: [], total: 0, limit: 100 }));
    let answer: (route: Route) => Promise<void> = fail, checks = 0;
    await page.route("**/api/v1/auth/me", route => { checks += 1; return answer(route); });
    await page.goto(path);
    const main = page.locator("main"), retry = main.getByRole("button", { name: "Try again", exact: true });
    await expect(main.getByRole("alert")).toHaveText("Onesa AI cannot be reached right now. Please try again in a moment.");
    await expect(main.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
    // A second failure keeps the same place on the page.
    const before = checks;
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => checks).toBe(before + 1);
    await expect(main.getByRole("alert")).toBeVisible();
    await expect(retry).toBeFocused();
    answer = route => json(route, user);
    await retry.click();
    if (path === "/") await expect(page.getByLabel("Message Onesa AI")).toBeEnabled();
    else {
      await expect(page.getByRole("heading", { name: "Your account" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Account settings", exact: true })).toBeFocused();
    }
    await expect(retry).toHaveCount(0);
  });
}

for (const path of ["/", "/settings"]) {
  test(`${path}: a session that has really ended asks for a sign-in after the retry`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "onesa_ui_locale", value: "de", url: baseURL || "http://localhost:3100" }]);
    let answer = trouble.identity_unavailable;
    await page.route("**/api/v1/auth/me", route => answer(route));
    await page.goto(path);
    const main = page.locator("main");
    await expect(main.getByRole("alert")).toHaveText("Onesa AI ist gerade nicht erreichbar. Bitte versuchen Sie es gleich erneut.");
    await expect(main.getByRole("button", { name: "Anmelden", exact: true })).toHaveCount(0);
    answer = ended;
    await main.getByRole("button", { name: "Erneut versuchen", exact: true }).click();
    await expect(main.getByRole("button", { name: "Anmelden", exact: true })).toBeEnabled();
    await expect(main.getByRole("alert")).toHaveCount(0);
  });

  test(`${path}: access that was removed is named beside the sign-in`, async ({ page }) => {
    await page.route("**/api/v1/auth/me", route => json(route, { error: { code: "application_access_required", message: "Onesa product access required" } }, 403));
    await page.goto(path);
    const main = page.locator("main");
    await expect(main.getByRole("alert")).toHaveText("Onesa product access required");
    await expect(main.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
    await expect(main.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  });
}

test("a temporary problem inside an open workspace keeps the work on screen", async ({ page }) => {
  await stubChatWorkspace(page);
  await page.route("**/api/v1/knowledge/search", trouble.identity_unavailable);
  await page.goto("/knowledge");
  const query = page.getByLabel("Search your documents", { exact: true });
  await query.fill("quarterly plan");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "temporarily unavailable" })).toBeVisible();
  await expect(query).toHaveValue("quarterly plan");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
});

test("reauthentication preserves an existing chat draft in its original window", async ({ page, context }) => {
  let active = true;
  await context.route("**/api/v1/auth/me", route => active ? json(route, user) : json(route, { error: { code: "unauthorized", message: "Sign in" } }, 401));
  await context.route("**/api/v1/models", route => json(route, { items: [] }));
  for (const path of ["conversations", "knowledge/documents"])
    await context.route(`**/api/v1/${path}{,?*}`, route => json(route, { items: [], total: 0, limit: 20, offset: 0 }));
  await context.route("**/api/v1/documentation/access", route => json(route, { engineering: false }));
  await context.route("**/api/v1/auth/onesa/start", route => json(route, { authorize_url: "https://account.example.test/api/v1/identity/auth" }));
  await page.goto("/");
  await page.getByLabel("Message Onesa AI").fill("Keep this unfinished thought");
  active = false;
  await page.evaluate(() => window.dispatchEvent(new Event("onesa-session-expired")));
  const popup = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const signIn = await popup;
  active = true;
  await expect(page.getByLabel("Message Onesa AI")).toHaveValue("Keep this unfinished thought", { timeout: 10000 });
  await signIn.close();
});


test("configuration failure offers a retry before any credential form", async ({ page }) => {
  await page.route("**/api/v1/auth/onesa/config", route => json(route, { error: { code: "unavailable", message: "Unavailable" } }, 503));
  await page.goto("/");
  await expect(page.getByRole("alert").filter({ hasText: "could not load the sign-in method" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry sign-in", exact: true })).toBeEnabled();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test("a disconnected production sign-in page offers retry without a Portal administrator link", async ({ page, baseURL }) => {
  const frontend = new URL(baseURL || "http://localhost:3100");
  await page.route(frontend.origin + "/", async route => {
    const document = await route.fetch({ headers: { ...route.request().headers(), host: "platform.onesa.eu" } });
    await route.fulfill({ response: document });
  });
  await page.route("**/api/v1/auth/onesa/config", route => json(route, {}, 404));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Retry sign-in" })).toBeEnabled();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.locator('a[href="https://portal.onesa.eu/admin"]')).toHaveCount(0);
});

test("completion page verifies the session before confirming sign-in", async ({ page }) => {
  await page.goto("/auth/complete");
  await expect(page.getByRole("alert").filter({ hasText: "could not confirm your sign-in" })).toBeVisible();
  await expect(page.getByText("Your Onesa sign-in is confirmed.", { exact: false })).toHaveCount(0);
});

async function stubChatWorkspace(page: Page) {
  await page.route("**/api/v1/auth/me", route => json(route, user));
  await page.route("**/api/v1/models", route => json(route, { items: [] }));
  for (const path of ["conversations", "knowledge/documents"])
    await page.route(`**/api/v1/${path}{,?*}`, route => json(route, { items: [], total: 0, limit: 20, offset: 0 }));
  await page.route("**/api/v1/documentation/access", route => json(route, { engineering: false }));
}

test("partial global logout clears the local private workspace and shows the limitation", async ({ page }) => {
  await stubChatWorkspace(page);
  await page.route("**/api/v1/auth/logout", route => json(route, { error: { code: "identity_logout_incomplete", message: "Signed out here. Central sign-out is unavailable" } }, 503));
  await page.goto("/");
  await page.getByLabel("Message Onesa AI").fill("Private draft to clear");
  await openAccountMenu(page);
  await page.getByRole("button", { name: "Sign out of Onesa", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Signed out here" })).toBeVisible();
  await expect(page.getByLabel("Message Onesa AI")).toHaveCount(0);
});

test("browser sign-out hands off to the exact Onesa issuer and product return address", async ({ page, baseURL }) => {
  const product = new URL("/", baseURL).href;
  const provider = new URL("https://auth.onesa.eu/oidc/logout");
  provider.search = new URLSearchParams({ client_id: "synthetic-ai", post_logout_redirect_uri: product }).toString();
  await stubChatWorkspace(page);
  await page.route("**/api/v1/auth/logout", route => {
    expect(route.request().postDataJSON()).toEqual({ browser: true });
    return json(route, { browser_logout_url: provider.href });
  });
  await page.route("https://auth.onesa.eu/oidc/logout?*", route => {
    expect(route.request().url()).toBe(provider.href);
    return route.fulfill({ contentType: "text/html", body: "<h1>Synthetic Onesa signed out</h1>" });
  });
  await page.goto("/");
  await openAccountMenu(page);
  await page.getByRole("button", { name: "Sign out of Onesa", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Synthetic Onesa signed out" })).toBeVisible();
});

test("a foreign browser sign-out response clears the private view without navigation", async ({ page, baseURL }) => {
  const product = new URL("/", baseURL).href;
  const wrongProvider = new URL("https://foreign.example.test/oidc/logout");
  wrongProvider.search = new URLSearchParams({ client_id: "synthetic-ai", post_logout_redirect_uri: product }).toString();
  await stubChatWorkspace(page);
  await page.route("**/api/v1/auth/logout", route => json(route, { browser_logout_url: wrongProvider.href }));
  await page.goto("/");
  await openAccountMenu(page);
  await page.getByRole("button", { name: "Sign out of Onesa", exact: true }).click();
  await expect(page).toHaveURL(product);
  await expect(page.getByRole("alert").filter({ hasText: "Onesa sign-out could not be opened." })).toBeVisible();
  await expect(page.getByLabel("Message Onesa AI")).toHaveCount(0);
});


for (const path of ["/invitation", "/recovery"]) {
  test(`legacy bookmark ${path} opens shared account management`, async ({ page }) => {
    await page.goto(path + "#token=synthetic-legacy-bookmark");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Account and access" })).toHaveAttribute("href", method.account_url);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe("");
  });
}

for (const [tier, linkName] of [["user", "Sign up"], ["admin", "Request administrator access"]]) {
  test(`${tier} registration returns to AI and retries its code flow for the original page`, async ({ page, baseURL }) => {
    const resume = new URL("/auth/continue?registration=complete", baseURL || "http://localhost:3100").href;
    let starts = 0;
    await page.route("https://account.example.test/register?*", route => {
      expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({ product: "ai", platform: "web", audience: tier });
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>location.replace(${JSON.stringify(resume)})</script>` });
    });
    await page.route("**/api/v1/auth/onesa/start", route => {
      expect(route.request().postDataJSON()).toEqual({ next: "/?next=%2Fknowledge", reauthenticate: false });
      if (++starts === 1)
        return json(route, { error: { code: "identity_unavailable", message: "Synthetic sign-in outage" } }, 503);
      return json(route, { authorize_url: "https://account.example.test/authorize?state=synthetic" });
    });
    await page.goto("/?next=%2Fknowledge");
    await Promise.all([
      page.waitForRequest(request => request.isNavigationRequest() && request.url() === resume),
      page.getByRole("link", { name: linkName, exact: true }).click(),
    ]);
    await expect(page.getByRole("alert").filter({ hasText: "Synthetic sign-in outage" })).toBeVisible();
    await page.getByRole("button", { name: "Retry sign-in" }).click();
    await expect(page.getByRole("heading", { name: "Synthetic central account" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/authorize");
  });
}
