import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Work", "Arbeiten");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
