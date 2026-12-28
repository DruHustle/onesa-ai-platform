import { ApiError, call } from "./api";
import { pageText } from "./i18n";
import { parseBrowserLogout } from "./identity-method";

/**
 * Ends the session here. `redirect` then ends the Onesa session in this browser too;
 * `notice` tells the person when that part could not be done.
 */
export async function endSession(): Promise<{ redirect: URL | null; notice: string }> {
  try {
    const response = await call("/auth/logout", "POST", { browser: true });
    if (response.status !== 200) return { redirect: null, notice: "" };
    const redirect = parseBrowserLogout(await response.json().catch(() => null), window.location.origin);
    return { redirect, notice: redirect ? "" : pageText("Signed out here. Onesa sign-out could not be opened.", "Hier abgemeldet. Die Onesa-Abmeldung konnte nicht geöffnet werden.") };
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === "identity_logout_incomplete") return { redirect: null, notice: reason.message };
    throw reason;
  }
}
