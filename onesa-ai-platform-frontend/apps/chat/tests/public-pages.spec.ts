import { expect, test, type APIRequestContext } from "@playwright/test";

const address = "platform.onesa.eu";

/** What a search engine reads from the page, without running any of its scripts. */
async function read(request: APIRequestContext, path: string, headers: Record<string, string> = {}) {
  const response = await request.get(path, { headers: { host: address, ...headers }, maxRedirects: 0 });
  const html = await response.text();
  const first = (pattern: RegExp) => pattern.exec(html)?.[1] ?? null;
  return {
    html, status: response.status(), header: response.headers()["x-robots-tag"] ?? null,
    robots: [...html.matchAll(/<meta name="robots" content="([^"]*)"/g)].map(match => match[1]),
    canonical: first(/<link rel="canonical" href="([^"]*)"/),
    title: first(/<title>([^<]*)<\/title>/), description: first(/<meta name="description" content="([^"]*)"/),
  };
}

test("search engines may list the first page under one address", async ({ request }) => {
  // src/lib/server/public-page.test.mjs checks the same settings without a server, on every run.
  test.skip((await read(request, "/")).title !== "Onesa AI", "Only a server set up for the public address shows visitors the open first page");
  for (const path of ["/", "/?utm_source=news"]) {
    const page = await read(request, path);
    expect(page, path).toMatchObject({ status: 200, header: null, robots: ["index, follow"], canonical: "https://platform.onesa.eu/", title: "Onesa AI" });
    expect(page.description, path).toMatch(/^(Ask Onesa AI anything|See what Onesa AI can do)/);
  }
});

test("search engines may list the tour under one address", async ({ request }) => {
  for (const path of ["/explore", "/explore?chat=off"]) {
    const page = await read(request, path);
    expect(page, path).toMatchObject({ status: 200, header: null, robots: ["index, follow"], canonical: "https://platform.onesa.eu/explore", title: "What Onesa AI can do" });
    expect(page.description, path).toMatch(/^See what Onesa AI can do/);
  }
  const german = await read(request, "/explore", { cookie: "onesa_ui_locale=de" });
  expect(german.title).toBe("Das kann Onesa AI");
  expect(german.description).toContain("Sehen Sie");
});

test("everything else stays out of search engines", async ({ request }) => {
  // The header below is the proxy's own; a visitor who sends it changes nothing.
  const forged = { "x-onesa-listed-page": "/", "x-onesa-product-overview": "1" };
  for (const path of ["/?sign-in=1", "/?conversation=765fd0f2-9f1b-48a6-bf1e-b5887b871458", "/start", "/knowledge", "/work", "/agents",
    "/plugins", "/travel", "/settings", "/recovery", "/invitation", "/industrial", "/auth/complete", "/explore/anything", "/no-such-page"]) {
    const { status, robots, canonical } = await read(request, path, forged);
    // Where the chat without an account is switched off, "/start" only forwards to the tour.
    if (path === "/start" && status === 307) continue;
    expect(robots.length, path).toBeGreaterThan(0);
    expect(robots.every(value => value.includes("noindex")), path).toBe(true);
    expect(canonical, path).toBeNull();
  }
  // With a session "/" is the private chat.
  const signedIn = await read(request, "/", { ...forged, cookie: "onesa_session=synthetic-session" });
  expect(signedIn).toMatchObject({ robots: ["noindex, nofollow"], canonical: null });
  expect(signedIn.html).not.toContain("synthetic-session");
  // Copies of the website under other addresses stay hidden too.
  for (const path of ["/", "/explore"])
    expect((await read(request, path, { ...forged, host: "onesa-ai-copy.vercel.app" })).robots, path).toEqual(["noindex, nofollow"]);
});
