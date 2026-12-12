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
      {t("Help and documentation ↗", "Hilfe und Dokumentation ↗")}
    </a>
  );
}
