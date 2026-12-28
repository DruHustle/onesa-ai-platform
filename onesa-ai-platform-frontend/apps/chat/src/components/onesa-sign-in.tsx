"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ApiError, call } from "../lib/api";
import { useLocale } from "../lib/i18n";
import { parseIdentityMethod, type OnesaMethod } from "../lib/identity-method";

export type { OnesaMethod } from "../lib/identity-method";
type Identity = { id: string; email: string; display_name: string };
const IdentityMethodContext = createContext<OnesaMethod | null>(null);
const ReturningContext = createContext(false);
const GuestChatContext = createContext(false);

export function OnesaIdentityProvider({ initialMethod, allowLocal, accountHelp, returning = false, guestChat = false, children }:
  { initialMethod: OnesaMethod; allowLocal: boolean; accountHelp: string | null; returning?: boolean; guestChat?: boolean; children: React.ReactNode }) {
  const [method, setMethod] = useState<OnesaMethod>({ ...initialMethod, pending: true });
  useEffect(() => {
    const controller = new AbortController();
    call("/auth/onesa/config", "GET", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      .then(response => response.json()).then(value => {
        const verified = parseIdentityMethod(value, allowLocal);
        if (!controller.signal.aborted) setMethod(verified);
      }).catch(reason => {
        if (controller.signal.aborted) return;
        // Older local fixtures may omit the capability endpoint. Hosted clients require a configured identity provider.
        setMethod({ enabled: false, account_url: null, unavailable: !(allowLocal && reason instanceof ApiError && reason.status === 404) });
      });
    return () => controller.abort();
  }, [allowLocal]);
  const entry = method.unavailable ? { ...method, account_url: accountHelp } : method;
  return <ReturningContext.Provider value={returning}>
    <GuestChatContext.Provider value={guestChat}>
      <IdentityMethodContext.Provider value={entry}>{children}</IdentityMethodContext.Provider>
    </GuestChatContext.Provider>
  </ReturningContext.Provider>;
}

/** A session cookie came with this page. Only a display hint: the API still verifies the session. */
export function useReturningVisitor() {
  return useContext(ReturningContext);
}

/** The way back to the chat for people who would rather not sign in now. */
export function GuestChatLink() {
  const { locale } = useLocale();
  return useContext(GuestChatContext)
    ? <p><a href="/start">{locale === "de" ? "Ohne Anmeldung chatten" : "Chat without signing in"}</a></p> : null;
}

export function useOnesaIdentity() {
  return useContext(IdentityMethodContext);
}

export function IdentityEntryStatus({ method }: { method: OnesaMethod | null }) {
  const { locale } = useLocale(), de = locale === "de";
  return method?.unavailable ? <div>
    <p role="alert">{de ? "Die Anmeldemethode konnte nicht geladen werden. Bitte versuchen Sie es erneut." : "We could not load the sign-in method. Please try again."}</p>
    <button type="button" onClick={() => window.location.reload()}>{de ? "Erneut versuchen" : "Retry sign-in"}</button>
    {method.account_url && <p><a href={method.account_url}>{de ? "Onesa-Konto öffnen" : "Open your Onesa account"}</a></p>}
  </div> : <p role="status">{de ? "Anmeldung wird vorbereitet…" : "Preparing sign-in…"}</p>;
}

/** A temporary problem says nothing about the sign-in, so this offers the check again and never a sign-in form. */
export function ServiceUnreachable({ checking, onRetry }: { checking: boolean; onRetry: () => void }) {
  const { locale } = useLocale(), de = locale === "de";
  return <div>
    {checking ? <p key="checking" className="intro" role="status">{de ? "Verbindung wird geprüft…" : "Checking the connection…"}</p>
      : <p key="problem" className="intro" role="alert">{de ? "Onesa AI ist gerade nicht erreichbar. Bitte versuchen Sie es gleich erneut." : "Onesa AI cannot be reached right now. Please try again in a moment."}</p>}
    {/* The button stays in place during the check, so keyboard focus is not lost. */}
    <button type="button" className="send" aria-disabled={checking} onClick={() => { if (!checking) onRetry(); }}>{de ? "Erneut versuchen" : "Try again"}</button>
  </div>;
}

/** Confirms the sign-in beside the page, so nothing entered here is lost. */
export function ConfirmSignInLink() {
  const { locale } = useLocale();
  return <a href="/auth/continue?next=/auth/complete&reauthenticate=true" target="_blank" rel="noopener noreferrer">
    {locale === "de" ? "Anmeldung in einem neuen Fenster bestätigen" : "Confirm sign-in in a new window"}</a>;
}

export const registrationPageKey = "onesa.ai.registration-page";

export async function beginOnesaSignIn(next: string, { reauthenticate = false, fromRegistration = false } = {}) {
  const response = await call("/auth/onesa/start", "POST", { next, reauthenticate }, AbortSignal.timeout(10000));
  const value = await response.json();
  const url = new URL(value.authorize_url);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    throw new Error(document.documentElement.lang === "de" ? "Die Anmeldung ist nicht verfügbar. Bitte versuchen Sie es erneut." : "Sign-in is unavailable. Please try again.");
  if (fromRegistration) {
    try { sessionStorage.removeItem(registrationPageKey); } catch { /* Session storage is optional. */ }
    window.location.replace(url.href);
  } else {
    window.location.assign(url.href);
  }
}

export default function OnesaSignIn({ method, next = "/", preserveDraft = false, onAuthenticated }:
  { method: OnesaMethod; next?: string; preserveDraft?: boolean; onAuthenticated?: (user: Identity) => void }) {
  const { locale } = useLocale(), de = locale === "de";
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [linking, setLinking] = useState(false), [unopened, setUnopened] = useState(false);
  const pending = useRef(false), timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    let active = true;
    const state = new URLSearchParams(window.location.search).get("identity");
    void Promise.resolve().then(() => {
      if (!active) return;
      setLinking(state === "link_required");
      setUnopened(state === "not_open");
      if (state === "cancelled") setError(de ? "Anmeldung abgebrochen. Sie können es erneut versuchen." : "Sign-in was cancelled. You can try again.");
      if (state === "signed_out_here") setError(de ? "Hier abgemeldet. Die Abmeldung bei Onesa konnte nicht bestätigt werden." : "Signed out here. Onesa sign-out could not be confirmed.");
      if (state === "email_unconfirmed") setError(de ? "Bitte bestätigen Sie zuerst Ihre E-Mail-Adresse. Öffnen Sie dazu den Link in unserer E-Mail und melden Sie sich dann hier an." : "Please confirm your email first. Open the link in our email, then sign in here.");
      if (state === "not_open") setError(de ? "Onesa AI ist für Ihr Konto noch nicht geöffnet. Wenn Sie sich gerade registriert haben, schließen Sie die Registrierung ab. Andernfalls versuchen Sie es in einer Minute erneut." : "Onesa AI is not open for your account yet. If you just signed up, finish your sign-up. Otherwise, try again in a minute.");
      if (state === "unavailable") setError(de ? "Die Anmeldung konnte nicht abgeschlossen werden. Bitte erneut versuchen." : "Sign-in could not finish. Please try again.");
      if (state === "access_required") setError(de ? "Ihr Konto hat noch keinen Zugriff auf Onesa AI. Bitten Sie Ihre Administration um Zugriff." : "Your account does not have Onesa AI access yet. Ask your administrator to grant access.");
    });
    return () => { active = false; if (timer.current) clearInterval(timer.current); };
  }, [de]);

  function rememberPage() {
    try {
      const current = new URL(window.location.href);
      current.searchParams.delete("identity");
      const requested = next === "/" ? current.pathname + current.search : next;
      sessionStorage.setItem(registrationPageKey, requested);
    } catch { /* Registration still returns to the AI homepage without session storage. */ }
  }
  const advertisedAccountOrigin = new URL(method.account_url || "https://account.onesa.eu").origin;
  const registrationOrigin = ["https://portal.onesa.eu", "https://auth.onesa.eu"].includes(advertisedAccountOrigin)
    ? "https://account.onesa.eu" : advertisedAccountOrigin;
  const registration = new URL("/register", registrationOrigin);
  registration.search = "product=ai&platform=web";
  // Someone who confirmed the email without coming back through the account page still has this step ahead.
  const finishing = new URL("/login?product=ai&platform=web&audience=user", registrationOrigin);
  async function start() {
    if (pending.current || method.pending || method.unavailable) return;
    pending.current = true; setBusy(true); setError(""); setUnopened(false);
    try {
      if (preserveDraft && onAuthenticated) {
        window.open("/auth/continue?next=/auth/complete", "_blank", "noopener,noreferrer");
        const deadline = Date.now() + 300000;
        let polling = false;
        timer.current = setInterval(async () => {
          if (Date.now() > deadline) {
            if (timer.current) clearInterval(timer.current);
            pending.current = false; setBusy(false);
            setError(de ? "Die Anmeldung ist noch nicht bestätigt. Ihr Entwurf bleibt erhalten." : "Sign-in has not been confirmed. Your draft is still here.");
            return;
          }
          if (polling) return;
          polling = true;
          try {
            const response = await call("/auth/me", "GET", undefined, AbortSignal.timeout(5000));
            const user: Identity = await response.json();
            if (timer.current) clearInterval(timer.current);
            onAuthenticated(user); pending.current = false; setBusy(false);
          } catch { /* The separate sign-in window may still be open. */ }
          finally { polling = false; }
        }, 2000);
      } else {
        const destination = new URL(window.location.href);
        destination.searchParams.delete("identity");
        await beginOnesaSignIn(next === "/" ? destination.pathname + destination.search : next);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : de ? "Die Anmeldung ist nicht verfügbar" : "Sign-in is unavailable");
      pending.current = false; setBusy(false);
    }
  }

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || method.pending || method.unavailable) return;
    const form = event.currentTarget, data = new FormData(form);
    pending.current = true; setBusy(true); setError("");
    try {
      const response = await call("/auth/onesa/link", "POST", { email: data.get("email"), current_password: data.get("password") });
      const value = await response.json();
      window.location.replace(value.next.startsWith("/") && !value.next.startsWith("//") ? value.next : "/");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : de ? "Das Konto konnte nicht verbunden werden" : "The account could not be connected");
      pending.current = false; setBusy(false);
      const password = form.querySelector<HTMLInputElement>('input[type="password"]');
      if (password) password.value = "";
    }
  }

  return <div className="onesa-shared-signin">
    {linking ? <form onSubmit={link}>
      <h2>{de ? "Bisheriges AI-Konto verbinden" : "Connect your existing AI account"}</h2>
      <p>{de ? "Bestätigen Sie Ihr bisheriges AI-Passwort einmalig. Ihre Gespräche und Dateien bleiben Ihrem Konto zugeordnet." : "Confirm your existing AI password once. Your conversations and files stay with your account."}</p>
      <label>{de ? "E-Mail" : "Email"}<input name="email" type="email" autoComplete="username" required disabled={busy}/></label>
      <label>{de ? "Bisheriges AI-Passwort" : "Existing AI password"}<input name="password" type="password" autoComplete="current-password" required disabled={busy}/></label>
      <button className="send" disabled={busy || method.pending}>{busy ? (de ? "Wird verbunden…" : "Connecting…") : (de ? "Konto verbinden" : "Connect account")}</button>
    </form> : <button className="send" type="button" onClick={start} disabled={busy || method.pending}>
      {busy ? (de ? "Anmeldung wird bestätigt…" : "Waiting for sign-in…") : (de ? "Anmelden" : "Sign in")}
    </button>}
    {busy && preserveDraft && <p role="status">{de ? "Schließen Sie die Anmeldung im neuen Fenster ab. Ihr Entwurf bleibt hier erhalten." : "Finish signing in in the new window. Your draft stays here."}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {unopened && <p><a href={finishing.href} onClick={rememberPage}>{de ? "Registrierung abschließen" : "Finish your sign-up"}</a></p>}
    <p className="signin-register">{de ? "Neu bei Onesa? " : "New to Onesa? "}<a href={registration.href + "&audience=user"} onClick={rememberPage}>{de ? "Registrieren" : "Sign up"}</a></p>
    <p className="signin-secondary">
      {method.account_url && <a href={method.account_url}>{de ? "Konto und Zugriff" : "Account and access"}</a>}
      <a href={registration.href + "&audience=admin"} onClick={rememberPage}>{de ? "Administratorzugang beantragen" : "Request administrator access"}</a>
    </p>
  </div>;
}
