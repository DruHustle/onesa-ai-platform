import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Travel", "Reisen");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
