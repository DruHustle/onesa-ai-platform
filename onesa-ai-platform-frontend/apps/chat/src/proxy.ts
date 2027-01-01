import {NextRequest, NextResponse} from "next/server";
/** Per-response nonces allow Next.js hydration without trusting injected inline scripts. */
export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const development = process.env.NODE_ENV === "development";
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${development ? " ws: wss:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", policy);
  const path = request.nextUrl.pathname;
  const publicHost = request.nextUrl.hostname === "platform.onesa.eu" ||
    process.env.ONESA_PUBLIC_ORIGIN === "https://platform.onesa.eu";
  // Links shared through other services carry their tracking names; any other parameter is the app's own.
  const plainLink = [...request.nextUrl.searchParams.keys()]
    .every(name => /^(utm_\w+|fbclid|gclid|msclkid)$/.test(name));
  const showOverview = path === "/" && publicHost && plainLink &&
    !request.cookies.get("onesa_session")?.value;
  // Visitors land in the chat itself; the product tour stays one click away.
  const guestChat = (process.env.ONESA_GUEST_PROOF_KEY || "").length >= 48;
  headers.delete("x-onesa-product-overview");
  if (showOverview || path === "/explore" || path === "/start") {
    headers.set("x-onesa-product-overview", "1");
  }
  // Search engines may list exactly these two public pages, and only at the product's own address.
  // "/" never qualifies with a session: it is then the private chat.
  const listed = showOverview ? "/" : path === "/explore" ? path : null;
  headers.delete("x-onesa-listed-page");
  if (listed && request.headers.get("host") === "platform.onesa.eu") headers.set("x-onesa-listed-page", listed);
  const response = showOverview
    ? NextResponse.rewrite(new URL(guestChat ? "/start" : "/explore", request.url), { request: { headers } })
    : NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  // Pages stay private. The typeface and the public artwork hold no personal data, so a browser
  // may keep them for a day instead of fetching them again on every page.
  response.headers.set("Cache-Control", /^\/(fonts|opening|product)\/[\w-]+\.(woff2|webp)$/.test(path)
    ? "public, max-age=86400" : "private, no-store");
  // Enable only after approved domain/TLS verification; no inherited subdomain policy.
  if (process.env.ONESA_HSTS_ENABLED === "true" && request.nextUrl.protocol === "https:") {
    response.headers.set("Strict-Transport-Security", "max-age=31536000");
  }
  return response;
}
export const config = {matcher:["/((?!api|_next/static|_next/image|favicon.ico).*)"]};
