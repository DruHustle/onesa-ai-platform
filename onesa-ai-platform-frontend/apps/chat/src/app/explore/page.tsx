import { guestProofKey } from "../../lib/server/guest-proof";
import ProductOverview from "./overview";

/** The tour opens the chat directly wherever chat without an account is configured. */
export default function ExplorePage() {
  return <ProductOverview chat={guestProofKey() ? "/start" : null} />;
}
