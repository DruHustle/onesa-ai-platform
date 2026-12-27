"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, call, serviceUnavailable } from "../../../lib/api";
import OnesaSignIn, { IdentityEntryStatus, ServiceUnreachable, useOnesaIdentity } from "../../../components/onesa-sign-in";
import { AuthShell } from "../../../components/opening";
import { useText } from "../../../lib/i18n";

const userSchema = z.object({ id: z.string().uuid(), email: z.string().email(), display_name: z.string() });
const requestSchema = z.object({
  request_id: z.string().uuid(), app_name: z.literal("Onesa AI"),
  platform: z.enum(["ios", "android"]), expires_at: z.string().datetime({ offset: true }),
  status: z.enum(["pending", "approved", "consumed"]), user: userSchema,
});

function appReturn(value: unknown): string {
  const { redirect_url } = z.object({ redirect_url: z.string().max(1000) }).parse(value);
  const url = new URL(redirect_url);
  if (url.protocol !== "onesaai:" || url.hostname !== "auth" || url.pathname !== "/callback" || url.port || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(key => key !== "state" && key !== "code") ||
      ["code", "state"].some(key => url.searchParams.getAll(key).length !== 1 || !/^[A-Za-z0-9_-]{43,128}$/.test(url.searchParams.get(key) || ""))) throw new Error("Invalid native return destination");
  return url.href;
}

export default function NativeConsent() {
  const method = useOnesaIdentity(), [requestId, setRequestId] = useState("");
  const t = useText();
  const [details, setDetails] = useState<z.infer<typeof requestSchema> | null>(null), [signedOut, setSignedOut] = useState(false);
  const [busy, setBusy] = useState(true), [error, setError] = useState(""), [returnURL, setReturnURL] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [unreachable, setUnreachable] = useState(false), [checks, setChecks] = useState(0);
  const submitting = useRef(false), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search), id = query.get("request") || "";
    if (query.getAll("request").length !== 1 || !z.string().uuid().safeParse(id).success) {
      Promise.resolve().then(() => { setError(document.documentElement.lang === "de" ? "Öffnen Sie die Anmeldung aus der installierten Onesa AI App." : "Open sign-in from the installed Onesa AI app."); setBusy(false); }); return;
    }
    const controller = new AbortController();
    const over = document.documentElement.lang === "de" ? "Diese Anmeldeanfrage ist nicht verfügbar oder abgelaufen. Kehren Sie zur App zurück und beginnen Sie erneut." : "This sign-in request is unavailable or expired. Return to the app and start again.";
    void call(`/auth/native/requests/${id}`, "GET", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
      .then(response => response.json()).then(value => {
        if (controller.signal.aborted) return;
        const next = requestSchema.safeParse(value);
        setUnreachable(false);
        if (!next.success || next.data.request_id !== id || Date.parse(next.data.expires_at) <= Date.now()) { setError(over); return; }
        setRequestId(id); setDetails(next.data);
        // The retry button is gone now; move on to the request that opened.
        if (checks) heading.current?.focus();
      }).catch(reason => {
        if (controller.signal.aborted) return;
        // Nothing is known about the request yet, so the same one is checked again.
        const temporary = serviceUnavailable(reason);
        setUnreachable(temporary);
        if (temporary) return;
        if (reason instanceof ApiError && reason.status === 401) { setRequestId(id); setSignedOut(true); }
        else setError(over);
      }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [checks]);

  async function approve() {
    if (submitting.current || !details || details.status !== "pending" || Date.parse(details.expires_at) <= Date.now()) return;
    submitting.current = true; setAttempted(true); setBusy(true); setError("");
    try {
      const response = await call(`/auth/native/requests/${requestId}/approve`, "POST", {}, AbortSignal.timeout(10000));
      const destination = appReturn(await response.json());
      setReturnURL(destination);
      // Only the validated one-use code, never a session/access token, leaves
      // this browser. The native app must still prove its PKCE verifier.
      window.location.assign(destination);
    } catch {
      // An uncertain approval is never automatically replayed.
      setError(t("Approval could not be confirmed. Return to the app and start a new sign-in request.", "Die Freigabe konnte nicht bestätigt werden. Kehren Sie zur App zurück und starten Sie eine neue Anmeldeanfrage."));
    } finally { setBusy(false); }
  }

  return <AuthShell>
    <h1 ref={heading} tabIndex={-1}>{t("Connect Onesa AI", "Onesa AI verbinden")}</h1>
    {unreachable ? <ServiceUnreachable checking={busy} onRetry={() => { setBusy(true); setChecks(previous => previous + 1); }} />
      : busy && <p role="status">{t("Checking your sign-in request…", "Ihre Anmeldeanfrage wird geprüft…")}</p>}
    {error && <p role="alert">{error}</p>}
    {signedOut && requestId && (method?.enabled && !method.unavailable ? <OnesaSignIn method={method} next={`/auth/native?request=${requestId}`} /> : <IdentityEntryStatus method={method} />)}
    {details && !returnURL && <>
      <p>{t(`Sign in to the ${details.platform === "ios" ? "iPhone or iPad" : "Android"} app as `, `Melden Sie sich in der ${details.platform === "ios" ? "iPhone- oder iPad" : "Android"}-App an als `)}<strong>{details.user.email}</strong>.</p>
      <p>{t("The app can access your own conversations, documents, agent tasks and travel plans. Your existing Onesa permissions still apply.", "Die App kann auf Ihre eigenen Gespräche, Dokumente, Agentenaufgaben und Reisepläne zugreifen. Ihre bestehenden Onesa-Berechtigungen gelten weiter.")}</p>
      <p>{t("Continue only if you started this request in your installed app. You can close this page to cancel.", "Fahren Sie nur fort, wenn Sie diese Anfrage in Ihrer installierten App gestartet haben. Schließen Sie diese Seite, um abzubrechen.")}</p>
      <button type="button" className="send" disabled={busy || attempted || details.status !== "pending"} onClick={() => void approve()}>{t("Approve and return to app", "Freigeben und zur App zurückkehren")}</button>
    </>}
    {returnURL && <p><a href={returnURL}>{t("Return to Onesa AI", "Zurück zu Onesa AI")}</a></p>}
    <p><a href="/">{t("Return to web workspace", "Zurück zum Web-Arbeitsbereich")}</a></p>
  </AuthShell>;
}
