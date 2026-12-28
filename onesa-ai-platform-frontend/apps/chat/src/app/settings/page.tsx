"use client";
import { useCallback, useEffect, useState } from "react";
import FeatureShell from "../../components/feature-shell";
import { api, type Allowance, type SafeUser, type SessionList } from "../../lib/api";
import { describeAllowance } from "../../lib/chat-failure";
import { ConfirmSignInLink, useOnesaIdentity } from "../../components/onesa-sign-in";
import RequireSession from "../../components/require-session";
import { dateLocale, useLocale, useText } from "../../lib/i18n";

export default function Settings() {
  const t = useText();
  return <RequireSession title={t("Account settings", "Kontoeinstellungen")} destination="/settings"><AccountSettings/></RequireSession>;
}

function AccountSettings() {
  const identityMethod = useOnesaIdentity();
  const { locale } = useLocale();
  const t = useText();
  const when = (value: string) => new Date(value).toLocaleString(dateLocale(locale), { dateStyle: "medium", timeStyle: "short" });
  // The API takes one fixed confirmation value; people type the phrase in their own language.
  const deletePhrase = t("DELETE MY ACCOUNT", "MEIN KONTO LÖSCHEN");
  const [user, setUser] = useState<SafeUser | null>(null);
  const [sessions, setSessions] = useState<SessionList | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const load = useCallback(async () => {
    const [profile, active] = await Promise.all([
      api("GET /auth/me"),
      api("GET /auth/sessions"),
    ]);
    setUser(profile);
    setSessions(active);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      api("GET /auth/me", { signal: controller.signal }),
      api("GET /auth/sessions", { signal: controller.signal }),
    ])
      .then(([profile, active]) => {
        setUser(profile);
        setSessions(active);
      })
      .catch((reason: Error) => {
        if (!controller.signal.aborted) setError(reason.message);
      });
    // Optional: Settings stays fully usable when the allowance cannot be read.
    api("GET /usage", { signal: controller.signal }).then(setAllowance).catch(() => {});
    return () => controller.abort();
  }, []);
  const allowanceText = describeAllowance(allowance, undefined, locale);

  async function submit(
    event: React.FormEvent<HTMLFormElement>,
    action: "profile" | "password" | "sessions" | "export" | "delete",
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (user?.identity_mode === "onesa") {
        const current = await api("GET /auth/me");
        if (current.id !== user.id) {
          setUser(current); setSessions(null);
          throw new Error(t("The signed-in account changed. Review this account before continuing.", "Das angemeldete Konto hat sich geändert. Prüfen Sie dieses Konto, bevor Sie fortfahren."));
        }
      }
      if (action === "profile") {
        await api("PATCH /auth/profile", {
          body: { display_name: String(data.get("display_name") || "").trim() },
        });
        setNotice(t("Display name saved.", "Anzeigename gespeichert."));
      } else if (action === "password") {
        const newPassword = String(data.get("new_password") || "");
        if (newPassword !== data.get("confirm_password"))
          throw new Error(t("New passwords must match.", "Die neuen Passwörter müssen übereinstimmen."));
        await api("POST /auth/password", {
          body: {
            current_password: String(data.get("current_password") || ""),
            new_password: newPassword,
          },
        });
        setNotice(
          t("Password changed. All previous sessions were signed out; this browser has a new session.", "Passwort geändert. Alle bisherigen Sitzungen wurden abgemeldet; dieser Browser hat eine neue Sitzung."),
        );
      } else if (action === "export") {
        const exported = await api("POST /account/export", {
          body: {
            current_password: String(data.get("current_password") || ""),
          },
        });
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(exported, null, 2)], {
            type: "application/json",
          }),
        );
        const link = document.createElement("a");
        link.href = url;
        link.download = "onesa-account-export.json";
        link.click();
        URL.revokeObjectURL(url);
        setNotice(
          t("Account export downloaded. Store it securely; it contains your private content.", "Kontoexport heruntergeladen. Bewahren Sie ihn sicher auf; er enthält Ihre privaten Inhalte."),
        );
      } else if (action === "delete") {
        const typed = String(data.get("confirmation") || "").trim();
        if (typed !== deletePhrase && typed !== "DELETE MY ACCOUNT")
          throw new Error(t(`Type ${deletePhrase} to confirm.`, `Geben Sie zur Bestätigung ${deletePhrase} ein.`));
        await api("POST /account/delete", {
          body: {
            current_password: String(data.get("current_password") || ""),
            confirmation: "DELETE MY ACCOUNT",
          },
        });
        setUser(null);
        setSessions(null);
        setNotice(user?.identity_mode === "onesa"
          ? t("Your AI workspace data were deleted. Your account and other applications remain available. Backup retention is handled separately.", "Ihre Daten im KI-Arbeitsbereich wurden gelöscht. Ihr Konto und andere Anwendungen bleiben verfügbar. Sicherungskopien werden gesondert behandelt.")
          : t("Your account and live application data were deleted. Backup retention is handled separately.", "Ihr Konto und Ihre Anwendungsdaten wurden gelöscht. Sicherungskopien werden gesondert behandelt."));
        return;
      } else {
        await api("POST /auth/sessions/revoke-others", {
          body: {
            current_password: String(data.get("current_password") || ""),
          },
        });
        setNotice(user?.identity_mode === "onesa"
          ? t("Other Onesa AI sessions signed out. This browser remains signed in.", "Andere Onesa AI-Sitzungen wurden abgemeldet. Dieser Browser bleibt angemeldet.")
          : t("Other sessions signed out. This browser remains signed in.", "Andere Sitzungen wurden abgemeldet. Dieser Browser bleibt angemeldet."));
      }
      await load();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      form
        .querySelectorAll<HTMLInputElement>('input[type="password"]')
        .forEach((input) => {
          input.value = "";
        });
      setBusy(false);
    }
  }

  return (
    <FeatureShell title={t("Account settings", "Kontoeinstellungen")} account={user}>
      <p className="intro">
        {t("Manage your profile and account access. Choose the interface language in the account menu; it is saved in this browser.",
          "Verwalten Sie Ihr Profil und Ihren Kontozugang. Die Sprache der Oberfläche wählen Sie im Kontomenü; sie wird in diesem Browser gespeichert.")}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p role="status" aria-live="polite">
        {notice}
      </p>
      {user && (
        <>
          {user.identity_mode === "onesa" ? <section className="feature-card">
            <h2>{t("Your account", "Ihr Konto")}</h2><p>{t("Signed in as", "Angemeldet als")} {user.email}</p>
            <p>{t("Manage your profile, password, MFA and application access in one place.", "Verwalten Sie Profil, Passwort, MFA und Anwendungszugriff an einem Ort.")}</p>
            {identityMethod?.account_url && <p><a href={identityMethod.account_url}>{t("Open account and access", "Konto und Zugriff öffnen")}</a></p>}
            <p>{t("Confirm your sign-in before you export or delete data or sign out other sessions. This counts for five minutes in this browser; your workspace stays open here.",
              "Bestätigen Sie Ihre Anmeldung, bevor Sie Daten exportieren oder löschen oder andere Sitzungen abmelden. Das gilt fünf Minuten lang in diesem Browser; Ihr Arbeitsbereich bleibt hier geöffnet.")}
              {user.administrator && <> {t("Administrator accounts also need a new security code.", "Administratorkonten brauchen dafür auch einen neuen Sicherheitscode.")}</>}</p>
            <ConfirmSignInLink />
          </section> : <>
          <form
            className="feature-card"
            onSubmit={(event) => submit(event, "profile")}
          >
            <h2>{t("Profile", "Profil")}</h2>
            <p>{t("Signed in as", "Angemeldet als")} {user.email}</p>
            <label>
              {t("Display name", "Anzeigename")}
              <input
                name="display_name"
                defaultValue={user.display_name}
                required
                maxLength={80}
                autoComplete="nickname"
              />
            </label>
            <button className="send" disabled={busy}>
              {t("Save display name", "Anzeigename speichern")}
            </button>
          </form>
          <form
            className="feature-card"
            onSubmit={(event) => submit(event, "password")}
          >
            <h2>{t("Change password", "Passwort ändern")}</h2>
            <label>
              {t("Current password", "Aktuelles Passwort")}
              <input
                name="current_password"
                type="password"
                required
                maxLength={128}
                autoComplete="current-password"
              />
            </label>
            <label>
              {t("New password", "Neues Passwort")}
              <input
                name="new_password"
                type="password"
                required
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
              />
            </label>
            <label>
              {t("Confirm new password", "Neues Passwort bestätigen")}
              <input
                name="confirm_password"
                type="password"
                required
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
              />
            </label>
            <p>
              {t("Use at least 12 characters. Changing your password signs out every previous session.",
                "Verwenden Sie mindestens 12 Zeichen. Eine Passwortänderung meldet alle bisherigen Sitzungen ab.")}
            </p>
            <button className="send" disabled={busy}>
              {t("Change password", "Passwort ändern")}
            </button>
          </form>
          </>}
          {allowanceText && (
            <section className="feature-card" aria-labelledby="allowance-heading">
              <h2 id="allowance-heading">{t("Today's AI allowance", "KI-Kontingent heute")}</h2>
              <p className={`allowance-summary allowance-${allowanceText.level}`}><strong>{allowanceText.summary}</strong></p>
              <p>{allowanceText.detail}</p>
            </section>
          )}
          <section className="feature-card" aria-labelledby="sessions-heading">
            <h2 id="sessions-heading">{user.identity_mode === "onesa" ? t("Onesa AI sessions", "Onesa AI-Sitzungen") : t("Active sessions", "Aktive Sitzungen")}</h2>
            {sessions && (
              <>
                <p>
                  {sessions.total === 1
                    ? t("1 active session.", "1 aktive Sitzung.")
                    : t(`${sessions.total} active sessions.`, `${sessions.total} aktive Sitzungen.`)}{" "}
                  {t(`Showing up to ${sessions.limit} most recent sessions.`, `Es werden bis zu ${sessions.limit} der neuesten Sitzungen angezeigt.`)}
                </p>
                <ul>
                  {sessions.items.map((session) => (
                    <li key={session.id}>
                      {session.current ? t("This browser", "Dieser Browser") : t("Other session", "Andere Sitzung")}:{" "}
                      {t(`signed in ${when(session.created_at)}; expires ${when(session.expires_at)}.`,
                        `angemeldet am ${when(session.created_at)}; läuft ab am ${when(session.expires_at)}.`)}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <form onSubmit={(event) => submit(event, "sessions")}>
              {user.identity_mode !== "onesa" && <label>
                {t("Password to sign out other sessions", "Passwort zum Abmelden anderer Sitzungen")}
                <input
                  name="current_password"
                  type="password"
                  required
                  maxLength={128}
                  autoComplete="current-password"
                />
              </label>}
              <button disabled={busy}>{user.identity_mode === "onesa" ? t("Sign out other AI sessions", "Andere KI-Sitzungen abmelden") : t("Sign out other sessions", "Andere Sitzungen abmelden")}</button>
            </form>
          </section>
          <form
            className="feature-card"
            onSubmit={(event) => submit(event, "export")}
          >
            <h2>{t("Export your data", "Ihre Daten exportieren")}</h2>
            <p>
              {t("Download your profile, conversations, extracted documents, tool runs, trips and Industrial investigations with evidence, drafts and review decisions as JSON. Credentials and derived vectors are excluded. Large exports require support; data is never silently truncated.",
                "Laden Sie Profil, Gespräche, extrahierte Dokumente, Werkzeugläufe, Reisen und Industrial-Untersuchungen mit Belegen, Entwürfen und Prüfentscheidungen als JSON herunter. Zugangsdaten und abgeleitete Vektoren sind nicht enthalten. Große Exporte laufen über den Support; Daten werden nie stillschweigend gekürzt.")}
            </p>
            {user.identity_mode !== "onesa" && <label>
              {t("Password to export your data", "Passwort für den Datenexport")}
              <input
                name="current_password"
                type="password"
                required
                maxLength={128}
                autoComplete="current-password"
              />
            </label>}
            <button disabled={busy}>{user.identity_mode === "onesa" ? t("Download AI workspace export", "Export des KI-Arbeitsbereichs herunterladen") : t("Download account export", "Kontoexport herunterladen")}</button>
          </form>
          <form
            className="feature-card"
            onSubmit={(event) => submit(event, "delete")}
          >
            <h2>{user.identity_mode === "onesa" ? t("Delete AI workspace data", "Daten im KI-Arbeitsbereich löschen") : t("Delete your account", "Ihr Konto löschen")}</h2>
            {user.identity_mode === "onesa" && <p>{t("Your account and access to other applications stay available.", "Ihr Konto und der Zugriff auf andere Anwendungen bleiben erhalten.")}</p>}
            <p>
              {t("This permanently deletes your profile, sessions, conversations, documents and their search vectors, tool runs, trips and Industrial investigations from the live application. Stop active chat and tool runs first. Export anything you want to keep. Backup copies require separate retention processing.",
                "Dadurch werden Profil, Sitzungen, Gespräche, Dokumente mit ihren Suchvektoren, Werkzeugläufe, Reisen und Industrial-Untersuchungen dauerhaft aus der Anwendung gelöscht. Beenden Sie zuerst laufende Chats und Werkzeugläufe. Exportieren Sie alles, was Sie behalten möchten. Sicherungskopien werden gesondert behandelt.")}
            </p>
            {user.identity_mode !== "onesa" && <label>
              {t("Password to delete your account", "Passwort zum Löschen Ihres Kontos")}
              <input
                name="current_password"
                type="password"
                required
                maxLength={128}
                autoComplete="current-password"
              />
            </label>}
            <label>
              {t(`Type ${deletePhrase} to confirm`, `Geben Sie zur Bestätigung ${deletePhrase} ein`)}
              <input name="confirmation" required autoComplete="off" />
            </label>
            <button className="danger" disabled={busy}>{user.identity_mode === "onesa" ? t("Delete AI workspace data permanently", "Daten im KI-Arbeitsbereich endgültig löschen") : t("Delete my account permanently", "Mein Konto endgültig löschen")}</button>
          </form>
        </>
      )}
    </FeatureShell>
  );
}
