"use client";
import { useRef, useState } from "react";
import {api, type EvidenceBundle, type ImportPreview, type InvestigationOut} from "../lib/api";
import {useText} from "../lib/i18n";

export default function IndustrialImport({locked, accept}: {
  locked: boolean; accept: (value: InvestigationOut) => void;
}) {
  const t = useText();
  const [bundle, setBundle] = useState<EvidenceBundle | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const identity = useRef<string | null>(null), pending = useRef(false);
  async function load(file?: File) {
    setBundle(null); setPreview(null); setError(""); identity.current = null;
    if (!file) return;
    if (file.size > 512 * 1024) { setError(t("Use a JSON bundle of at most 512 KiB.", "Verwenden Sie ein JSON-Paket mit höchstens 512 KiB.")); return; }
    pending.current = true; setBusy(true);
    try { setBundle(JSON.parse(await file.text())); }
    catch { setError(t("Provide a UTF-8 JSON evidence bundle.", "Verwenden Sie ein UTF-8-JSON-Belegpaket.")); }
    finally { pending.current = false; setBusy(false); }
  }
  async function validate() {
    if (!bundle || pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { setPreview(await api("POST /industrial/imports/preview", {body: bundle, signal: AbortSignal.timeout(10000)})); }
    catch { setError(t("Validation failed. Check the version, synthetic classification, asset, UTC timestamps, IANA timezone, units, IDs and reference hashes. No source was saved.", "Die Prüfung ist fehlgeschlagen. Prüfen Sie Version, synthetische Einstufung, Anlage, UTC-Zeitstempel, IANA-Zeitzone, Einheiten, IDs und Referenz-Hashes. Es wurde keine Quelle gespeichert.")); }
    finally { pending.current = false; setBusy(false); }
  }
  async function save() {
    if (!bundle || !preview || pending.current) return;
    pending.current = true; setBusy(true); setError(""); identity.current ||= crypto.randomUUID();
    try {
      accept(await api("POST /industrial/investigations", {body: {
        id: identity.current, scenario: "reference", asset_id: bundle.asset.id, start: bundle.window.start,
        end: bundle.window.end, source: bundle,
      }, signal: AbortSignal.timeout(15000)}));
    } catch { setError(t("Import could not be confirmed. Your validated source is kept here; retry with the same identity or check saved investigations.", "Der Import konnte nicht bestätigt werden. Ihre geprüfte Quelle bleibt hier; versuchen Sie es mit derselben Kennung erneut oder prüfen Sie die gespeicherten Untersuchungen.")); }
    finally { pending.current = false; setBusy(false); }
  }
  return <section className="feature-card" aria-labelledby="industrial-import-title" aria-busy={busy}>
    <h2 id="industrial-import-title">{t("Import synthetic evidence", "Synthetische Belege importieren")}</h2>
    <p>{t("Read-only JSON adapter v1 · synthetic inputs only. Customer processing requires separate approval. This file adapter has no live machine connection.",
      "Schreibgeschützter JSON-Adapter v1 · nur synthetische Eingaben. Die Verarbeitung von Kundendaten braucht eine gesonderte Freigabe. Dieser Dateiadapter hat keine Live-Verbindung zu Maschinen.")}</p>
    <label>{t("Versioned evidence bundle (.json, up to 512 KiB)", "Versioniertes Belegpaket (.json, bis 512 KiB)")}
      <input type="file" accept=".json,application/json" disabled={locked || busy}
        onChange={event => void load(event.target.files?.[0])} />
    </label>
    {error && <p role="alert">{error}</p>}
    <button disabled={locked || busy || !bundle} onClick={validate}>{t("Validate and preview import", "Import prüfen und Vorschau anzeigen")}</button>
    {preview && bundle && <div>
      <p>{bundle.asset.name} · {bundle.asset.metadata_version} · {bundle.source_timezone}</p>
      <p>{bundle.window.start} → {bundle.window.end}</p>
      <p>{t("Known downtime:", "Bekannte Stillstandszeit:")} {String(preview.facts.known_downtime_seconds)} {t("seconds", "Sekunden")} · {t("completeness:", "Vollständigkeit:")} {preview.facts.downtime_complete ? t("complete in supplied events", "vollständig in den gelieferten Ereignissen") : t("lower bound", "Untergrenze")}. {t("Cause not established.", "Ursache nicht festgestellt.")}</p>
      <p>{t("Missing evidence:", "Fehlende Belege:")} {Array.isArray(preview.coverage.missing) ? preview.coverage.missing.join(", ") || t("none identified by structural checks", "keine bei der Strukturprüfung gefunden") : t("review required", "Prüfung erforderlich")}.</p>
      <p>{t("Validated source hash:", "Hash der geprüften Quelle:")} <code style={{overflowWrap: "anywhere"}}>{preview.source_sha256}</code></p>
      <button disabled={locked || busy} onClick={save}>{t("Save imported investigation", "Importierte Untersuchung speichern")}</button>
    </div>}
  </section>;
}

export function IndustrialFactsTool({investigation, locked}: {investigation: InvestigationOut; locked: boolean}) {
  const t = useText();
  const [allowed, setAllowed] = useState(false), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  async function read() {
    if (!allowed || pending.current) return;
    pending.current = true; setBusy(true); setNotice("");
    try {
      const result = await api("POST /agents/runs", {body: {
        goal: "Read the selected investigation's saved deterministic facts",
        allowed_tools: ["industrial_facts"], steps: [{tool: "industrial_facts", arguments: {
          investigation_id: investigation.id, snapshot_sha256: investigation.payload.snapshot_sha256,
        }}],
      }, signal: AbortSignal.timeout(15000)});
      const step = result.steps[0];
      setNotice(step?.status === "completed"
        ? t("The read-only tool returned the permitted saved facts for this exact evidence hash. Its result is in your tool-run history. No diagnosis or equipment action was performed.",
          "Das Lesewerkzeug hat die freigegebenen gespeicherten Fakten für genau diesen Beleg-Hash geliefert. Das Ergebnis steht in Ihrem Werkzeugverlauf. Es gab keine Diagnose und keine Aktion an Anlagen.")
        : t("The source could not be read. Reopen it and verify access before retrying.", "Die Quelle konnte nicht gelesen werden. Öffnen Sie sie erneut und prüfen Sie den Zugriff, bevor Sie es wieder versuchen."));
    } catch { setNotice(t("The read could not be confirmed. Check tool-run history before retrying.", "Das Lesen konnte nicht bestätigt werden. Prüfen Sie den Werkzeugverlauf, bevor Sie es erneut versuchen.")); }
    finally {pending.current = false; setBusy(false);}
  }
  return <fieldset disabled={locked || busy}>
    <legend>{t("Read saved facts through a registered tool", "Gespeicherte Fakten über ein registriertes Werkzeug lesen")}</legend>
    <label><input type="checkbox" checked={allowed} onChange={event => setAllowed(event.target.checked)} />{t("Allow read-only access to this investigation for this run", "Lesezugriff auf diese Untersuchung für diesen Lauf erlauben")}</label>
    <button disabled={!allowed || locked || busy} onClick={read}>{t("Read saved investigation facts", "Gespeicherte Fakten der Untersuchung lesen")}</button>
    {notice && <p role="status">{notice}</p>}
  </fieldset>;
}
