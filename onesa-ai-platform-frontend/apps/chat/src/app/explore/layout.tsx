import { publicPage } from "../../lib/server/public-page";
export const generateMetadata = publicPage({
  en: { title: "What Onesa AI can do", description: "See what Onesa AI can do: chat, answers from your own documents with their sources, and big requests broken into clear steps." },
  de: { title: "Das kann Onesa AI", description: "Sehen Sie, was Onesa AI kann: Chat, Antworten aus Ihren eigenen Dokumenten mit Quellen und große Aufträge in klaren Schritten." },
});
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
