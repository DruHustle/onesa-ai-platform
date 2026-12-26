"use client";

import Link from "next/link";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { describeGuestFailure, guestRequest, maxQuestion, recentTurns, usedUp, type GuestFailure, type Turn } from "../../../../packages/api-client/guest-chat";
import { chatEvents } from "../../../../packages/api-client/sse";
import { ApiError } from "../lib/api";
import { readDraft, readTurns, writeDraft, writeTurns } from "../lib/guest-chat";
import { LanguageSelect, pageText, useLocale, useText } from "../lib/i18n";
import { SendIcon, StopIcon, useGrowingBox } from "./chat-box";
import OnesaLockup from "./onesa-lockup";

const MessageContent = lazy(() => import("./message-content"));
const signIn = "/?sign-in=1";
const registration = "https://account.onesa.eu/register?product=ai&platform=web&audience=user";

const NewChatIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6" /><path d="M18.4 3.6a1.8 1.8 0 0 1 2.6 2.6L13 14.2l-3.4.8.8-3.4z" /></svg>;
const TourIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z" /><path d="M18.5 16.5v4M16.5 18.5h4" /></svg>;

/**
 * Chat for people without an account: the question box is the page. Nothing is stored on the
 * server; signing in adds saved chats and answers from the person's own documents.
 */
export default function GuestChat() {
  const { copy, locale, changeLocale } = useLocale();
  const t = useText();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [partial, setPartial] = useState<string | null>(null);
  // Why the last question failed. The words are chosen while rendering, so they follow the language.
  const [problem, setProblem] = useState<GuestFailure | "copy" | null>(null);
  const [copied, setCopied] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [ready, setReady] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const entry = useRef<HTMLTextAreaElement | null>(null);
  const viewport = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const busy = partial !== null;
  const started = turns.length > 0 || busy;
  const considered = recentTurns(turns).length;
  const notice = problem === "copy"
    ? { text: t("Copying was blocked by the browser.", "Der Browser hat das Kopieren verhindert."), signIn: false }
    : problem && describeGuestFailure(problem, locale);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      if (controller.signal.aborted) return;
      setTurns(readTurns());
      setInput(current => current || readDraft());
      setReady(true);
    });
    // Say early when today's allowance is gone. Chat still opens if this check fails.
    // A plain timer: AbortSignal.any() is missing before Safari 17.4, and this page is the first one people meet.
    const timer = setTimeout(() => controller.abort(), 8000);
    fetch("/api/v1/guest", { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        // An API without this route cannot answer a question either.
        if (response.status === 404) { window.location.replace("/explore?chat=off"); return; }
        const status: unknown = response.ok ? await response.json() : null;
        if (controller.signal.aborted || typeof status !== "object" || !status) return;
        const { enabled, state, reason } = status as { enabled?: unknown; state?: unknown; reason?: string | null };
        // The tour must not lead straight back here while the chat is switched off.
        if (enabled === false) window.location.replace("/explore?chat=off");
        else if (state === "used_up") setProblem(usedUp(reason));
      })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); abort.current?.abort(); };
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [turns, partial]);

  useGrowingBox(entry, input, started);

  function edit(text: string) { setInput(text); writeDraft(text); }

  function newChat() {
    abort.current?.abort();
    abort.current = null;
    setTurns([]); writeTurns([]);
    setPartial(null); setProblem(null); edit("");
    entry.current?.focus({ preventScroll: true });
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    const question = input.trim();
    if (!question || busy) return;
    const asked: Turn[] = [...turns, { id: crypto.randomUUID(), role: "user", text: question }];
    const controller = new AbortController();
    abort.current = controller;
    follow.current = true;
    setTurns(asked); setInput(""); setProblem(null); setAnnouncement(""); setPartial("");
    let answer = "", shortened = false, failure: GuestFailure | null = null;
    try {
      const response = await fetch("/api/v1/guest/chat", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(guestRequest(asked)),
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => ({}));
        throw new ApiError("refused", response.status, body.error?.code || "request_failed");
      }
      for await (const part of chatEvents(response.body)) {
        if (part.kind === "content_delta") { answer += part.text; if (abort.current === controller) setPartial(answer); }
        if (part.kind === "message_end") shortened = part.truncated === true;
        if (part.kind === "error") throw new ApiError("refused", 0, part.code);
      }
    } catch (error) {
      failure = {
        status: error instanceof ApiError ? error.status : 0,
        code: error instanceof ApiError ? error.code : "interrupted",
        stopped: controller.signal.aborted,
        network: error instanceof TypeError,
      };
    }
    if (abort.current !== controller) return; // A new chat has replaced this one.
    abort.current = null;
    const answered = Boolean(answer.trim());
    const next: Turn[] = answered
      ? [...asked, { id: crypto.randomUUID(), role: "assistant", text: answer, ...(shortened ? { shortened } : {}) }]
      : turns;
    setTurns(next); writeTurns(next); setPartial(null);
    setProblem(failure ?? (answered ? null : { status: 0, code: "interrupted" }));
    // Nothing came back: the question returns to the box, before anything typed meanwhile.
    const typed = entry.current?.value ?? "";
    if (!answered) edit(typed.trim() ? `${question}\n\n${typed}` : question);
    else writeDraft(typed);
    if (answered && !failure) setAnnouncement(pageText("Answer ready.", "Antwort fertig."));
    entry.current?.focus({ preventScroll: true });
  }

  async function copyText(turn: Turn) {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopied(turn.id); setAnnouncement(t("Copied.", "Kopiert."));
      window.setTimeout(() => { setCopied(current => current === turn.id ? "" : current); setAnnouncement(""); }, 2000);
    } catch {
      setProblem("copy");
    }
  }

  const answerBody = (text: string, highlight: boolean) =>
    <Suspense fallback={<div className="plain-answer">{text}</div>}><MessageContent text={text} highlight={highlight} /></Suspense>;

  return (
    <main className={`guest${started ? " guest-started" : ""}`} lang={locale}>
      <aside className="guest-side" aria-label={t("Onesa AI", "Onesa AI")}>
        <span className="brand"><OnesaLockup /></span>
        <button type="button" className="guest-new" onClick={newChat}><NewChatIcon />{t("New chat", "Neuer Chat")}</button>
        <nav aria-label={t("Discover", "Entdecken")}>
          <Link href="/explore" prefetch={false}><TourIcon />{t("What Onesa AI can do", "Das kann Onesa AI")}</Link>
        </nav>
        <section className="guest-offer" aria-labelledby="guest-offer-title">
          <h2 id="guest-offer-title">{t("Pick up where you left off", "Dort weitermachen, wo Sie aufgehört haben")}</h2>
          <p>{t("Sign in to save your chats and get answers from your own documents.", "Melden Sie sich an, um Chats zu speichern und Antworten aus Ihren eigenen Dokumenten zu erhalten.")}</p>
          <a className="guest-primary" href={signIn}>{copy.signIn}</a>
        </section>
        <LanguageSelect />
      </aside>
      <section className="guest-main">
        <header className="guest-bar">
          <span className="brand"><OnesaLockup /></span>
          {started && <button type="button" className="guest-icon" aria-label={t("Start a new chat", "Einen neuen Chat beginnen")} onClick={newChat}><NewChatIcon /></button>}
          <nav aria-label={t("Onesa AI account", "Onesa AI Konto")}>
            <a className="guest-primary" href={signIn}>{copy.signIn}</a>
            <a className="guest-secondary" href={registration}>{t("Sign up", "Registrieren")}</a>
          </nav>
        </header>
        {started && <h1 className="visually-hidden">{t("Chat with Onesa AI", "Chat mit Onesa AI")}</h1>}
        <p className="visually-hidden" role="status">{busy ? t("Writing an answer", "Antwort wird geschrieben") : announcement}</p>
        {started && <div ref={viewport} className="guest-messages" aria-busy={busy} tabIndex={0} role="region" aria-label={t("Conversation", "Gespräch")}
          onScroll={event => { const box = event.currentTarget; follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80; }}>
          {turns.map(turn => <article key={turn.id} className={`message ${turn.role}`}>
            <h2 className="visually-hidden">{turn.role === "user" ? t("You", "Sie") : "Onesa AI"}</h2>
            {turn.role === "user" ? <p className="plain-answer">{turn.text}</p> : answerBody(turn.text, true)}
            {turn.shortened && <p className="guest-shortened">{t("This answer was shortened. ", "Diese Antwort wurde gekürzt. ")}<a href={signIn}>{t("Sign in for longer answers", "Für längere Antworten anmelden")}</a></p>}
            {turn.role === "assistant" && <div className="message-actions">
              <button type="button" onClick={() => copyText(turn)}>{copied === turn.id ? t("Copied", "Kopiert") : t("Copy", "Kopieren")}</button>
            </div>}
          </article>)}
          {busy && <article className="message assistant">
            <h2 className="visually-hidden">Onesa AI</h2>
            {partial ? answerBody(partial, false) : <span className="guest-thinking" aria-hidden="true"><i /><i /><i /></span>}
          </article>}
        </div>}
        <div className="guest-ask">
          {!started && <h1>{t("Great ideas start with questions.", "Große Ideen beginnen mit Fragen.")}</h1>}
          {notice && <p className="guest-notice" role="alert">{notice.text}{notice.signIn && <> <a href={signIn}>{copy.signIn}</a></>}</p>}
          <form onSubmit={send} className="guest-box">
            <textarea ref={entry} rows={1} value={input} maxLength={maxQuestion} disabled={!ready}
              aria-label={t("Message Onesa AI", "Nachricht an Onesa AI")}
              placeholder={t("Ask anything", "Fragen Sie einfach los")}
              onChange={event => edit(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!busy && input.trim()) event.currentTarget.form?.requestSubmit();
                }
              }} />
            {/* Keys keep Stop and Send apart: as one element, a click on Stop would also submit the form. */}
            {busy
              ? <button key="stop" type="button" className="guest-send" aria-label={t("Stop", "Stopp")} onClick={() => abort.current?.abort()}><StopIcon /></button>
              : <button key="send" className="guest-send" aria-label={t("Send message", "Nachricht senden")} disabled={!input.trim() || !ready}><SendIcon /></button>}
          </form>
          {!started && <ul className="guest-ideas">
            {[
              t("Explain a complex idea simply", "Eine komplexe Idee einfach erklären"),
              t("Help me plan my next project", "Mein nächstes Projekt planen"),
              t("Write a friendly reminder email", "Eine freundliche Erinnerung schreiben"),
              t("Explore a new perspective", "Eine neue Perspektive entdecken"),
            ].map(text => <li key={text}><button type="button" onClick={() => { edit(text); entry.current?.focus({ preventScroll: true }); }}>{text}</button></li>)}
          </ul>}
          <p className="guest-note">
            {considered < turns.length && <>{t("Only your latest messages are considered.", "Nur Ihre neuesten Nachrichten werden berücksichtigt.")} </>}
            {t("AI can make mistakes. Check important information. This chat stays in this tab and is not saved.",
              "KI kann Fehler machen. Prüfen Sie wichtige Informationen. Dieser Chat bleibt in diesem Tab und wird nicht gespeichert.")}
          </p>
        </div>
        <footer className="guest-legal">
          <Link className="guest-tour" href="/explore" prefetch={false}>{t("What Onesa AI can do", "Das kann Onesa AI")}</Link>
          <a href={`https://onesa.eu/${locale}/impressum`}>{t("Legal Notice", "Impressum")}</a>
          <a href={`https://onesa.eu/${locale}/privacy`}>{t("Privacy", "Datenschutz")}</a>
          <a href={`https://onesa.eu/${locale}/contact`}>{t("Contact", "Kontakt")}</a>
          <button type="button" className="guest-language" lang={locale === "de" ? "en" : "de"} onClick={() => changeLocale(locale === "de" ? "en" : "de")}>{locale === "de" ? "English" : "Deutsch"}</button>
        </footer>
      </section>
    </main>
  );
}
