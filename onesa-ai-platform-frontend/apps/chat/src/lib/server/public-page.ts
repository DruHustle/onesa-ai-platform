import type { Metadata } from "next";
import { headers } from "next/headers";
import type { Locale } from "../i18n";
import { requestLocale } from "./locale";

type About = Record<Locale, { title: string; description: string }>;

/**
 * Title and description of a page that is open to everyone. Search engines may list it only
 * under the address that the proxy confirmed for this request; without one, the root layout's
 * "noindex, nofollow" stays in force. The first page carries the product name alone.
 */
export function publicPage(about: About) {
  return async function generateMetadata(): Promise<Metadata> {
    const [locale, incoming] = await Promise.all([requestLocale(), headers()]);
    const listed = incoming.get("x-onesa-listed-page");
    const { title, description } = about[locale];
    return {
      title: { absolute: listed === "/" ? "Onesa AI" : title },
      description,
      ...(listed && {
        robots: { index: true, follow: true },
        alternates: { canonical: `https://platform.onesa.eu${listed}` },
      }),
    };
  };
}
