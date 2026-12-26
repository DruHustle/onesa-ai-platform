/** Chat without an account, shared by the web and native apps. The API enforces its own limits. */
export type Turn = { id: string; role: "user" | "assistant"; text: string; shortened?: boolean };

export const maxQuestion = 4000;
const maxTurns = 15; // One below the API's bound, so a question always fits.
const maxCharacters = 12000;

/** The newest turns that fit one request. An answer is never sent without its question. */
export function recentTurns(turns: Turn[]): Turn[] {
  const kept: Turn[] = [];
  let characters = 0;
  for (const turn of [...turns].reverse()) {
    if (!turn.text.trim()) continue; // The API refuses a turn without text.
    characters += turn.text.length;
    if (kept.length === maxTurns || characters > maxCharacters) break;
    kept.unshift(turn);
  }
  while (kept.length > 1 && kept[0].role === "assistant") kept.shift();
  return kept;
}

/** The body of one request. */
export function guestRequest(turns: Turn[]) {
  return { messages: recentTurns(turns).map(({ role, text }) => ({ role, content: text })) };
}

/** The free allowance renews at 00:00 UTC, shown as local time. */
export function renewalTime(now: Date): string {
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return [reset.getHours(), reset.getMinutes()].map(part => String(part).padStart(2, "0")).join(":");
}

export type GuestNotice = { text: string; signIn: boolean };
export type GuestFailure = { status: number; code: string; stopped?: boolean; network?: boolean };

/** The limit that the status route reports. Signing in cannot help once the whole allowance is gone. */
export const usedUp = (reason?: string | null): GuestFailure =>
  ({ status: 429, code: reason === "model_budget" ? "model_budget" : "guest_allowance" });

export function describeGuestFailure(
  { status, code, stopped = false, network = false }: GuestFailure,
  locale: "en" | "de",
  renews = renewalTime(new Date()),
): GuestNotice {
  const t = (en: string, de: string) => (locale === "de" ? de : en);
  if (stopped) return { text: t("Stopped.", "Angehalten."), signIn: false };
  if (code === "guest_limit" || code === "guest_allowance") return { signIn: true, text: t(
    `That's today's free chat without an account. Sign in to keep going, or come back after ${renews}.`,
    `Das war der kostenlose Chat ohne Konto für heute. Melden Sie sich an, um weiterzumachen, oder kommen Sie nach ${renews} Uhr wieder.`,
  ) };
  if (code === "model_budget") return { signIn: false, text: t(
    `Today's free AI allowance is used up. It renews at ${renews} your time.`,
    `Das kostenlose KI-Kontingent für heute ist aufgebraucht. Es erneuert sich um ${renews} Uhr Ihrer Zeit.`,
  ) };
  if (code === "guest_rejected" || code === "origin_rejected" || code === "not_found") return { signIn: true, text: t(
    "Chat without an account is not available right now. Sign in to continue.",
    "Der Chat ohne Konto ist gerade nicht verfügbar. Melden Sie sich an, um fortzufahren.",
  ) };
  if (code === "model_capacity") return { signIn: false, text: t(
    "Many people are asking right now. Wait a few seconds, then send again.",
    "Gerade fragen viele Menschen gleichzeitig. Warten Sie einige Sekunden und senden Sie dann erneut.",
  ) };
  if (code === "inference_timeout") return { signIn: false, text: t(
    "The answer took too long. Send it again, or ask a shorter question.",
    "Die Antwort hat zu lange gedauert. Senden Sie die Frage erneut oder stellen Sie eine kürzere.",
  ) };
  if (network) return { signIn: false, text: t(
    "Onesa AI could not be reached. Check your connection, then send again.",
    "Onesa AI ist nicht erreichbar. Prüfen Sie Ihre Verbindung und senden Sie dann erneut.",
  ) };
  if (status === 422 || status === 413) return { signIn: false, text: t(
    "This message is too long. Shorten it and try again.",
    "Diese Nachricht ist zu lang. Kürzen Sie sie und versuchen Sie es erneut.",
  ) };
  return { signIn: false, text: t(
    "The answer was interrupted. Send your message again.",
    "Die Antwort wurde unterbrochen. Senden Sie Ihre Nachricht erneut.",
  ) };
}
