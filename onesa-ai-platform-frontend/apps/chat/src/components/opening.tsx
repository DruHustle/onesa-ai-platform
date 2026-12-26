"use client";

import { LanguageSelect, useLocale, useText } from "../lib/i18n";
import OnesaLockup from "./onesa-lockup";

/** Original Onesa illustration, never a photograph or a product screenshot. The narrow crop
 * keeps the scene above the copy on phones. It sits on a dark ink in both appearances. */
export function OpeningArt({ decorative = false }: { decorative?: boolean }) {
  const t = useText();
  return (
    <picture className="opening-art">
      <source media="(max-width: 47.99rem)" srcSet="/opening/ai-portrait.webp" width={1080} height={1350} />
      <img
        src="/opening/ai-1440.webp"
        srcSet="/opening/ai-1440.webp 1440w, /opening/ai-2200.webp 2200w"
        sizes="100vw"
        width={2200}
        height={1376}
        fetchPriority="high"
        decoding="async"
        alt={decorative ? "" : t(
          "Illustration: a question, an answer, a stack of documents and a small chart float along a ribbon of light.",
          "Illustration: Eine Frage, eine Antwort, ein Stapel Dokumente und ein kleines Diagramm schweben an einem Lichtband.",
        )}
      />
    </picture>
  );
}

/** The first view of the public page: one illustration, one line, one main action. */
export default function Opening({ chat, signIn, registration, inside }: { chat: string | null; signIn: string; registration: string; inside: string }) {
  const { copy } = useLocale();
  const t = useText();
  return (
    <header className="opening">
      <OpeningArt />
      <div className="opening-bar">
        <span className="brand"><OnesaLockup /></span>
        <div className="opening-tools">
          <a className="opening-inside" href={inside}>{t("See inside", "Einblicke")}</a>
          <LanguageSelect />
        </div>
      </div>
      <div className="opening-copy">
        <h1>{t("Bring your biggest questions.", "Her mit den großen Fragen.")}</h1>
        <p>{t(
          "Think, write and plan with your own documents at hand, in one private workspace.",
          "Denken, schreiben und planen: mit Ihren eigenen Dokumenten zur Hand, in einem geschützten Arbeitsbereich.",
        )}</p>
        <nav aria-label={t("Onesa AI account", "Onesa AI Konto")}>
          {chat && <a className="opening-primary" href={chat}>{t("Start chatting", "Chat starten")}</a>}
          <a className={chat ? "opening-secondary" : "opening-primary"} href={signIn}>{copy.signIn}</a>
          {!chat && <a className="opening-secondary" href={registration}>{copy.create}</a>}
        </nav>
        <small>{t("AI can make mistakes. Check important information.", "KI kann Fehler machen. Prüfen Sie wichtige Informationen.")}</small>
      </div>
    </header>
  );
}

/** Signed-out pages share the illustration: beside the form on wide screens, above it on phones.
 * `title` puts the page heading on the artwork; pages with a task keep their heading in the card. */
export function AuthShell({ title, lead, children }: { title?: string; lead?: string; children: React.ReactNode }) {
  return (
    <main className={title ? "auth-shell" : "auth-shell auth-shell-task"}>
      <div className="auth-visual">
        <OpeningArt decorative />
        <div className="brand"><OnesaLockup /></div>
        {title && <h1>{title}</h1>}
        {lead && <p>{lead}</p>}
      </div>
      <section className="auth-card">{children}</section>
    </main>
  );
}
