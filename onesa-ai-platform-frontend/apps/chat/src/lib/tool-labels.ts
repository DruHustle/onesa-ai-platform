/** Shared wording for registered tools and run states on Agents, Plugins and Work. */
export type Text = (en: string, de: string) => string;

const germanToolNames: Record<string, string> = {
  text_stats: "Textstatistik",
  arithmetic: "Rechnen",
  knowledge_search: "Wissenssuche",
};

const titleCase = (name: string) => name.replaceAll("_", " ").replace(/\b\w/g, c => c.toUpperCase());

/** A tool's display name; `english` marks names that stay English in German. */
export function toolName(name: string, t: Text): { text: string; english: boolean } {
  const german = germanToolNames[name];
  // t() returns its second argument on German pages, so this is true only there.
  return { text: t(titleCase(name), german ?? titleCase(name)), english: !german && t("en", "de") === "de" };
}

export function toolEffect(effect: string, t: Text): string {
  if (effect === "local computation") return t("local computation", "lokale Berechnung");
  if (effect === "read-only owned evidence") return t("read-only owned evidence", "nur Lesen eigener Belege");
  return effect;
}

export function runStatus(status: string, t: Text): string {
  const states: Record<string, string> = {
    completed: t("completed", "abgeschlossen"),
    failed: t("failed", "fehlgeschlagen"),
    running: t("running", "läuft"),
    pending: t("pending", "ausstehend"),
    cancelled: t("cancelled", "abgebrochen"),
  };
  return states[status] ?? status;
}
