"use client";
import { useState } from "react";
import {useRecordPage, RecordPageControls} from "../../lib/record-page";
import RequireSession from "../../components/require-session";
import FeatureShell from "../../components/feature-shell";
import { api, type AgentRunOut as Run } from "../../lib/api";
import { useText } from "../../lib/i18n";
import { runStatus } from "../../lib/tool-labels";

export default function Agents() {
  const t = useText();
  return <RequireSession destination="/agents" title={t("Tools you control", "Werkzeuge unter Ihrer Kontrolle")}><AgentsWorkspace /></RequireSession>;
}
function AgentsWorkspace() {
  const t = useText();
  const page = useRecordPage<Run>("/agents/runs", "session", "run history");
  const {items: runs, setItems: setRuns, loading} = page;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [goal, setGoal] = useState("");
  const [permission, setPermission] = useState(false);

  async function run(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !permission || !goal.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await api("POST /agents/runs", {
        body: {
          goal,
          allowed_tools: ["text_stats"],
          steps: [{ tool: "text_stats", arguments: { text: goal } }],
        },
        signal: AbortSignal.timeout(15000),
      });
      setRuns((previous) => [result, ...previous.filter((item) => item.id !== result.id)]);
    } catch {
      setError(t("The run could not be confirmed. Check run history before submitting again; your text has been kept.", "Der Lauf konnte nicht bestätigt werden. Prüfen Sie den Verlauf, bevor Sie erneut senden; Ihr Text bleibt erhalten."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FeatureShell title={t("Tools you control", "Werkzeuge unter Ihrer Kontrolle")}>
      <p className="intro">
        {t("Analyze text with a registered local tool. You choose the input and grant permission for each run. No model inference is needed for text statistics.",
          "Analysieren Sie Text mit einem registrierten lokalen Werkzeug. Sie wählen die Eingabe und erteilen für jeden Lauf die Berechtigung. Für Textstatistiken ist kein KI-Modell nötig.")}
      </p>
      {error && <div className="error" role="alert">{error}</div>}
      <form onSubmit={run} className="feature-card" aria-busy={busy}>
        <label htmlFor="agent-goal">{t("Text to analyze", "Zu analysierender Text")}</label>
        <textarea id="agent-goal" name="goal" required maxLength={4000} value={goal}
          onChange={(event) => setGoal(event.target.value)} />
        <label className="checkbox">
          <input type="checkbox" name="permission" required checked={permission}
            onChange={(event) => setPermission(event.target.checked)} />
          {t("Allow the text-statistics tool for this run", "Textstatistik-Werkzeug für diesen Lauf erlauben")}
        </label>
        <button className="send" disabled={busy || !permission || !goal.trim()}>
          {busy ? t("Running tool…", "Werkzeug läuft…") : t("Run tool", "Werkzeug ausführen")}
        </button>
        <p className="hint">{t("Local computation · Your private execution history", "Lokale Berechnung · Ihr privater Verlauf")}</p>
      </form>
      <section aria-labelledby="run-history-title" aria-busy={loading}>
        <h2 id="run-history-title">{t("Run history", "Verlauf")}</h2>
        <RecordPageControls page={page} subject="run history" />
        {!loading && !page.error && runs.length === 0 && <div className="feature-card"><h3>{t("Your results will appear here", "Hier erscheinen Ihre Ergebnisse")}</h3><p>{t("Enter text and grant permission to see its word and character counts.", "Geben Sie Text ein und erteilen Sie die Berechtigung, um Wort- und Zeichenzahl zu sehen.")}</p></div>}
        {runs.map((run) => (
          <article className="feature-card" key={run.id}>
            <h3>{run.goal}</h3>
            <p>{t("Status:", "Status:")} <span>{runStatus(run.status, t)}</span></p>
            {run.steps.map((step, index) => <div key={index}>
              {step.status === "completed" && step.tool === "text_stats" ? <dl className="tool-results">
                <div><dt>{t("Words", "Wörter")}</dt><dd>{String(step.result.words ?? "—")}</dd></div>
                <div><dt>{t("Characters", "Zeichen")}</dt><dd>{String(step.result.characters ?? "—")}</dd></div>
              </dl> : step.status === "failed" ? <p>{step.error}</p>
                : <pre>{JSON.stringify(step.result, null, 2)}</pre>}
            </div>)}
          </article>
        ))}
      </section>
    </FeatureShell>
  );
}
