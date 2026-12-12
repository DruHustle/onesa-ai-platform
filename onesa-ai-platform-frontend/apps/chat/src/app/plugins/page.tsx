"use client";

import {useEffect, useState} from "react";
import Link from "next/link";
import FeatureShell from "../../components/feature-shell";
import RequireSession from "../../components/require-session";
import {call} from "../../lib/api";
import {useText} from "../../lib/i18n";
import {toolEffect, toolName, type Text} from "../../lib/tool-labels";

type Tool = {
  name: string;
  schema: {properties?: Record<string, unknown>; required?: string[]};
  effect: "local computation" | "read-only owned evidence";
};
const family = (name: string, t: Text) => {
  if (["text_stats", "arithmetic"].includes(name)) return t("Utilities", "Hilfsmittel");
  if (name === "knowledge_search") return t("Your Knowledge", "Ihr Wissen");
  if (name.startsWith("industrial_")) return "Industrial";
  if (name.startsWith("cybersecurity_")) return "Cybersecurity";
  return t("Approved tools", "Freigegebene Werkzeuge");
};

export default function Plugins() {
  const t = useText();
  return (
    <RequireSession title={t("Plugins", "Plugins")} destination="/plugins">
      <PluginDirectory />
    </RequireSession>
  );
}

function PluginDirectory() {
  const t = useText();
  const [tools, setTools] = useState<Tool[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    call("/agents/tools", "GET", undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      .then(response => response.json())
      .then((data: {items: Tool[]}) => {
        if (!controller.signal.aborted) setTools(data.items);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reload]);
  const groups = [...new Set(tools.map(tool => family(tool.name, t)))];
  return (
    <FeatureShell title="Plugins" wide>
      <p className="intro">
        {t("Tools are the building blocks of Onesa Work. The catalog is served by the authenticated backend and only lists registered, available tools. Selecting a plugin here does not grant it access: you approve each tool separately for every Work run.",
          "Werkzeuge sind die Bausteine von Onesa Work. Der Katalog kommt vom angemeldeten Backend und zeigt nur registrierte, verfügbare Werkzeuge. Die Auswahl hier gewährt keinen Zugriff: Sie geben jedes Werkzeug für jeden Lauf in Work einzeln frei.")}
      </p>
      {error && <p className="error" role="alert">{t("Unable to load the installed plugin catalog.", "Der Plugin-Katalog konnte nicht geladen werden.")} <button type="button" onClick={() => {
        setError(false); setLoading(true); setReload(value => value + 1);
      }}>{t("Retry", "Erneut versuchen")}</button></p>}
      {loading && <p role="status">{t("Checking available plugins…", "Verfügbare Plugins werden geprüft…")}</p>}
      {groups.map(group => (
        <section key={group} aria-label={group} className="feature-card">
          <h2>{group}</h2>
          <div className="suggestions">
            {tools.filter(tool => family(tool.name, t) === group).map(tool => (
              <article key={tool.name} className="feature-card" style={{flex: "1 1 230px"}}>
                <h3 lang={toolName(tool.name, t).english ? "en" : undefined}>{toolName(tool.name, t).text}</h3>
                <p>{tool.effect === "local computation"
                  ? t("Runs a bounded calculation inside Onesa.", "Führt eine begrenzte Berechnung in Onesa aus.")
                  : t("Reads resources that your signed-in account is permitted to access.", "Liest Ressourcen, auf die Ihr angemeldetes Konto zugreifen darf.")}</p>
                <p className="caption">{t("Inputs:", "Eingaben:")} <span lang="en">{Object.keys(tool.schema.properties || {}).join(", ")}</span>{Object.keys(tool.schema.properties || {}).length ? "" : t("None", "Keine")}</p>
                <p className="caption">{t("Permission:", "Berechtigung:")} {toolEffect(tool.effect, t)} · {t("Enabled on this server", "Auf diesem Server aktiviert")}</p>
                <Link href="/work">{t("Use in Work", "In Work verwenden")}</Link>
              </article>
            ))}
          </div>
        </section>
      ))}
      {!loading && !error && !tools.length && <p>{t("There are no registered tools for this account.", "Für dieses Konto sind keine Werkzeuge registriert.")}</p>}
      <section className="feature-card" aria-label={t("External plugins", "Externe Plugins")}>
        <h2>{t("External app connections", "Verbindungen zu externen Apps")}</h2>
        <p>
          {t("Third-party services require a reviewed connector, authenticated authorization, scoped access, revocation, and an approval step for consequential changes. No arbitrary remote plugin endpoint is accepted from a model response or a browser form.",
            "Dienste von Drittanbietern brauchen einen geprüften Connector, eine angemeldete Autorisierung, begrenzten Zugriff, Widerruf und eine Freigabe für folgenreiche Änderungen. Beliebige externe Plugin-Endpunkte aus einer Modellantwort oder einem Browserformular werden nicht angenommen.")}
        </p>
        <p className="caption">
          {t("External account connection and plugin installation are not enabled in this release. Onesa-owned Knowledge and approved local tools are available now.",
            "Externe Kontoverbindungen und Plugin-Installationen sind in dieser Version nicht aktiviert. Onesa-eigenes Wissen und freigegebene lokale Werkzeuge sind bereits verfügbar.")}
        </p>
      </section>
    </FeatureShell>
  );
}
