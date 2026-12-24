"use client";
import ApplicationsNav from "./applications-nav";
import ProductionWorkspaceCue from "./production-workspace-cue";
import DocumentationNav from "./documentation-nav";
import IndustrialNav from "./industrial-nav";
import DocumentationHelp from "./documentation-help";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useRef, useState } from "react";
import { LanguageSelect, useLocale, useText } from "../lib/i18n";
import OnesaLockup from "./onesa-lockup";
export default function FeatureShell({
  title,
  children,
  contentLang,
  wide = false,
}: {
  title: string;
  children: React.ReactNode;
  contentLang?: "en" | "de";
  wide?: boolean;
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
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsId = useId();
  const optionsToggle = useRef<HTMLButtonElement | null>(null);
  return (
    <main
      className={wide ? "feature-shell feature-shell-wide" : "feature-shell"}
    >
      <header>
        <div className="feature-brand-row">
          <Link href="/" className="brand" aria-label={t("Onesa AI Platform home", "Onesa AI Platform Startseite")}>
            <OnesaLockup/>
          </Link>
          <button
            ref={optionsToggle}
            className="workspace-options-toggle"
            type="button"
            aria-expanded={optionsOpen}
            aria-controls={optionsId}
            onClick={() => setOptionsOpen(open => !open)}
          >
            {t("Workspace options", "Arbeitsbereich-Menü")}
          </button>
        </div>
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
        <div
          id={optionsId}
          className={`workspace-tools${optionsOpen ? " open" : ""}`}
          onKeyDown={event => {
            if (event.key === "Escape" && optionsOpen) {
              event.preventDefault();
              setOptionsOpen(false);
              optionsToggle.current?.focus({ preventScroll: true });
            }
          }}
        >
          <nav className="workspace-resources" aria-label={t("Workspace resources", "Arbeitsbereich-Ressourcen")}>
            <Link
              href="/settings"
              prefetch={false}
              aria-current={pathname === "/settings" ? "page" : undefined}
            >
              {t("Account settings", "Kontoeinstellungen")}
            </Link>
            <DocumentationNav />
          </nav>
          <ApplicationsNav />
          <LanguageSelect />
        </div>
      </header>
      <section lang={contentLang ?? locale}>
        <div className="feature-heading">
          <h1>{title}</h1>
          {helpTopic && <DocumentationHelp topic={helpTopic} />}
        </div>
        <ProductionWorkspaceCue />
        {children}
      </section>
    </main>
  );
}
