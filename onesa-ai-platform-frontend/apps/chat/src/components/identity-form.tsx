"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import OnesaSignIn, { IdentityEntryStatus, useOnesaIdentity } from "./onesa-sign-in";
import { call } from "../lib/api";
import { useText } from "../lib/i18n";

export default function IdentityForm({ invitation = false }: { invitation?: boolean }) {
  const method = useOnesaIdentity();
  const t = useText();
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const currentToken = useRef("");
  const revision = useRef(0);
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    const consume = () => {
      if (window.location.hash) {
        currentToken.current = new URLSearchParams(window.location.hash.slice(1)).get("token") || "";
        // Preserve the query and router history state; never persist the link token.
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        revision.current++;
        pending.current?.abort();
        pending.current = null;
      }
      const observed = revision.current;
      // The ref survives Strict Mode's effect replay after the fragment is stripped.
      void Promise.resolve().then(() => {
        if (active && observed === revision.current) {
          setToken(currentToken.current); setMessage(""); setBusy(false);
        }
      });
    };
    consume();
    window.addEventListener("hashchange", consume);
    window.addEventListener("popstate", consume);
    return () => {
      active = false; mounted.current = false;
      pending.current?.abort(); pending.current = null;
      window.removeEventListener("hashchange", consume);
      window.removeEventListener("popstate", consume);
    };
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!method || method.pending || method.enabled || method.unavailable || pending.current) return;
    const request = new AbortController(), observed = revision.current, submittedToken = currentToken.current;
    pending.current = request; setBusy(true); setMessage("");
    const isCurrent = () => mounted.current && revision.current === observed && pending.current === request;
    const form = new FormData(event.currentTarget);
    try {
      if (invitation) {
        await call("/auth/register", "POST", { email: form.get("email"), password: form.get("password"), display_name: form.get("name"), invitation_token: submittedToken }, request.signal);
        if (isCurrent()) window.location.assign("/");
      } else if (submittedToken) {
        await call("/auth/recovery/complete", "POST", { token: submittedToken, new_password: form.get("password") }, request.signal);
        if (isCurrent()) {
          currentToken.current = ""; setToken(""); setMessage(t("Password changed. Your old sessions have been revoked. Sign in with your new password.", "Passwort geändert. Ihre bisherigen Sitzungen wurden beendet. Melden Sie sich mit Ihrem neuen Passwort an."));
        }
      } else {
        await call("/auth/recovery/request", "POST", { email: form.get("email") }, request.signal);
        if (isCurrent()) setMessage(t("If this account is eligible, a recovery message has been queued. This does not confirm delivery.", "Wenn dieses Konto berechtigt ist, wurde eine Wiederherstellungsnachricht eingeplant. Das bestätigt nicht die Zustellung."));
      }
    } catch (error) { if (isCurrent()) setMessage(error instanceof Error ? error.message : t("Request failed", "Die Anfrage ist fehlgeschlagen")); }
    finally { if (isCurrent()) { pending.current = null; setBusy(false); } }
  }
  if (!method || method.unavailable || method.enabled) return <main className="auth-shell"><section className="auth-card">
    <h1>{invitation ? t("Your account", "Ihr Konto") : t("Reset your password", "Passwort zurücksetzen")}</h1>
    {method?.enabled && !method.unavailable
      ? <><p>{t("Use your Onesa account to manage your credentials and recover access.", "Verwalten Sie Ihre Zugangsdaten und stellen Sie den Zugriff über Ihr Onesa-Konto wieder her.")}</p><OnesaSignIn method={method} next="/settings" /></>
      : <IdentityEntryStatus method={method}/>}
  </section></main>;
  return <main className="auth-shell"><section className="auth-card"><h1>{invitation ? t("Accept invitation", "Einladung annehmen") : t("Account recovery", "Konto wiederherstellen")}</h1>
    {invitation && !token ? <p role="alert">{t("Open your private invitation link. An invitation is required.", "Öffnen Sie Ihren privaten Einladungslink. Eine Einladung ist erforderlich.")}</p> : <form onSubmit={submit}>
      {(invitation || !token) && <label>{t("Email", "E-Mail")}<input type="email" name="email" autoComplete="email" required /></label>}
      {invitation && <label>{t("Display name", "Anzeigename")}<input name="name" maxLength={80} required /></label>}
      {(invitation || token) && <label>{t("New password", "Neues Passwort")}<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label>}
      <button disabled={busy || method.pending}>{busy ? t("Please wait…", "Bitte warten…") : invitation ? t("Create invited account", "Eingeladenes Konto erstellen") : token ? t("Set new password", "Neues Passwort festlegen") : t("Request recovery", "Wiederherstellung anfordern")}</button>
    </form>}
    <p role="status">{message}</p><Link href="/">{t("Back to sign in", "Zurück zur Anmeldung")}</Link></section></main>;
}
