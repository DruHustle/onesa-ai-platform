import type { Metadata } from "next";
export const metadata: Metadata = {
  title: "Cybersecurity · Onesa AI",
  robots: { index: false, follow: false },
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
