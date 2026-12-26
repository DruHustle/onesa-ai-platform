import { DraftNavigationProvider } from "../components/draft-navigation";
import { CompanyFooter } from "../components/company-footer";
import type { Metadata } from "next";
import {company} from "../lib/company";
import "./globals.css";
import { cookies, headers } from "next/headers";
import { LocaleProvider, type Locale } from "../lib/i18n";
import { OnesaIdentityProvider } from "../components/onesa-sign-in";
import { guestProofKey } from "../lib/server/guest-proof";
import { loadIdentityMethod } from "../lib/server/identity-method";
export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: { default: "Chat | Onesa AI", template: "%s | Onesa AI" },
  robots: { index: false, follow: false },
  description:
    "Onesa AI: ask anything, answer from your own documents and turn plans into action, in one private workspace.",
  icons: {
    icon: [{url: "/brand/icons/v1/onesa-ai.svg", type: "image/svg+xml", sizes: "any"}],
    shortcut: "/favicon.ico",
    apple: [{url: "/brand/icons/v1/onesa-ai-180.png", type: "image/png", sizes: "180x180"}],
  },
};
export default async function Layout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const configured = process.env.ONESA_UI_LOCALE || "en";
  if (configured !== "en" && configured !== "de") {
    throw new Error(
      "ONESA_UI_LOCALE must name an available interface catalog: en or de",
    );
  }
  const [preferences, incoming] = await Promise.all([cookies(), headers()]);
  const host = incoming.get("host") ?? "";
  const publicPlatform = host === "platform.onesa.eu" || process.env.ONESA_PUBLIC_ORIGIN === "https://platform.onesa.eu";
  const allowLocal = !publicPlatform && !process.env.VERCEL && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  const overview = incoming.get("x-onesa-product-overview") === "1";
  const identityMethod = overview ? null : await loadIdentityMethod(allowLocal);
  const preference = preferences.get("onesa_ui_locale")?.value;
  const locale: Locale =
    preference === "en" || preference === "de" ? preference : configured;
  return (
    <html lang={locale} data-onesa-product="ai" data-onesa-environment={process.env.VERCEL_ENV === "production" ? "production" : process.env.VERCEL_ENV === "preview" ? "staging" : undefined}>
      <body>
        {/* The typeface is part of the first view on every page; React moves this into the head. */}
        <link rel="preload" href="/fonts/onest-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        {(() => {
          const environment = process.env.VERCEL_ENV === "preview" ? "STAGING" : process.env.NODE_ENV === "development" || process.env.VERCEL_ENV === "development" ? "DEVELOPMENT" : null;
          return environment ? <div className="environment-context" role="region" aria-label="Deployment context">{environment} · Onesa AI</div> : null;
        })()}
        <LocaleProvider initialLocale={locale}>
          {identityMethod ? <OnesaIdentityProvider initialMethod={identityMethod} allowLocal={allowLocal} accountHelp={identityMethod.account_url}
            returning={Boolean(preferences.get("onesa_session")?.value)} guestChat={guestProofKey() !== null}>
            <DraftNavigationProvider>{children}</DraftNavigationProvider>
          </OnesaIdentityProvider> : children}
          <CompanyFooter legalName={company.legalName} />
        </LocaleProvider>
      </body>
    </html>
  );
}
