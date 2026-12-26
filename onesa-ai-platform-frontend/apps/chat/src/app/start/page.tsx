import { redirect } from "next/navigation";
import GuestChat from "../../components/guest-chat";
import { guestProofKey } from "../../lib/server/guest-proof";

/** Chat without an account. Where it is not configured, the product tour takes its place. */
export default function StartPage() {
  if (!guestProofKey()) redirect("/explore");
  return <GuestChat />;
}
