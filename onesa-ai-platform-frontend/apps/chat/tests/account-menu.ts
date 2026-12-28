import type { Page } from "@playwright/test";

/** The one account button of the visible page, in either language. */
export const accountMenu = (page: Page) => page.getByRole("button", { name: /^(Account menu|Kontomenü)/ });

/** Opens the menu once the person is known: a page that still checks the session replaces its button. */
export async function openAccountMenu(page: Page) {
  const button = page.getByRole("button", { name: /^(Account menu|Kontomenü): / });
  if (await button.getAttribute("aria-expanded") === "false") await button.click();
  return button;
}
