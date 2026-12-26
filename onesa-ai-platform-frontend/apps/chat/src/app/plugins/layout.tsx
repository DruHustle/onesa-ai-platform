import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Plugins", "Plugins");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
