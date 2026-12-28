"use client";
import registry from "../../../../packages/onesa-design/onesa-applications.json";
import { useText } from "../lib/i18n";

export default function ApplicationsNav() {
  const t = useText();
  return (
    <details className="applications-menu">
      <summary>{t("Onesa applications", "Onesa-Anwendungen")}</summary>
      <nav aria-label={t("Onesa applications", "Onesa-Anwendungen")}>
        {registry.applications.map(application => (
          <a key={application.id} href={application.href}>
            {application.label} <span role="img" aria-label={t("leaves this workspace", "verlässt diesen Arbeitsbereich")}>↗</span>
          </a>
        ))}
      </nav>
    </details>
  );
}
