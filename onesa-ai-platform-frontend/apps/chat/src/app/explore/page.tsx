import { cookies } from "next/headers";
import { guestProofKey } from "../../lib/server/guest-proof";
import ProductOverview from "./overview";

/** The tour opens the chat directly, except for people with a session and while the chat is switched off. */
export default async function ExplorePage({ searchParams }: { searchParams: Promise<{ chat?: string | string[] }> }) {
  const signedIn = Boolean((await cookies()).get("onesa_session")?.value);
  const open = guestProofKey() !== null && !signedIn && (await searchParams).chat !== "off";
  return <ProductOverview chat={open ? "/start" : null} />;
}
