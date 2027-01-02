"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { accountInitials } from "../lib/account-initials";
import { LanguageSelect, useLocale, useText } from "../lib/i18n";
import ApplicationsNav from "./applications-nav";
import DocumentationNav from "./documentation-nav";
import { useOnesaIdentity } from "./onesa-sign-in";

export type Account = { display_name?: string; identity_mode?: string; administrator?: boolean };

/** Who is signed in, for the page header. Null until the session has been checked. */
export const AccountContext = createContext<Account | null>(null);

/** Whether the menu is open, for a page that replaces its header once the session has been checked. */
export const AccountMenuOpen = createContext<[boolean, (open: boolean) => void]>([false, () => {}]);

/**
 * One button for everything around the account: settings, language, documentation, other
 * applications, administration and signing out. A disclosure, because it holds links and a form control.
 */
export default function AccountMenu({ account, busy = false, onSignOut }: {
  account: Account | null;
  busy?: boolean;
  onSignOut: () => void;
}) {
  const { copy } = useLocale();
  const t = useText();
  const pathname = usePathname();
  const accountUrl = useOnesaIdentity()?.account_url;
  const name = account?.display_name;
  const [openBefore, reportOpen] = useContext(AccountMenuOpen);
  const [open, setOpenHere] = useState(openBefore);
  // Reported with the key or click itself: the page may replace this header in the very next drawing.
  const setOpen = useCallback((next: boolean) => {
    setOpenHere(next);
    reportOpen(next);
  }, [reportOpen]);
  const menu = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  const panelId = useId(), administrationId = useId();
  useEffect(() => {
    if (!open) return;
    const leave = (event: Event) => {
      // A replaced menu hears the first focus after it once more; it has nothing to close then.
      if (menu.current && !menu.current.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation(); // The phone drawer around the menu stays open.
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", leave);
    document.addEventListener("focusin", leave);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", leave);
      document.removeEventListener("focusin", leave);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, setOpen]);
  const label = t("Account menu", "Kontomenü");
  return (
    <div ref={menu} className="account-menu">
      <button
        ref={button}
        type="button"
        autoFocus={openBefore} // Only counts at the start: this button took over an open menu.
        className="account-menu-button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={name ? `${label}: ${name}` : label}
        title={name}
        onClick={() => setOpen(!open)}
      >
        <span className="account-avatar" aria-hidden="true">
          {name ? accountInitials(name)
            : <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" focusable="false"><circle cx="12" cy="8" r="4" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0z" /></svg>}
        </span>
        <span className="account-display-name">{name}</span>
      </button>
      <div
        id={panelId}
        className="account-menu-panel"
        hidden={!open}
        onClickCapture={event => {
          // Opening the applications can move the rows, so the rest of a double click chooses nothing.
          if (event.detail < 2) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={event => {
          if (!(event.target as Element).closest("a, button")) return;
          setOpen(false);
          button.current?.focus();
        }}
      >
        <div>
          <Link href="/settings" prefetch={false} aria-current={pathname === "/settings" ? "page" : undefined}>
            {t("Settings", "Einstellungen")}
          </Link>
          <LanguageSelect short />
        </div>
        <div>
          <DocumentationNav />
          <ApplicationsNav />
        </div>
        {account?.administrator && accountUrl && (
          <div role="group" aria-labelledby={administrationId}>
            <p id={administrationId}>{t("Administration", "Verwaltung")}</p>
            <a href={accountUrl + "?tab=access"}>{t("Manage applications", "Anwendungen verwalten")}</a>
            <a href={new URL("/admin?product=ai", accountUrl).toString()}>{t("Manage administrators", "Administratoren verwalten")}</a>
          </div>
        )}
        {account && (
          <div>
            <button type="button" disabled={busy} onClick={onSignOut}>
              {account.identity_mode === "onesa" ? t("Sign out of Onesa", "Von Onesa abmelden") : copy.signOut}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
