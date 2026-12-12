import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { Locale } from "../i18n";

/** The interface language for this request: the saved choice, else the deployment default. */
export async function requestLocale(): Promise<Locale> {
  const preference = (await cookies()).get("onesa_ui_locale")?.value;
  if (preference === "en" || preference === "de") return preference;
  return process.env.ONESA_UI_LOCALE === "de" ? "de" : "en";
}

/** Browser tab titles in the reader's language; other metadata fields pass through. */
export function localizedTitle(en: string, de: string, extra: Metadata = {}) {
  return async function generateMetadata(): Promise<Metadata> {
    return { ...extra, title: (await requestLocale()) === "de" ? de : en };
  };
}
