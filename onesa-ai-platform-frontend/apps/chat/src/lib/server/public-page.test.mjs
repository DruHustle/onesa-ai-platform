import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

// Next.js resolves these names and compiles the layouts itself; plain Node needs a little help.
// What a page reads from the current request comes from `globalThis.visit`, set below.
registerHooks({
  resolve(name, context, next) {
    if (name === "next/headers") return { url: "visit:headers", shortCircuit: true };
    if (name === "next/server") return next("next/server.js", context);
    const ours = name.startsWith(".") && !context.parentURL?.includes("/node_modules/");
    return next(ours && !/\.\w+$/.test(name) ? `${name}.ts` : name, context);
  },
  load(url, context, next) {
    if (url === "visit:headers") return { format: "module", shortCircuit: true,
      source: "export const headers = async () => visit.headers, cookies = async () => visit.cookies;" };
    return url.endsWith(".tsx") ? { format: "module-typescript", source: readFileSync(new URL(url), "utf8"), shortCircuit: true } : next(url, context);
  },
});
const { NextRequest } = await import("next/server");
const { proxy } = await import("../../proxy.ts");

/** Follows a request the way the server does: through the proxy to the page that answers it, and to what that page says about itself. */
async function about(path, { cookie = "", guestChat = true } = {}) {
  process.env.ONESA_GUEST_PROOF_KEY = guestChat ? "synthetic-".repeat(5) : "";
  const request = new NextRequest(`https://platform.onesa.eu${path}`, { headers: { host: "platform.onesa.eu", cookie } });
  const response = proxy(request), sent = "x-middleware-request-";
  globalThis.visit = { cookies: request.cookies, headers: new Headers([...response.headers].flatMap(([name, value]) => name.startsWith(sent) ? [[name.slice(sent.length), value]] : [])) };
  const page = new URL(response.headers.get("x-middleware-rewrite") ?? request.url).pathname;
  const { generateMetadata } = await import(`../../app${page}/layout.tsx`);
  return { page, ...await generateMetadata() };
}
const listed = address => ({ robots: { index: true, follow: true }, alternates: { canonical: address } });

test("the first page carries the product name, its own description and one address", async () => {
  for (const path of ["/", "/?utm_source=news"]) {
    assert.deepEqual(await about(path), { page: "/start", title: { absolute: "Onesa AI" }, ...listed("https://platform.onesa.eu/"),
      description: "Ask Onesa AI anything, without an account. Sign in to save your chats and get answers from your own documents." });
  }
  const german = await about("/", { cookie: "onesa_ui_locale=de" });
  assert.deepEqual(german.title, { absolute: "Onesa AI" });
  assert.match(german.description, /^Fragen Sie Onesa AI, was Sie möchten, auch ohne Konto\./);
  // Where the chat without an account is switched off, the tour is the first page and keeps that address.
  const tour = await about("/", { guestChat: false });
  assert.equal(tour.page, "/explore");
  assert.deepEqual({ title: tour.title, robots: tour.robots, alternates: tour.alternates }, { title: { absolute: "Onesa AI" }, ...listed("https://platform.onesa.eu/") });
  assert.match(tour.description, /^See what Onesa AI can do/);
});

test("the tour has a name and an address of its own", async () => {
  assert.deepEqual(await about("/explore"), { page: "/explore", title: { absolute: "What Onesa AI can do" }, ...listed("https://platform.onesa.eu/explore"),
    description: "See what Onesa AI can do: chat, answers from your own documents with their sources, and big requests broken into clear steps." });
  assert.deepEqual((await about("/explore", { cookie: "onesa_ui_locale=de" })).title, { absolute: "Das kann Onesa AI" });
});

test("without the address confirmed by the proxy a page leaves the general \"do not list\" in force", async () => {
  const { robots, alternates } = await about("/start");
  assert.deepEqual([robots, alternates], [undefined, undefined]);
});
