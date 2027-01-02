/** What the web and native apps read from a saved answer. Its content is kept as the API stored it. */
type Content = { [name: string]: unknown };

/** The answer reached its length limit, so the text stops early. Answers saved before the mark existed have none. */
export const isShortened = (content: Content): boolean => content.truncated === true;

/**
 * What "Continue" sends, as an ordinary question in the same conversation. The API knows
 * these words (CONTINUE_REQUESTS in app/chat.py) and looks in the documents of the shortened
 * answer again, so they are sent without documents.
 */
export const continueRequest = (locale: "en" | "de"): string => locale === "de"
  ? "Bitte genau dort weitermachen, wo die letzte Antwort aufgehört hat, in derselben Sprache."
  : "Please continue exactly where your last answer stopped, in the same language.";

type Turn = { id: string; role: string; content: Content };
const newest = (role: string, messages: readonly Turn[]) => messages.findLast(message => message.role === role);
const asks = (message: Turn | undefined, question: string) => String(message?.content.text).trim() === question.trim();

/**
 * The last question on the screen has no answer yet, and it is sent again or "Continue" is pressed.
 * The service may have answered since, for example after a lost connection, so read the chat first.
 */
export const askedAgain = (shown: readonly Turn[], question: string, continuing: boolean): boolean =>
  shown.at(-1)?.role === "user" && (continuing || asks(shown.at(-1), question));

/** The saved chat has an answer that the screen did not show, so there is nothing to send again. */
export function answeredSince(saved: readonly Turn[], shown: readonly Turn[], question: string, continuing: boolean): boolean {
  const answer = newest("assistant", saved);
  if (answer?.id === newest("assistant", shown)?.id) return false;
  return continuing || (answer === saved.at(-1) && asks(newest("user", saved), question));
}

export type CitedDocument = { id: string; title: string; passages: { chunk: number; text: string }[] };

/** One entry per document, the closest match first, with its passages in reading order. */
export function citedDocuments(sources: unknown): CitedDocument[] {
  const found = new Map<string, CitedDocument>();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (typeof source?.document_id !== "string" || typeof source.title !== "string" || typeof source.text !== "string") continue;
    const entry: CitedDocument = found.get(source.document_id) ?? { id: source.document_id, title: source.title, passages: [] };
    entry.passages.push({ chunk: Number(source.chunk) || 0, text: source.text });
    found.set(entry.id, entry);
  }
  for (const entry of found.values()) entry.passages.sort((a, b) => a.chunk - b.chunk);
  return [...found.values()];
}
