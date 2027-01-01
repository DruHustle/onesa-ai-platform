import { publicPage } from "../../lib/server/public-page";
export const generateMetadata = publicPage({
  en: { title: "Onesa AI", description: "Ask Onesa AI anything, without an account. Sign in to save your chats and get answers from your own documents." },
  de: { title: "Onesa AI", description: "Fragen Sie Onesa AI, was Sie möchten, auch ohne Konto. Melden Sie sich an, um Chats zu speichern und Antworten aus Ihren eigenen Dokumenten zu erhalten." },
});
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
