/**
 * Plain-language chat failures. Codes come from the API's error envelope or the
 * terminal SSE `error` event; nothing here changes what the API allows.
 */
export type ChatFailureInput = {
  /** HTTP status of a refused request, or 0 when the refusal arrived in the stream. */
  status: number;
  code: string;
  /** The API accepted the request and started a run (a `message_start` arrived). */
  accepted: boolean;
  /** The user pressed Stop. */
  stopped?: boolean;
  /** The request never reached the API (offline, DNS, connection reset). */
  network?: boolean;
  /** "Continue" was pressed: the message box holds nothing to send again, but the button still does. */
  continuing?: boolean;
};

export type ChatFailure = {
  message: string;
  /** Put the unsent text back so the user can send it again without retyping. */
  restoreDraft: boolean;
};

/** Workers AI daily free allocations, and the platform's own ceiling, reset at 00:00 UTC. */
export function nextAllowanceReset(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function localResetTime(now: Date, timeZone?: string): string {
  return nextAllowanceReset(now).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}),
  });
}

export type FailureLocale = "en" | "de";

/** Appended when the unsent text is put back into the message box. */
export function draftRestoredNote(locale: FailureLocale = "en"): string {
  return locale === "de" ? " Ihre Nachricht steht wieder im Eingabefeld." : " Your message is back in the box.";
}

export function describeChatFailure(
  input: ChatFailureInput,
  now = new Date(),
  timeZone?: string,
  locale: FailureLocale = "en",
): ChatFailure {
  const t = (en: string, de: string) => (locale === "de" ? de : en);
  const renews = localResetTime(now, timeZone);
  const { continuing } = input;
  const sendAgain = continuing
    ? t("press Continue again", "klicken Sie dann erneut auf Fortsetzen")
    : t("send again", "senden Sie dann erneut");
  if (input.stopped) return { message: t("Generation stopped.", "Antwort angehalten."), restoreDraft: false };
  if (input.network)
    return {
      message: t(
        `Onesa AI could not be reached. Check your connection, then ${continuing ? sendAgain : "send your message again"}.`,
        `Onesa AI ist nicht erreichbar. Prüfen Sie Ihre Verbindung und ${continuing ? sendAgain : "senden Sie Ihre Nachricht dann erneut"}.`,
      ),
      restoreDraft: true,
    };
  if (input.code === "session_expired" || input.status === 401)
    return {
      message: continuing ? t(
        "Your session ended. Sign in with the same account, then press Continue again.",
        "Ihre Sitzung ist beendet. Melden Sie sich mit demselben Konto an und klicken Sie dann erneut auf Fortsetzen.",
      ) : t(
        "Your session ended. Sign in with the same account to continue your draft.",
        "Ihre Sitzung ist beendet. Melden Sie sich mit demselben Konto an, um Ihren Entwurf fortzusetzen.",
      ),
      restoreDraft: true,
    };
  if (input.code === "model_budget" && input.accepted)
    return { message: allowanceUsedUp(renews, locale), restoreDraft: true };
  if (input.code === "model_budget")
    return {
      message: t(
        `You are sending messages faster than the free plan allows. Wait about a minute, then ${sendAgain}.`,
        `Sie senden Nachrichten schneller, als der kostenlose Tarif erlaubt. Warten Sie etwa eine Minute und ${sendAgain}.`,
      ),
      restoreDraft: true,
    };
  if (input.code === "model_capacity")
    return {
      message: t(
        `Onesa AI is busy with other requests. Wait a few seconds, then ${sendAgain}.`,
        `Onesa AI ist gerade mit anderen Anfragen ausgelastet. Warten Sie einige Sekunden und ${sendAgain}.`,
      ),
      restoreDraft: true,
    };
  if (input.code === "inference_timeout")
    return {
      message: continuing ? t(
        "The answer took too long and was stopped. Press Continue to try again.",
        "Die Antwort hat zu lange gedauert und wurde abgebrochen. Klicken Sie erneut auf Fortsetzen.",
      ) : t(
        "The answer took too long and was stopped. Send your message again, or ask a shorter question.",
        "Die Antwort hat zu lange gedauert und wurde abgebrochen. Senden Sie Ihre Nachricht erneut oder stellen Sie eine kürzere Frage.",
      ),
      restoreDraft: true,
    };
  if (input.code === "request_too_large")
    return {
      message: t(
        "This message is too long to send. Shorten it and try again.",
        "Diese Nachricht ist zu lang. Kürzen Sie sie und versuchen Sie es erneut.",
      ),
      restoreDraft: true,
    };
  return {
    message: continuing ? t(
      "The answer was interrupted. Press Continue to try again.",
      "Die Antwort wurde unterbrochen. Klicken Sie erneut auf Fortsetzen.",
    ) : t(
      "The answer was interrupted. Send your message again to retry.",
      "Die Antwort wurde unterbrochen. Senden Sie Ihre Nachricht erneut.",
    ),
    restoreDraft: true,
  };
}

function allowanceUsedUp(renews: string, locale: FailureLocale): string {
  return locale === "de"
    ? `Das kostenlose KI-Kontingent für heute ist aufgebraucht. Es erneuert sich um ${renews} Uhr Ihrer Zeit. ` +
        "Ihre Gespräche und Dokumente bleiben bis dahin verfügbar."
    : `Today's free AI allowance is used up. It renews at ${renews} your time. ` +
        "Your conversations and documents are still available until then.";
}

export type AllowanceState = "available" | "low" | "used_up" | "unmetered";

/**
 * Plain wording for today's shared free AI allowance (GET /api/v1/usage). The API
 * reports a coarse state only; nothing here estimates counts. `unmetered` (mock or
 * local models) shows nothing.
 */
export function describeAllowance(
  allowance: { state: AllowanceState; resets_at: string | null } | null,
  timeZone?: string,
  locale: FailureLocale = "en",
): { level: "available" | "low" | "used_up"; summary: string; detail: string } | null {
  if (!allowance || allowance.state === "unmetered" || !allowance.resets_at) return null;
  const t = (en: string, de: string) => (locale === "de" ? de : en);
  const renews = new Date(allowance.resets_at).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}),
  });
  if (allowance.state === "used_up")
    return {
      level: "used_up",
      summary: t("Used up for today", "Für heute aufgebraucht"),
      detail: allowanceUsedUp(renews, locale),
    };
  if (allowance.state === "low")
    return {
      level: "low",
      summary: t("Running low today", "Heute fast aufgebraucht"),
      detail: t(
        `Today's free AI allowance is running low. It renews at ${renews} your time.`,
        `Das kostenlose KI-Kontingent für heute ist fast aufgebraucht. Es erneuert sich um ${renews} Uhr Ihrer Zeit.`,
      ),
    };
  return {
    level: "available",
    summary: t("Available today", "Heute verfügbar"),
    detail: t(
      `Everyone shares one free AI allowance. It renews every day at ${renews} your time.`,
      `Alle teilen sich ein kostenloses KI-Kontingent. Es erneuert sich täglich um ${renews} Uhr Ihrer Zeit.`,
    ),
  };
}
