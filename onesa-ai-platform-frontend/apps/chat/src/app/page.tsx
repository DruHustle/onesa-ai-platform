"use client";
import {useRecordPage, RecordPageControls, useRecordSelection} from "../lib/record-page";
import AccountMenu from "../components/account-menu";
import IndustrialNav from "../components/industrial-nav";
import {documentationUrls} from "../lib/documentation";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import OnesaSignIn, { GuestChatLink, IdentityEntryStatus, ServiceUnreachable, useOnesaIdentity, useReturningVisitor } from "../components/onesa-sign-in";
import { endSession } from "../lib/sign-out";
import { describeAllowance, describeChatFailure, draftRestoredNote } from "../lib/chat-failure";

const MessageContent = lazy(() => import("../components/message-content"));

type User = { id: string; display_name: string; identity_mode?: string; administrator?: boolean };
type Conversation = { id: string; title: string };
type Message = {
  id: string;
  role: string;
  content: { text: string; sources?: unknown; truncated?: unknown };
};
import { chatEvents } from "../../../../packages/api-client/sse";
import { answeredSince, askedAgain, continueRequest, isShortened } from "../../../../packages/api-client/saved-answer";
import { call, csrf, api, ApiError, serviceUnavailable, type Allowance } from "../lib/api";
import Link from "next/link";
import { LanguageSelect, pageText, useLocale, useText } from "../lib/i18n";
import {SpeechDictation, SpeechReader} from "../components/speech-controls";
import OnesaLockup from "../components/onesa-lockup";
import { AuthShell } from "../components/opening";
import AnswerSources from "../components/answer-sources";
import { SendIcon, StopIcon, useGrowingBox } from "../components/chat-box";
import { forgetGuestChat, readDraft, writeDraft } from "../lib/guest-chat";
export default function Chat() {
  const { copy, locale } = useLocale();
  const t = useText();
  const identityMethod = useOnesaIdentity();
  const returning = useReturningVisitor();
  const [hasWorkspace, setHasWorkspace] = useState(false);
  const [model, setModel] = useState<{ real_inference: boolean } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [linkedDocument, setLinkedDocument] = useState<{id: string; title: string} | null>(null);
  const [documentIds, setDocumentIds] = useState<string[]>([]);
  const [knowledgeReady, setKnowledgeReady] = useState(false);
  const [user, setUser] = useState<User | null>(null),
    [checking, setChecking] = useState(true),
    [signup, setSignup] = useState(false);
  const [selectedLocation, setSelectedLocation] = useRecordSelection("conversation");
  const history = useRecordPage<Conversation>("/conversations", user?.id || "");
  const knowledge = useRecordPage<{id: string; title: string}>("/knowledge/documents", user?.id || "");
  const {items: list, setItems: setList} = history;
  const documents = linkedDocument && !knowledge.items.some(item => item.id === linkedDocument.id)
    ? [linkedDocument, ...knowledge.items] : knowledge.items;
  const [selected, setSelected] = useState<string | null>(null),
    [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(""),
    [partial, setPartial] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const followLatest = useRef(true);
  const sidebar = useRef<HTMLElement | null>(null);
  const toggle = useRef<HTMLButtonElement | null>(null);
  const abort = useRef<AbortController | null>(null),
    messageViewport = useRef<HTMLDivElement | null>(null),
    entry = useRef<HTMLTextAreaElement | null>(null);
  const credentialDraft = useRef<HTMLInputElement | null>(null);
  const detailRequest = useRef(0);
  // The question that is under way. It goes back into the message box when the session ends first.
  const underWay = useRef("");
  // The newest question and the documents it was asked with. Saved chats do not keep the selection,
  // so a question from before a reload counts as asked without documents.
  const lastAsked = useRef({ question: "", documents: "" });
  const identityEpoch = useRef(0), draftOwner = useRef<string | null>(null);
  const refreshList = history.reload;
  const acceptUser = useCallback((current: User) => {
    setHasWorkspace(true);
    identityEpoch.current += 1;
    if (draftOwner.current && draftOwner.current !== current.id) {
      setInput(""); setMessages([]); setSelected(null); detailRequest.current += 1;
      const url = new URL(window.location.href);
      url.searchParams.delete("conversation");
      for (const key of [...url.searchParams.keys()]) if (key.startsWith("page_")) url.searchParams.delete(key);
      window.history.replaceState(window.history.state, "", url);
      window.dispatchEvent(new Event("onesa-record-page"));
    }
    const firstSignIn = !draftOwner.current;
    draftOwner.current = current.id;
    // Ordinary chat does not depend on the optional document list.
    setKnowledgeReady(!new URLSearchParams(window.location.search).get("document"));
    const intended = new URLSearchParams(window.location.search).get("next");
    if (intended === "/agents" || intended === "/work" || intended === "/plugins" || intended === "/settings" || intended === "/travel" || intended === "/knowledge" || intended === "/industrial" || intended === "/industrial/twins") {window.location.replace(intended); return;}
    // A question typed before signing in continues here, once.
    if (firstSignIn) { const question = readDraft(); if (question) setInput(text => text || question); }
    writeDraft("");
    setLinkedDocument(null); setDocumentIds([]);
    setUser(current);
  }, []);
  useEffect(() => {
    const expired = () => {
      identityEpoch.current += 1; detailRequest.current += 1;
      abort.current?.abort();
      setUser(null); setBusy(false); setMessages([]); setSelected(null);
      setLinkedDocument(null); setDocumentIds([]); setKnowledgeReady(false); setPartial(null);
      const question = underWay.current;
      underWay.current = "";
      setInput(text => text.trim() ? text : question || text);
      setError(pageText("Your session expired. Sign in with the same account to continue your draft.", "Ihre Sitzung ist abgelaufen. Melden Sie sich mit demselben Konto an, um Ihren Entwurf fortzusetzen."));
    };
    window.addEventListener("onesa-session-expired", expired);
    return () => window.removeEventListener("onesa-session-expired", expired);
  }, []);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    api("GET /auth/me", {signal})
      .then((u) => {
        if (!active) return;
        setUnavailable(false);
        acceptUser(u);
      })
      .catch((failure: unknown) => {
        if (!active) return;
        const temporary = serviceUnavailable(failure);
        setUnavailable(temporary);
        // Anything but an ended session, such as access that was removed, is named.
        if (!temporary && failure instanceof ApiError && failure.status !== 401) setError(failure.message);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      controller.abort();
      abort.current?.abort();
    };
  }, [acceptUser, sessionAttempt]);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  useEffect(() => {
    // Re-read the shared allowance on sign-in and after each reply; it is optional context.
    if (!user || busy) return;
    const controller = new AbortController();
    api("GET /usage", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) })
      .then(setAllowance)
      .catch(() => {});
    return () => controller.abort();
  }, [user, busy]);
  useGrowingBox(entry, input, `${user?.id ?? ""}:${messages.length}`);
  const allowanceText = describeAllowance(allowance, undefined, locale);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    if (user)
      call("/models", "GET", undefined, signal)
        .then((r) => r.json())
        .then((data) => { if (active) setModel(data.items[0]); })
        .catch((e) => { if (active) setError(e.message); });
    if (user) {
      const id = new URLSearchParams(window.location.search).get("document");
      if (id) api("GET /knowledge/documents/{identifier}", {params: {identifier: id}, signal})
        .then(document => {
          if (!active) return;
          setLinkedDocument(document); setDocumentIds([document.id]); setKnowledgeReady(true);
        })
        .catch(() => { if (active) setError(pageText("The selected document is unavailable or access could not be verified. Open Knowledge or reload to retry.", "Das gewählte Dokument ist nicht verfügbar oder der Zugriff konnte nicht bestätigt werden. Öffnen Sie Wissen oder laden Sie die Seite neu.")); });
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [user]);
  useEffect(() => {
    const viewport = messageViewport.current;
    if (followLatest.current && viewport) viewport.scrollTop = viewport.scrollHeight;
  }, [messages, partial]);
  const closeMenu = useCallback(() => {
    setMenu(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }, []);
  useEffect(() => {
    if (!menu) return;
    const elements = () =>
      Array.from(
        sidebar.current?.querySelectorAll<HTMLElement>(
          "button:not(:disabled), a[href]",
        ) || [],
      ).filter((el) => el.getClientRects().length);
    elements()[0]?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      }
      if (event.key === "Tab") {
        const controls = elements(),
          first = controls[0],
          last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [menu, closeMenu]);
  async function authenticate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || busy || unavailable || !identityMethod || identityMethod.pending ||
        identityMethod.unavailable || identityMethod.enabled) return;
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      const data = {
        email: form.get("email"),
        password: form.get("password"),
        ...(signup ? { display_name: form.get("name") } : {}),
      };
      const response = await call(
        signup ? "/auth/register" : "/auth/login",
        "POST",
        data,
      );
      acceptUser(await response.json());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    if (!user || busy || selectedLocation === selected) return () => controller.abort();
    const sequence = ++detailRequest.current;
    const read = selectedLocation ? call(`/conversations/${encodeURIComponent(selectedLocation)}`, "GET", undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])).then(response => response.json()) : Promise.resolve({messages: []});
    read.then(result => {
      if (controller.signal.aborted || sequence !== detailRequest.current) return;
      followLatest.current = true;
      setMessages(result.messages); setSelected(selectedLocation); setPartial(null);
    }).catch(() => {if (!controller.signal.aborted) setError(pageText("Unable to reopen this conversation. Select it again to retry.", "Dieses Gespräch konnte nicht geöffnet werden. Wählen Sie es erneut aus."));});
    return () => controller.abort();
  }, [user, selectedLocation, selected, busy]);

  async function open(id: string) {
    if (busy) return;
    setError("");
    try {
      const request = ++detailRequest.current, epoch = identityEpoch.current;
      const r = await call(`/conversations/${id}`, "GET", undefined, AbortSignal.timeout(8000));
      const result = await r.json();
      if (request !== detailRequest.current || epoch !== identityEpoch.current) return;
      followLatest.current = true;
      setMessages(result.messages);
      setSelectedLocation(id);
      setSelected(id);
      setPartial(null);
      setMenu(false);
      entry.current?.focus({ preventScroll: true });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function create(question: string): Promise<string> {
    const epoch = identityEpoch.current;
    const r = await call("/conversations", "POST", {
      title: question.trim().slice(0, 70) || t("New conversation", "Neues Gespräch"),
    });
    const row = await r.json();
    if (epoch !== identityEpoch.current) return row.id;
    setSelected(row.id);
    setSelectedLocation(row.id);
    setMessages([]);
    await refreshList();
    return row.id;
  }
  const [canStop, setCanStop] = useState(false);
  const activeRun = useRef<{ conversation_id: string; run_id: string } | null>(null);
  async function stop() {
    const run = activeRun.current;
    if (!run) return;
    try {
      const response = await call(`/conversations/${run.conversation_id}/cancel`, "POST", { run_id: run.run_id });
      if (!response.ok) throw new Error(t("Unable to confirm cancellation; retry Stop.", "Der Abbruch konnte nicht bestätigt werden; klicken Sie erneut auf Stopp."));
      abort.current?.abort();
    } catch {
      setError(t("Unable to confirm cancellation; retry Stop.", "Der Abbruch konnte nicht bestätigt werden; klicken Sie erneut auf Stopp."));
    }
  }
  function send(event: React.FormEvent) {
    event.preventDefault();
    if (!input.trim() || busy || !knowledgeReady) return;
    setInput("");
    void ask(input, documentIds);
  }
  /** Goes on from a shortened answer. A draft in the message box is neither sent nor replaced. */
  function continueAnswer() {
    if (!busy) void ask(continueRequest(locale), [], true);
  }
  /** Sends a question, or with `continuing` the request to go on from the newest answer. */
  async function ask(content: string, documents: string[], continuing = false) {
    const epoch = identityEpoch.current, request = ++detailRequest.current;
    // The same question with other documents is a new one, so an answer saved since may belong to the earlier one.
    let otherDocuments = false, accepted = false, restored = false;
    const answered = (saved: Message[]) => (accepted || !otherDocuments) && answeredSince(saved, messages, content, continuing);
    followLatest.current = true;
    underWay.current = continuing ? "" : content;
    setBusy(true);
    setError("");
    let id = selected;
    try {
      if (!id) id = await create(content);
      if (epoch !== identityEpoch.current) return;
      const sending = { question: `${id} ${content.trim()}`, documents: [...documents].sort().join() };
      const again = askedAgain(messages, content, continuing);
      otherDocuments = again && !continuing &&
        sending.documents !== (lastAsked.current.question === sending.question ? lastAsked.current.documents : "");
      if (again && !otherDocuments) {
        setPartial(previous => previous ?? "");
        // A slow line gets longer than elsewhere: without this reading the question could never be sent again.
        const r = await call(`/conversations/${id}`, "GET", undefined, AbortSignal.timeout(30000));
        const saved = await r.json();
        if (epoch !== identityEpoch.current) return;
        if (answered(saved.messages)) { setMessages(saved.messages); setPartial(null); return; }
      }
      // With other documents it counts only once the service has it; until then the earlier question is the newest.
      if (!otherDocuments) lastAsked.current = sending;
      setMessages((previous) => [
        ...previous.filter(message => message.id !== "pending"),
        { id: "pending", role: "user", content: { text: content } },
      ]);
      setPartial("");
      const controller = new AbortController();
      abort.current = controller;
      const response = await fetch("/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf() },
        body: JSON.stringify({
          conversation_id: id,
          content,
          stream: true,
          document_ids: documents,
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new ApiError(data.error?.message || t("Unable to generate response", "Es konnte keine Antwort erstellt werden"), response.status, data.error?.code || "request_failed");
      }
      if (!response.body) throw new Error("Streaming unavailable");
      let text = "";
      for await (const event of chatEvents(response.body)) {
        if (epoch !== identityEpoch.current) break;
        if (event.kind === "message_start") { accepted = true; lastAsked.current = sending; activeRun.current = event; setCanStop(true); }
        if (event.kind === "content_delta") { text += event.text; setPartial(text); }
        if (event.kind === "error") throw new ApiError(event.message, 0, event.code);
        if (event.kind === "message_end") {
          setModel(event.model);
          // The answer is saved, so it takes its place at once, also when the chat cannot be read again below.
          underWay.current = "";
          setPartial(null);
          setMessages(previous => [
            ...previous.map(message => message.id === "pending" ? { ...message, id: `question-${event.message_id}` } : message),
            { id: event.message_id, role: "assistant", content: { text, truncated: event.truncated } },
          ]);
        }
      }
      setPartial(null);
    } catch (e) {
      if (epoch !== identityEpoch.current) return;
      const failure = describeChatFailure({
        status: e instanceof ApiError ? e.status : 0,
        code: e instanceof ApiError ? e.code : "interrupted",
        accepted,
        stopped: (e as Error).name === "AbortError",
        network: e instanceof TypeError && !accepted,
        continuing,
      }, new Date(), undefined, locale);
      // An empty "Interrupted" bubble says nothing; keep only text that actually arrived.
      setPartial(previous => (previous ? previous : null));
      // Never overwrite a newer draft the user started typing while waiting.
      restored = !continuing && failure.restoreDraft && !entry.current?.value.trim();
      if (restored) setInput(content);
      setError(failure.message + (restored ? draftRestoredNote(locale) : ""));
    } finally {
      if (epoch === identityEpoch.current) {
      abort.current = null;
      underWay.current = "";
      activeRun.current = null;
      setCanStop(false);
      setBusy(false);
      if (id) {
        try {
          const r = await call(`/conversations/${id}`);
          const saved = await r.json();
          // Something else may have been sent or opened meanwhile.
          if (epoch === identityEpoch.current && request === detailRequest.current) {
            setMessages(saved.messages);
            // The answer was saved after all, so there is nothing to try again.
            if (answered(saved.messages)) {
              setError(""); setPartial(null);
              if (restored) setInput(text => text === content ? "" : text);
            }
          }
        } catch {
          /* Keep the existing generation error visible if history reload fails. */
        }
      }
      refreshList();
      // Someone who has the account menu open meanwhile keeps it: it closes when the focus moves away.
      if (!document.querySelector('.account-menu-button[aria-expanded="true"]')) entry.current?.focus({ preventScroll: true });
      }
    }
  }
  async function rename() {
    const title = window.prompt(
      t("Conversation title", "Titel des Gesprächs"),
      list.find((c) => c.id === selected)?.title,
    );
    if (!title || !selected) return;
    try {
      await call(`/conversations/${selected}`, "PATCH", { title });
      await refreshList();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function remove() {
    if (
      !selected ||
      !window.confirm(t("Delete this conversation and its messages?", "Dieses Gespräch und seine Nachrichten löschen?"))
    )
      return;
    try {
      await call(`/conversations/${selected}`, "DELETE");
      // A reading of this chat that is still under way must not bring it back.
      detailRequest.current += 1;
      setSelectedLocation(null);
      setSelected(null);
      setMessages([]);
      setPartial(null);
      await refreshList();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function logout() {
    detailRequest.current += 1;
    try {
      const { redirect, notice } = await endSession();
      identityEpoch.current += 1;
      abort.current?.abort();
      setUser(null);
      setHasWorkspace(false);
      setError(notice);
      setInput("");
      underWay.current = "";
      forgetGuestChat();
      draftOwner.current = null;
      setLinkedDocument(null);
      setDocumentIds([]);
      setKnowledgeReady(false);
      setMessages([]);
      setSelected(null);
      setList([]);
      if (redirect) window.location.replace(redirect.href);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (!user && (!identityMethod || identityMethod.unavailable))
    return <AuthShell title={locale === "de" ? "Ihr Onesa-Arbeitsbereich" : "Your Onesa workspace"}>
      <IdentityEntryStatus method={identityMethod}/><LanguageSelect/>
    </AuthShell>;
  // Someone with a session waits for their workspace, not in front of the sign-in artwork.
  if (!user && identityMethod?.enabled && checking && returning && !unavailable)
    return <main className="loading"><span className="brand"><OnesaLockup/></span><p role="status">{copy.opening}</p></main>;
  if (!user && identityMethod?.enabled)
    return <AuthShell title={locale === "de" ? "Gemeinsam weiterdenken." : "Think it through, together."}
      lead={locale === "de" ? "Chat, Dokumente und Aufgaben an einem geschützten Ort." : "Chat, documents and tasks in one private place."}>
      <h2>{locale === "de" ? "Arbeitsbereich öffnen" : "Open your workspace"}</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {unavailable ? <ServiceUnreachable checking={checking} onRetry={() => { setChecking(true); setSessionAttempt(previous => previous + 1); }}/>
        : <OnesaSignIn method={identityMethod} preserveDraft={hasWorkspace} onAuthenticated={acceptUser}/>}
      {!hasWorkspace && <GuestChatLink/>}
      <LanguageSelect/>
    </AuthShell>;
  if (!user)
    return (
      <AuthShell title={signup ? copy.createTitle : copy.welcome}
        lead={locale === "de" ? "Ideen, Wissen und geführte Werkzeuge an einem geschützten Ort." : "Ideas, knowledge and guided tools in one protected place."}>
          {(checking || identityMethod?.pending) && <p role="status">{copy.opening}</p>}
          {unavailable && <div role="alert"><p>{locale === "de" ? "Der Dienst ist derzeit nicht erreichbar. Bitte versuchen Sie es erneut." : "The service is unavailable. Please retry before signing in."}</p><button type="button" onClick={() => {
            setChecking(true);
            setUnavailable(false);
            setError("");
            setSessionAttempt(previous => previous + 1);
            credentialDraft.current?.focus();
          }}>{locale === "de" ? "Erneut versuchen" : "Retry connection"}</button></div>}
          <form onSubmit={authenticate} aria-busy={checking || busy || identityMethod?.pending}>
            {signup && (
              <label>
                {copy.name}
                <input
                  name="name"
                  disabled={busy}
                  onFocus={event => { credentialDraft.current = event.currentTarget; }}
                  autoComplete="name"
                  required
                  maxLength={80}
                />
              </label>
            )}
            <label>
              {copy.email}
              <input name="email" type="email" autoComplete="email" required disabled={busy}
                onFocus={event => { credentialDraft.current = event.currentTarget; }}/>
            </label>
            <label>
              {copy.password}
              <input
                name="password"
                disabled={busy}
                onFocus={event => { credentialDraft.current = event.currentTarget; }}
                type="password"
                autoComplete={signup ? "new-password" : "current-password"}
                required
                minLength={12}
                maxLength={128}
              />
            </label>
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            <button className="send" disabled={busy || checking || unavailable || identityMethod?.pending}>
              {busy ? copy.wait : signup ? copy.create : copy.signIn}
            </button>
          </form>
          <Link href="/recovery">{locale === "de" ? "Passwort vergessen?" : "Forgot password?"}</Link>
          <button
            className="switch"
            disabled={checking || busy || unavailable || identityMethod?.pending}
            onClick={() => {
              setSignup(!signup);
              setError("");
            }}
          >
            {signup ? copy.existing : copy.newAccount}
          </button>
          <p>{signup?(locale==='de'?'Die Registrierung hängt von der Freigabe dieser Umgebung ab. Wenn eine Einladung erforderlich ist, verwenden Sie Ihren privaten Einladungslink.':'Registration depends on this environment’s access policy. If an invitation is required, use your private invitation link.'):(locale==='de'?'Mit Ihrem bestehenden Plattformkonto anmelden. Ein Plattformkonto gewährt keinen Administrator-, Engineering- oder Robot-Zugriff.':'Sign in with your existing platform account. A platform account does not grant administrator, engineering or Robot access.')}</p>
          <GuestChatLink />
          <nav className="auth-orientation" aria-label={locale==='de'?'Plattform kennenlernen':'Learn about the platform'}><a href={documentationUrls.public+'/docs/public/ai-platform'}>{locale==='de'?'Produkt und Funktionen':'Product and capabilities'}</a><a href={documentationUrls.public+'/docs/public/quickstart'}>{locale==='de'?'Entwickler-Schnellstart':'Developer quickstart'}</a></nav>
          <LanguageSelect />
      </AuthShell>
    );
  const newestAnswer = messages.findLast(message => message.role === "assistant");
  const shortenedNote = t("This answer was shortened.", "Diese Antwort wurde gekürzt.");
  const endsShortened = !!newestAnswer && newestAnswer === messages.at(-1) && isShortened(newestAnswer.content);
  // A new chat puts the question box in the middle of the page; it moves down once a chat starts.
  const empty = !messages.length && partial === null && !selected && !selectedLocation;
  return (
    <main className={empty ? "workspace workspace-empty" : "workspace"}>
      <aside
        id="conversation-sidebar"
        ref={sidebar}
        className={`sidebar ${menu ? "open" : ""}`}
        role={menu ? "dialog" : undefined}
        aria-modal={menu ? true : undefined}
        aria-label={t("Conversation navigation", "Gesprächsnavigation")}
      >
        {menu && (
          <button
            className="mobile-toggle"
            aria-label={t("Close conversations", "Gespräche schließen")}
            onClick={closeMenu}
          >
            {t("Close ×", "Schließen ×")}
          </button>
        )}
        <div className="brand">
          <OnesaLockup/>
        </div>
        <button
          className="new"
          disabled={busy}
          onClick={() => {
            detailRequest.current += 1;
            setSelectedLocation(null);
            setSelected(null);
            setMessages([]);
            setPartial(null);
            followLatest.current = true;
            setMenu(false);
            entry.current?.focus({ preventScroll: true });
          }}
        >
          {copy.newConversation}
        </button>
        <nav className="feature-nav" aria-label={t("AI workspace", "KI-Arbeitsbereich")}>
          <Link href="/" aria-current="page">{copy.chat}</Link>
          <Link href="/work">{t("Work", "Arbeiten")}</Link>
          <Link href="/plugins">Plugins</Link>
          <Link href="/knowledge">{copy.knowledge}</Link>
          <Link href="/agents">{copy.agents}</Link>
          <Link href="/travel">{copy.travel}</Link>
          <IndustrialNav />
        </nav>
        <nav className="conversation-history" aria-label={t("Conversations", "Gespräche")}>
          <h2>{t("Chats", "Chats")}</h2>
          <RecordPageControls page={history} />
          {list.map((c) => (
            <button
              key={c.id}
              className={`conversation ${c.id === selected ? "selected" : ""}`}
              aria-current={c.id === selected ? "true" : undefined}
              disabled={busy}
              onClick={() => open(c.id)}
            >
              {c.title}
            </button>
          ))}
          {!history.loading && !history.error && !list.length && (
            <p className="caption">{t("No chats yet.", "Noch keine Chats.")}</p>
          )}
        </nav>
        <AccountMenu account={user} busy={busy} onSignOut={logout} />
      </aside>
      {menu && (
        <button
          className="nav-backdrop"
          aria-label={t("Close navigation", "Navigation schließen")}
          onClick={closeMenu}
        />
      )}
      <section lang={locale} className="main" inert={menu ? true : undefined}>
        <header className="topbar">
          <button
            ref={toggle}
            className="mobile-toggle"
            aria-label={t("Toggle conversations", "Gespräche ein- oder ausblenden")}
            aria-expanded={menu}
            aria-controls="conversation-sidebar"
            onClick={() => setMenu(!menu)}
          >
            ☰
          </button>
          <h1 title={list.find((c) => c.id === selected)?.title || copy.chat}>{list.find((c) => c.id === selected)?.title || copy.chat}</h1>
          {selected && (
            <>
              <button className="topbar-action" disabled={busy} onClick={rename}>
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17v3M14.5 7.5l3 3" /></svg>
                <span>{t("Rename", "Umbenennen")}</span>
              </button>
              <button className="topbar-action danger" disabled={busy} onClick={remove}>
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5" /></svg>
                <span>{t("Delete", "Löschen")}</span>
              </button>
            </>
          )}
        </header>
        <p className="conversation-status visually-hidden" role="status">{announcement || (busy ? (locale === "de" ? "Antwort wird erstellt" : "Generating response") : endsShortened ? shortenedNote : (messages.length ? (locale === "de" ? "Unterhaltung geladen" : "Conversation loaded") : ""))}</p>
        <div ref={messageViewport} className="messages" aria-busy={busy} onScroll={event => {
          const element = event.currentTarget;
          followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}>
          {!messages.length && partial === null && (
            <div className="welcome">
              <h2>{t("Great ideas start with questions.", "Große Ideen beginnen mit Fragen.")}</h2>
              <p>
                {t("Ask anything, or ", "Fragen Sie einfach los oder ")}
                <Link href="/knowledge">{t("add documents", "fügen Sie Dokumente hinzu")}</Link>
                {t(" for answers from your own files.", ", um Antworten aus Ihren eigenen Dateien zu erhalten.")}
              </p>
            </div>
          )}
          {messages.map((m) => (
            <article key={m.id} className={`message ${m.role}`}>
              <div className="label visually-hidden">
                {m.role === "user" ? t("You", "Sie") : "Onesa AI"}
              </div>
              <Suspense fallback={<div style={{whiteSpace: "pre-wrap"}}>{m.content.text}</div>}>
                <MessageContent text={m.content.text}/>
              </Suspense>
              {isShortened(m.content) && (
                <div className="answer-shortened">
                  <span>{shortenedNote}</span>
                  {m === newestAnswer && (
                    <button type="button" disabled={busy} onClick={continueAnswer}>
                      {t("Continue", "Fortsetzen")}
                    </button>
                  )}
                </div>
              )}
              <AnswerSources sources={m.content.sources}/>
              <div className="message-actions">
                <button
                  type="button"
                  aria-label={t("Copy message", "Nachricht kopieren")}
                  onClick={() =>
                    navigator.clipboard
                      .writeText(m.content.text)
                      .then(() => {
                        setCopied(m.id);
                        setAnnouncement(t("Message copied.", "Nachricht kopiert."));
                        window.setTimeout(() => { setCopied(current => current === m.id ? null : current); setAnnouncement(""); }, 2000);
                      })
                      .catch(() => setError(t("Unable to copy message", "Die Nachricht konnte nicht kopiert werden")))
                  }
                >
                  {copied === m.id ? t("Copied", "Kopiert") : t("Copy", "Kopieren")}
                </button>
                {m.role === "assistant" && <SpeechReader text={m.content.text} language={locale === "de" ? "de-DE" : "en-US"}/>}
              </div>
            </article>
          ))}
          {partial !== null && (
            <article className="message">
              <div className={busy ? "label visually-hidden" : "label"}>
                Onesa AI {busy ? t("· Generating", "· Antwortet") : t("· Interrupted", "· Unterbrochen")}
              </div>
              <Suspense fallback={<div style={{whiteSpace: "pre-wrap"}}>{partial || "…"}</div>}>
                <MessageContent text={partial || "…"} highlight={false}/>
              </Suspense>
            </article>
          )}
        </div>
        <div className="composer">
          {allowanceText && allowanceText.level !== "available" && (
            <p className={`allowance-note allowance-${allowanceText.level}`} role="status">{allowanceText.detail}</p>
          )}
          {/* Not while the first page loads: the list would vanish again and move the question box under the pointer. */}
          {(!!documents.length || knowledge.error) && (
            <details className="document-picker">
              <summary>{t(`Use documents (${documentIds.length} selected)`, `Dokumente verwenden (${documentIds.length} ausgewählt)`)}</summary>
              <RecordPageControls page={knowledge} />
              {!!documentIds.length && <button type="button" disabled={busy} onClick={() => setDocumentIds([])}>{t("Clear selected documents", "Auswahl aufheben")}</button>}
              {documents.map((d) => (
                <label key={d.id}>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={documentIds.includes(d.id)}
                    onChange={(e) =>
                      setDocumentIds((ids) =>
                        e.target.checked
                          ? [...ids, d.id]
                          : ids.filter((id) => id !== d.id),
                      )
                    }
                  />
                  {d.title}
                </label>
              ))}
            </details>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <form onSubmit={send} className="input-wrap">
            <textarea
              ref={entry}
              rows={1}
              aria-label={t("Message Onesa AI", "Nachricht an Onesa AI")}
              disabled={!knowledgeReady}
              placeholder={t("Message Onesa AI…", "Nachricht an Onesa AI…")}
              value={input}
              maxLength={32000}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  if (!busy && input.trim())
                    e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <SpeechDictation language={locale === "de" ? "de-DE" : "en-US"}
              disabled={busy || !knowledgeReady}
              onTranscript={transcript => {
                setInput(previous => [previous.trim(), transcript].filter(Boolean).join(" ").slice(0, 32000));
                entry.current?.focus({preventScroll: true});
              }}/>
            {busy ? (
              <button key="stop" type="button" className="send" aria-label={t("Stop", "Stopp")} disabled={!canStop} onClick={() => void stop()}>
                <StopIcon />
              </button>
            ) : (
              <button
                key="send"
                className="send"
                disabled={!input.trim() || !knowledgeReady}
                aria-label={t("Send message", "Nachricht senden")}
              >
                <SendIcon />
              </button>
            )}
          </form>
          {empty && <div className="suggestions">
            {[
              t("Explain a complex idea simply", "Eine komplexe Idee einfach erklären"),
              t("Help me plan my next project", "Mein nächstes Projekt planen"),
              t("Review a piece of code", "Ein Stück Code prüfen"),
              t("Explore a new perspective", "Eine neue Perspektive entdecken"),
            ].map(text => <button key={text} onClick={() => {
              setInput(text);
              entry.current?.focus({ preventScroll: true });
            }}>{text}</button>)}
          </div>}
          <div className="caption">
            {/* Test systems without a model say so; the live service always answers with one. */}
            {model && !model.real_inference
              ? t("Simulated answers, no AI model.", "Simulierte Antworten, kein KI-Modell.")
              : t("AI can make mistakes. Check important information.", "KI kann Fehler machen. Prüfen Sie wichtige Informationen.")}
          </div>
        </div>
      </section>
    </main>
  );
}
