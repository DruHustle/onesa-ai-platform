import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Knowledge", "Wissen");
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
