import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { documentationUrls } from "../lib/documentation";
import OnesaLockup from "../components/onesa-lockup";

export const metadata: Metadata = { title: "Page not found" };

/** Unknown addresses keep people inside the product instead of a bare framework page. */
export default async function NotFound() {
  const preference = (await cookies()).get("onesa_ui_locale")?.value;
  const german = (preference || process.env.ONESA_UI_LOCALE) === "de";
  return (
    <main className="not-found">
      <p className="brand"><OnesaLockup/></p>
      <h1>{german ? "Diese Seite gibt es nicht" : "This page does not exist"}</h1>
      <p>{german
        ? "Die Adresse ist falsch oder die Seite wurde verschoben. Ihre Unterhaltungen und Dokumente sind davon nicht betroffen."
        : "The address may be mistyped, or the page has moved. Your conversations and documents are not affected."}</p>
      <nav aria-label={german ? "Weiter" : "Continue"}>
        <Link href="/">{german ? "Zum Chat" : "Go to Chat"}</Link>
        <Link href="/explore">{german ? "Produktüberblick" : "Product overview"}</Link>
        <a href={documentationUrls.public}>{german ? "Hilfe und Dokumentation" : "Help and documentation"}</a>
      </nav>
    </main>
  );
}
