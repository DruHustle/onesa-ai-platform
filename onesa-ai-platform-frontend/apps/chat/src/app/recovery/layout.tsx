import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Account recovery", "Konto wiederherstellen");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
