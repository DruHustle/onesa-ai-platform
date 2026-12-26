export type Text = (en: string, de: string) => string;

export function prefersGerman(locale: string): boolean { return /^de(?:[-_]|$)/i.test(locale); }

function deviceLocale(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return 'en'; }
}

/** The app follows the device language: German where the device uses it, English everywhere else. */
export const german = prefersGerman(deviceLocale());
export const t: Text = (en, de) => german ? de : en;

/** German wording for the fixed messages that the client and the sign-in checks raise. */
export const germanMessages: Record<string, string> = {
  'Your saved sign-in could not be read on this device. Sign in again.': 'Ihre gespeicherte Anmeldung konnte auf diesem Gerät nicht gelesen werden. Melden Sie sich erneut an.',
  'Your sign-in could not be saved on this device. Please try again.': 'Ihre Anmeldung konnte auf diesem Gerät nicht gespeichert werden. Bitte versuchen Sie es erneut.',
  'Sign in to continue.': 'Bitte melden Sie sich an, um fortzufahren.',
  'Your session has expired. Sign in again.': 'Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.',
  'Your session has expired.': 'Ihre Sitzung ist abgelaufen.',
  'Your account cannot perform this action.': 'Ihr Konto darf diese Aktion nicht ausführen.',
  'Native sign-in is not available on this service yet.': 'Die Anmeldung in der App ist für diesen Dienst noch nicht verfügbar.',
  'This task is already running or changed. Refresh before trying again.': 'Dieser Auftrag läuft bereits oder wurde geändert. Bitte aktualisieren Sie, bevor Sie es erneut versuchen.',
  'Too many requests. Please wait before trying again.': 'Zu viele Anfragen. Bitte warten Sie, bevor Sie es erneut versuchen.',
  'The service could not complete the request. Your input is preserved.': 'Der Dienst konnte die Anfrage nicht abschließen. Ihre Eingabe bleibt erhalten.',
  'Account changed; response discarded.': 'Das Konto wurde gewechselt. Die Antwort wurde verworfen.',
  'Onesa AI could not be reached. Check your connection, then try again.': 'Onesa AI ist nicht erreichbar. Prüfen Sie Ihre Verbindung und versuchen Sie es dann erneut.',
  'Response interrupted. You can retry.': 'Die Antwort wurde unterbrochen. Sie können es erneut versuchen.',
  'Request cancelled.': 'Die Anfrage wurde abgebrochen.',
  'Service response exceeded the supported size.': 'Die Antwort des Dienstes war zu groß.',
  'Sign-in is already open.': 'Die Anmeldung ist bereits geöffnet.',
  'Use an installed iOS or Android build.': 'Bitte verwenden Sie die installierte App für iOS oder Android.',
  'Sign-in destination was rejected.': 'Das Ziel der Anmeldung wurde abgelehnt.',
  'Sign-in response was rejected. Please start again.': 'Die Antwort der Anmeldung wurde abgelehnt. Bitte beginnen Sie erneut.',
};

export function serviceMessage(message: string, translate: Text = t): string {
  return translate(message, germanMessages[message] ?? message);
}
