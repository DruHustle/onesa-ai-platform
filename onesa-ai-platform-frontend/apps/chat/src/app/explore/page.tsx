"use client";

import { LanguageSelect, useLocale } from "../../lib/i18n";
import styles from "./overview.module.css";

const signInPath = "/?sign-in=1";
const registrationPath = "https://account.onesa.eu/register?product=ai&platform=web&audience=user";

// One short line per card; the detail lives in each feature and its help.
const features = [
  { path: signInPath, icon: "chat", en: ["Chat", "Ask, draft and pick up where you left off."], de: ["Chat", "Fragen, entwerfen und dort weitermachen, wo Sie aufgehört haben."] },
  { path: "/knowledge", icon: "knowledge", en: ["Knowledge", "Answers from your documents, with sources."], de: ["Wissen", "Antworten aus Ihren Dokumenten – mit Quellen."] },
  { path: "/agents", icon: "agents", en: ["Agents", "Plans you approve before anything runs."], de: ["Agenten", "Pläne, die Sie freigeben, bevor etwas läuft."] },
  { path: "/work", icon: "work", en: ["Work", "Big requests, broken into clear steps."], de: ["Arbeiten", "Große Aufträge in klaren Schritten."] },
  { path: "/plugins", icon: "plugins", en: ["Plugins", "See which tools your workspace allows."], de: ["Plugins", "Sehen, welche Werkzeuge freigegeben sind."] },
  { path: "/travel", icon: "travel", en: ["Travel", "Trip ideas, neatly organised."], de: ["Reisen", "Reiseideen, übersichtlich geordnet."] },
  { path: "/industrial", icon: "industrial", en: ["Industrial AI", "Findings traced back to their evidence."], de: ["Industrial AI", "Befunde bis zu ihren Belegen verfolgt."] },
] as const;

// Our own line icons (24px grid, current colour); decorative, so hidden from assistive technology.
const icons: Record<(typeof features)[number]["icon"], React.ReactNode> = {
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  knowledge: <><path d="M4 5a1 1 0 0 1 1-1h6v16H5a1 1 0 0 1-1-1z" /><path d="M13 4h6a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-6z" /></>,
  agents: <><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /><path d="M9 12l2 2 4-4" /></>,
  work: <><path d="M10 6h10M10 12h10M10 18h10" /><path d="M3.5 6l1.2 1.2L7 5M3.5 12l1.2 1.2L7 11M3.5 18l1.2 1.2L7 17" /></>,
  plugins: <><path d="M9 3v5M15 3v5" /><path d="M6 8h12v3a6 6 0 0 1-12 0z" /><path d="M12 17v4" /></>,
  travel: <><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></>,
  industrial: <><path d="M4 18a8 8 0 1 1 16 0" /><path d="M12 18l4-5" /><path d="M4 18h16" /></>,
};

export default function ProductOverview() {
  const { locale, copy } = useLocale();
  const german = locale === "de";
  return (
    <main className={styles.overview}>
      <header className={styles.header}>
        <div className={styles.intro}>
          <h1>Onesa AI Platform</h1>
          <p>{german ? "Ihre Fragen. Ihr Wissen. Ihr Zug." : "Your questions. Your knowledge. Your move."}</p>
          <div className={styles.actions}>
            <a className={styles.primary} href={signInPath}>{copy.signIn}</a>
            <a href={registrationPath}>{copy.create}</a>
            <LanguageSelect />
          </div>
        </div>
        {/* A real product screen with synthetic content, never customer data. */}
        <img className={styles.screen} src="/product/chat-welcome.jpg" width={1278} height={1116} loading="lazy" decoding="async"
          alt={german
            ? "Der Onesa AI Platform Chat, bereit für die erste Frage, mit Vorschlägen zum Start."
            : "The Onesa AI Platform chat, ready for a first question, with suggested prompts to start from."} />
      </header>
      <section aria-labelledby="overview-features">
        <h2 id="overview-features">{german ? "Alles, um größer zu denken" : "Everything you need to think bigger"}</h2>
        <ul className={styles.features}>
          {features.map(feature => {
            const [title, line] = feature[locale];
            return (
              <li key={feature.path} className={styles.feature}>
                <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true" focusable="false">{icons[feature.icon]}</svg>
                <h3>{title}</h3>
                <p>{line}</p>
                <a href={feature.path}>{german ? `${title} öffnen` : `Open ${title}`}</a>
              </li>
            );
          })}
        </ul>
      </section>
    </main>
  );
}
