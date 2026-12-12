import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Account settings", "Kontoeinstellungen");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
