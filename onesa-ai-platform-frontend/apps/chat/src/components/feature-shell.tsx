"use client";
import AccountMenu, { AccountContext, type Account } from "./account-menu";
import { useDraftNavigation } from "./draft-navigation";
import IndustrialNav from "./industrial-nav";
import DocumentationHelp from "./documentation-help";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { forgetGuestChat } from "../lib/guest-chat";
import { useLocale, useText } from "../lib/i18n";
import { endSession } from "../lib/sign-out";
import OnesaLockup from "./onesa-lockup";

/** What had the keyboard in the header, for a page that replaces its header once the session has been checked. */
export const HeaderFocus = createContext<RefObject<Element | null> | null>(null);

export default function FeatureShell({
  title,
  children,
  contentLang,
  wide = false,
  account,
}: {
  title: string;
  children: React.ReactNode;
  contentLang?: "en" | "de";
  wide?: boolean;
  /** Fresher details than the session check had, after the person changed them on this page. */
  account?: Account | null;
}) {
  const { copy, locale } = useLocale();
  const t = useText();
  const pathname = usePathname();
  // Help follows the page, not its (translated) title.
  const helpTopic = pathname.startsWith("/knowledge")
    ? "knowledge"
    : pathname.startsWith("/travel")
      ? "travel"
      : pathname.startsWith("/agents") || pathname.startsWith("/work") || pathname.startsWith("/plugins")
        ? "agents"
        : null;
  const sessionAccount = useContext(AccountContext);
  const header = useRef<HTMLElement>(null), focusBefore = useContext(HeaderFocus);
  useLayoutEffect(() => {
    const shown = header.current, before = focusBefore?.current;
    if (!shown || !focusBefore) return;
    // This header took over from another one: the same link or button keeps the keyboard.
    if (before) [...shown.querySelectorAll<HTMLElement>(".brand, nav a, .account-menu-button")]
      .find(control => control.className === before.className && control.getAttribute("href") === before.getAttribute("href"))
      ?.focus();
    return () => {
      if (!shown.contains(document.activeElement)) return;
      focusBefore.current = document.activeElement;
      queueMicrotask(() => { focusBefore.current = null; }); // Only for a header drawn in the same step.
    };
  }, [focusBefore]);
  const askAboutDrafts = useDraftNavigation(false, false, () => {});
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  async function signOut() {
    setSigningOut(true);
    setSignOutError("");
    try {
      const { redirect, notice } = await endSession();
      forgetGuestChat();
      window.location.replace(redirect?.href ?? (notice ? "/?identity=signed_out_here" : "/"));
    } catch (reason) {
      setSignOutError((reason as Error).message);
      setSigningOut(false);
    }
  }
  return (
    <main
      className={wide ? "feature-shell feature-shell-wide" : "feature-shell"}
    >
      <header ref={header}>
        <Link href="/" className="brand" aria-label={t("Onesa AI home", "Onesa AI Startseite")}>
          <OnesaLockup/>
        </Link>
        <nav aria-label={t("AI workspace", "KI-Arbeitsbereich")}>
          <Link href="/" aria-current={pathname === "/" ? "page" : undefined}>
            {copy.chat}
          </Link>
          <Link href="/work" aria-current={pathname === "/work" ? "page" : undefined}>
            {t("Work", "Arbeiten")}
          </Link>
          <Link href="/plugins" aria-current={pathname === "/plugins" ? "page" : undefined}>
            Plugins
          </Link>
          <Link
            href="/knowledge"
            aria-current={pathname === "/knowledge" ? "page" : undefined}
          >
            {copy.knowledge}
          </Link>
          <Link
            href="/agents"
            aria-current={pathname === "/agents" ? "page" : undefined}
          >
            {copy.agents}
          </Link>
          <Link
            href="/travel"
            aria-current={pathname === "/travel" ? "page" : undefined}
          >
            {copy.travel}
          </Link>
          <IndustrialNav />
        </nav>
        <AccountMenu account={account ?? sessionAccount} busy={signingOut} onSignOut={() => askAboutDrafts(() => void signOut())} />
      </header>
      <section lang={contentLang ?? locale}>
        <div className="feature-heading">
          <h1>{title}</h1>
          {helpTopic && <DocumentationHelp topic={helpTopic} />}
        </div>
        {signOutError && <p className="error" role="alert">{signOutError}</p>}
        {children}
      </section>
    </main>
  );
}
