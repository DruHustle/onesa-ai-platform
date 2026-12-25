import type { Metadata } from "next";
// The public first page is the product itself, so its tab carries the product name alone.
export const metadata: Metadata = { title: { absolute: "Onesa AI Platform" } };
export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
