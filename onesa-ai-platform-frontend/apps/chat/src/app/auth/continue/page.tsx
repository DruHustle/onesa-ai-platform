"use client";

import { useEffect, useRef, useState } from "react";
import { beginOnesaSignIn, registrationPageKey } from "../../../components/onesa-sign-in";
import { AuthShell } from "../../../components/opening";
import { useLocale } from "../../../lib/i18n";

export default function ContinueSignIn() {
  const { locale } = useLocale(), de = locale === "de";
  const started = useRef(false), [error, setError] = useState("");
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    let next = params.get("next") || "/";
    const fromRegistration = params.get("registration") === "complete";
    if (fromRegistration) {
      try {
        const stored = sessionStorage.getItem(registrationPageKey);
        if (stored && stored.startsWith("/") && !stored.startsWith("//") && !stored.includes("\\")) next = stored;
      } catch { /* The existing product OIDC flow can resume at the homepage. */ }
    }
    void beginOnesaSignIn(next, { reauthenticate: params.get("reauthenticate") === "true", fromRegistration })
      .catch(reason => setError(reason instanceof Error ? reason.message : de ? "Die Anmeldung ist nicht verfügbar" : "Sign-in is unavailable"));
  }, [de]);
  return <AuthShell>
    <h1>{de ? "Anmelden" : "Sign in"}</h1>
    {error ? <>
      <p role="alert">{error}</p>
      <button type="button" className="send" onClick={() => window.location.reload()}>{de ? "Anmeldung erneut versuchen" : "Retry sign-in"}</button>
    </> : <p role="status">{de ? "Anmeldung wird geöffnet…" : "Opening sign-in…"}</p>}
  </AuthShell>;
}
