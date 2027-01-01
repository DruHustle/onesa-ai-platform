import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Next.js resolves this name itself; plain Node needs the file.
registerHooks({ resolve: (name, context, next) => next(name === "next/server" ? "next/server.js" : name, context) });
const { NextRequest } = await import("next/server");
const { proxy } = await import("../proxy.ts");

/** The address that the pages may offer to search engines for this request, if any. */
function listed(path, { host = "platform.onesa.eu", ...headers } = {}) {
  const response = proxy(new NextRequest(`https://${host}${path}`, { headers: { host, "x-onesa-listed-page": "/forged", ...headers } }));
  return response.headers.get("x-middleware-request-x-onesa-listed-page");
}

test("search engines may list exactly the first page and the tour", () => {
  for (const guestKey of ["synthetic-".repeat(5), ""]) {
    process.env.ONESA_GUEST_PROOF_KEY = guestKey;
    assert.equal(listed("/"), "/");
    assert.equal(listed("/?utm_source=news&gclid=1"), "/");
    assert.equal(listed("/explore"), "/explore");
    assert.equal(listed("/explore?chat=off"), "/explore");
    for (const path of ["/?sign-in=1", "/?conversation=1", "/?next=/work", "/start", "/explore/more", "/knowledge", "/work", "/agents", "/plugins",
      "/travel", "/settings", "/recovery", "/invitation", "/industrial", "/industrial/twins", "/industrial/cybersecurity", "/auth/complete", "/auth/native"])
      assert.equal(listed(path), null, path);
  }
});

test("the private chat and copies under other addresses are never listed", () => {
  assert.equal(listed("/", { cookie: "onesa_session=synthetic" }), null);
  process.env.ONESA_PUBLIC_ORIGIN = "https://platform.onesa.eu";
  for (const host of ["onesa-ai-copy.vercel.app", "localhost:3100", "platform.onesa.eu.example.test"])
    for (const path of ["/", "/explore"]) assert.equal(listed(path, { host }), null, host + path);
});
