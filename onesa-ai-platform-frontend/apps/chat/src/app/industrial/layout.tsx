import { localizedTitle } from "../../lib/server/locale";
export const generateMetadata = localizedTitle("Industrial Investigation", "Industrial-Untersuchung", {
  robots: { index: false, follow: false },
});
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
