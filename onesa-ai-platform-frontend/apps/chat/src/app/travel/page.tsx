"use client";
import { useEffect, useRef, useState } from "react";
import {useRecordPage, RecordPageControls, useRecordSelection} from "../../lib/record-page";
import RequireSession from "../../components/require-session";
import { useDraftNavigation } from "../../components/draft-navigation";
import FeatureShell from "../../components/feature-shell";
import { api, type TripOut as Trip } from "../../lib/api";
import { localizeApiMessage } from "../../lib/api-messages";
import { useLocale, useText } from "../../lib/i18n";
type Draft = {
  destination: string;
  duration: string;
  budget: string;
  currency: string;
  preferences: string;
};
const fields = (trip: Trip | null): Draft => ({
  destination: trip?.destination || "",
  duration: String(trip?.duration ?? 3),
  budget: String(trip?.budget ?? 500),
  currency: trip?.currency || "USD",
  preferences: trip?.preferences || "",
});
export default function Travel() {
  const t = useText();
  return (
    <RequireSession destination="/travel" title={t("Plan your next journey", "Ihre nächste Reise planen")}>
      <TravelWorkspace />
    </RequireSession>
  );
}
function TravelWorkspace() {
  const t = useText();
  const { locale } = useLocale();
  const [selectedLocation, setSelectedLocation] = useRecordSelection("trip");
  const loadedLocation = useRef<string | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [detailError, setDetailError] = useState(false);
  const page = useRecordPage<Trip>("/travel/trips");
  const {items: trips, setItems: setTrips} = page;
  const
    [selected, setSelected] = useState<Trip | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => fields(null));
  const [baseline, setBaseline] = useState<Draft>(() => fields(null));
  const pending = useRef(false);
  const loadingTrip = Boolean(selectedLocation && selectedLocation !== selected?.id && !detailError);
  useEffect(() => {
    if (loadedLocation.current === selectedLocation) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const request = selectedLocation
      ? api("GET /travel/trips/{identifier}", {params: {identifier: selectedLocation}, signal})
      : Promise.resolve(null);
    request
      .then(trip => {
        if (signal.aborted) return;
        loadedLocation.current = trip?.id || null;
        setSelected(trip);
        setBaseline(fields(trip));
        setDraft(fields(trip));
        setDetailError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setDetailError(true);
      });
    return () => controller.abort();
  }, [selectedLocation, detailAttempt]);
  const navigate = useDraftNavigation(
    JSON.stringify(draft) !== JSON.stringify(baseline),
    busy || loadingTrip,
    () => setDraft({ ...baseline }),
  );
  function choose(trip: Trip | null) {
    navigate(() => {
      const next = fields(trip);
      setBaseline(next);
      setDraft(next);
      setSelected(trip);
      loadedLocation.current = trip?.id || null;
      setSelectedLocation(trip?.id || null);
      setDetailError(false);
      setError("");
    });
  }
  function change(name: keyof Draft, value: string) {
    setDraft((previous) => ({ ...previous, [name]: value }));
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || loadingTrip || detailError) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const body = {
      destination: draft.destination,
      duration: Number(draft.duration),
      budget: Number(draft.budget),
      currency: draft.currency,
      preferences: draft.preferences,
      ...(selected ? { expected_revision: selected.revision } : {}),
    };
    try {
      const r = selected
        ? await api("PUT /travel/trips/{identifier}", {
            params: { identifier: selected.id },
            body: { ...body, expected_revision: selected.revision },
          })
        : await api("POST /travel/trips", { body });
      const saved = fields(r);
      setBaseline(saved);
      setDraft(saved);
      setSelected(r);
      loadedLocation.current = r.id;
      setSelectedLocation(r.id);
      setTrips((previous) => [
        r,
        ...previous.filter((trip) => trip.id !== r.id),
      ]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function remove() {
    if (!selected || pending.current || !window.confirm(t("Delete this trip?", "Diese Reise löschen?")))
      return;
    navigate(() => {
      void deleteSelected(selected);
    });
  }
  async function deleteSelected(trip: Trip) {
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await api("DELETE /travel/trips/{identifier}", {
        params: { identifier: trip.id },
      });
      setTrips((p) => p.filter((item) => item.id !== trip.id));
      const next = fields(null);
      setBaseline(next);
      setDraft(next);
      setSelected(null);
      loadedLocation.current = null;
      setSelectedLocation(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <FeatureShell title={t("Plan your next journey", "Ihre nächste Reise planen")}>
      <p className="intro">
        {t("Explore ideas, save a plan, and refine it as you go. Suggestions require independent checks before you travel.",
          "Sammeln Sie Ideen, speichern Sie einen Plan und verfeinern Sie ihn unterwegs. Prüfen Sie Vorschläge vor der Reise selbst.")}
      </p>
      {error && (
        <div className="error" role="alert">
          {error} {t("Your entries are kept. Review the result before trying again.", "Ihre Eingaben bleiben erhalten. Prüfen Sie das Ergebnis, bevor Sie es erneut versuchen.")}
        </div>
      )}
      {loadingTrip && <p role="status">{t("Loading saved trip…", "Gespeicherte Reise wird geladen…")}</p>}
      {detailError && <p role="alert">{t("The saved trip is unavailable. Retry or choose another trip.", "Die gespeicherte Reise ist nicht verfügbar. Versuchen Sie es erneut oder wählen Sie eine andere Reise.")} <button onClick={() => {setDetailError(false); setDetailAttempt(value => value + 1);}}>{t("Retry saved trip", "Reise erneut laden")}</button></p>}
      <div className="travel-grid">
        <nav className="trip-list" aria-label={t("Saved trips", "Gespeicherte Reisen")}>
          <button disabled={busy || loadingTrip} onClick={() => choose(null)}>
            {t("＋ New trip", "＋ Neue Reise")}
          </button>
          <RecordPageControls page={page} />
          {trips.map((trip) => (
            <button
              disabled={busy || loadingTrip}
              className="trip-link"
              aria-current={selected?.id === trip.id ? "true" : undefined}
              key={trip.id}
              onClick={() => choose(trip)}
            >
              {trip.destination} · {t(`${trip.duration} days`, `${trip.duration} Tage`)}
            </button>
          ))}
        </nav>
        <div>
          <form className="feature-card" onSubmit={save} aria-busy={busy}>
            <fieldset disabled={busy || loadingTrip || Boolean(detailError)} className="travel-fields">
              <label>
                {t("Destination", "Reiseziel")}
                <input
                  name="destination"
                  required
                  maxLength={200}
                  value={draft.destination}
                  onChange={(event) =>
                    change("destination", event.target.value)
                  }
                />
              </label>
              <div className="form-row">
                <label>
                  {t("Days", "Tage")}
                  <input
                    name="duration"
                    type="number"
                    min={1}
                    max={14}
                    required
                    value={draft.duration}
                    onChange={(event) => change("duration", event.target.value)}
                  />
                </label>
                <label>
                  {t("Total budget", "Gesamtbudget")}
                  <input
                    name="budget"
                    type="number"
                    min={1}
                    max={100000000}
                    required
                    value={draft.budget}
                    onChange={(event) => change("budget", event.target.value)}
                  />
                </label>
                <label>
                  {t("Currency", "Währung")}
                  <input
                    name="currency"
                    pattern="[A-Z]{3}"
                    maxLength={3}
                    required
                    value={draft.currency}
                    onChange={(event) => change("currency", event.target.value)}
                  />
                </label>
              </div>
              <label>
                {t("Interests and preferences", "Interessen und Wünsche")}
                <textarea
                  name="preferences"
                  maxLength={4000}
                  value={draft.preferences}
                  onChange={(event) =>
                    change("preferences", event.target.value)
                  }
                  placeholder={t("Nature, museums, a relaxed pace…", "Natur, Museen, ein entspanntes Tempo…")}
                />
              </label>
              <button className="send" disabled={busy}>
                {busy ? t("Planning…", "Wird geplant…") : selected ? t("Revise plan", "Plan überarbeiten") : t("Create plan", "Plan erstellen")}
              </button>
            </fieldset>
          </form>
          {selected && selected.id === selectedLocation && (
            <section className="trip-plan">
              <div className="notice">
                {localizeApiMessage(selected.notice, locale)}{" "}
                {selected.itinerary.backend === "mock" &&
                  t("This is a mock itinerary.", "Dies ist ein simulierter Reiseplan.")}
              </div>
              <h2>
                {selected.destination} · {t("revision", "Version")} {selected.revision}
              </h2>
              {selected.itinerary.days.map((day) => (
                <article className="feature-card" key={day.day}>
                  <p className="eyebrow">{t("DAY", "TAG")} {day.day}</p>
                  {day.activities.map((activity, i) => (
                    <div key={i}>
                      <h3>{activity.title}</h3>
                      <p>{activity.notes}</p>
                    </div>
                  ))}
                </article>
              ))}
              <h3>{t("Planning assumptions", "Annahmen der Planung")}</h3>
              <ul>
                {selected.itinerary.assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
              <button className="danger" onClick={remove} disabled={busy}>
                {t("Delete trip", "Reise löschen")}
              </button>
            </section>
          )}
        </div>
      </div>
    </FeatureShell>
  );
}
