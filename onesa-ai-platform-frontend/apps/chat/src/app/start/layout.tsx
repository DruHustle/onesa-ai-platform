import type { Metadata } from "next";
// The chat is the public first page, so its tab carries the product name alone.
export const metadata: Metadata = { title: { absolute: "Onesa AI" } };
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
