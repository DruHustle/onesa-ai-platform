"use client";

import Opening from "../../components/opening";
import { useLocale } from "../../lib/i18n";
import styles from "./overview.module.css";

const signInPath = "/?sign-in=1";
const registrationPath = "https://account.onesa.eu/register?product=ai&platform=web&audience=user";

// One short line per card; the detail lives in each feature and its help. Only features
// available to every account are shown: Industrial AI stays off the public overview while
// production keeps it switched off.
const features = [
  { path: "/knowledge", icon: "knowledge", screen: "knowledge", en: ["Knowledge", "Answers from your documents, with sources."], de: ["Wissen", "Antworten aus Ihren Dokumenten, mit Quellen."] },
  { path: "/work", icon: "work", screen: "work", en: ["Work", "Big requests, broken into clear steps."], de: ["Arbeiten", "Große Aufträge in klaren Schritten."] },
  { path: signInPath, icon: "chat", screen: null, en: ["Chat", "Ask, draft and pick up where you left off."], de: ["Chat", "Fragen, entwerfen und dort weitermachen, wo Sie aufgehört haben."] },
  { path: "/agents", icon: "agents", screen: null, en: ["Agents", "Nothing runs until you give permission."], de: ["Agenten", "Nichts läuft ohne Ihre Erlaubnis."] },
  { path: "/plugins", icon: "plugins", screen: null, en: ["Plugins", "See which tools your workspace allows."], de: ["Plugins", "Sehen, welche Werkzeuge freigegeben sind."] },
  { path: "/travel", icon: "travel", screen: null, en: ["Travel", "Trip ideas, neatly organised."], de: ["Reisen", "Reiseideen, übersichtlich geordnet."] },
] as const;

// Our own line icons (24px grid, current colour); decorative, so hidden from assistive technology.
const icons: Record<(typeof features)[number]["icon"], React.ReactNode> = {
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  knowledge: <><path d="M4 5a1 1 0 0 1 1-1h6v16H5a1 1 0 0 1-1-1z" /><path d="M13 4h6a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-6z" /></>,
  agents: <><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /><path d="M9 12l2 2 4-4" /></>,
  work: <><path d="M10 6h10M10 12h10M10 18h10" /><path d="M3.5 6l1.2 1.2L7 5M3.5 12l1.2 1.2L7 11M3.5 18l1.2 1.2L7 17" /></>,
  plugins: <><path d="M9 3v5M15 3v5" /><path d="M6 8h12v3a6 6 0 0 1-12 0z" /><path d="M12 17v4" /></>,
  travel: <><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></>,
};

// Real product screens with synthetic content, never customer data. Each exists in both
// languages and both system appearances, so the picture matches the page around it.
const screens = {
  chat: { width: 2400, height: 1500,
    en: "The Onesa AI chat with a synthetic question, its answer and the document it came from.",
    de: "Der Onesa AI Chat mit einer Beispielfrage, der Antwort und dem Dokument, aus dem sie stammt." },
  knowledge: { width: 1600, height: 1000,
    en: "The Knowledge page with a search in synthetic documents and the matching passages.",
    de: "Die Seite Wissen mit einer Suche in Beispieldokumenten und den passenden Stellen." },
  work: { width: 1600, height: 1000,
    en: "The Work page with a synthetic task and the tools it may use.",
    de: "Die Seite Arbeiten mit einer Beispielaufgabe und den erlaubten Werkzeugen." },
} as const;

function Screen({ name }: { name: keyof typeof screens }) {
  const { locale } = useLocale();
  const { width, height } = screens[name];
  return (
    <picture className={styles.screen}>
      <source media="(prefers-color-scheme: dark)" srcSet={`/product/${name}-${locale}-dark.webp`} />
      <img src={`/product/${name}-${locale}-light.webp`} width={width} height={height} loading="lazy" decoding="async" alt={screens[name][locale]} />
    </picture>
  );
}

export default function ProductOverview({ chat }: { chat: string | null }) {
  const { locale } = useLocale();
  const german = locale === "de";
  return (
    <main>
      <Opening chat={chat} signIn={signInPath} registration={registrationPath} inside="#overview-features" />
      <section className={styles.overview} aria-labelledby="overview-features">
        <div className={styles.heading}>
          <h2 id="overview-features">{german ? "Alles, um größer zu denken" : "Everything you need to think bigger"}</h2>
          <p>{german ? "Echte Ansichten der Plattform, gefüllt mit Beispieldaten." : "Real screens from the platform, filled with synthetic data."}</p>
        </div>
        <Screen name="chat" />
        <ul className={styles.features}>
          {features.map(feature => {
            const [title, line] = feature[locale];
            return (
              <li key={feature.path} className={feature.screen ? styles.wide : undefined}>
                {feature.screen && <Screen name={feature.screen} />}
                <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true" focusable="false">{icons[feature.icon]}</svg>
                <h3>{title}</h3>
                <p>{line}</p>
                <a href={feature.icon === "chat" && chat ? chat : feature.path}>{german ? `${title} öffnen` : `Open ${title}`}</a>
              </li>
            );
          })}
        </ul>
      </section>
    </main>
  );
}
