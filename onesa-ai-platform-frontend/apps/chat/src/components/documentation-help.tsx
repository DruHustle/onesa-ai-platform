"use client";
import { documentationRoutes, documentationUrls } from "../lib/documentation";
import { useText } from "../lib/i18n";
export default function DocumentationHelp({
  topic,
}: {
  topic: keyof typeof documentationRoutes;
}) {
  const t = useText();
  return (
    <a
      className="documentation-help"
      href={documentationUrls.public + documentationRoutes[topic]}
      title={t("Open the relevant Onesa documentation", "Passende Onesa-Dokumentation öffnen")}
    >
      {t("Help and documentation", "Hilfe und Dokumentation")}
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M2 10l8-8M4 2h6v6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </a>
  );
}
