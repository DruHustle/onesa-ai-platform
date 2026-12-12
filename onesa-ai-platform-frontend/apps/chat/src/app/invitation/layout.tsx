import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Invitation", "Einladung");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
