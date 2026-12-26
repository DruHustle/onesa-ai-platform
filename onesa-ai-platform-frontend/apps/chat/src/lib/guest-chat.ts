import type { Turn } from "../../../../packages/api-client/guest-chat";

const storageKey = "onesa.ai.guest-chat";
const draftKey = "onesa.ai.guest-draft";

/** The conversation lives in this tab only, so a reload keeps it and closing the tab ends it. */
export function readTurns(): Turn[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey) || "[]");
    return Array.isArray(value) && value.length <= 200 && value.every(turn =>
      typeof turn?.id === "string" && typeof turn.text === "string" && (turn.role === "user" || turn.role === "assistant"))
      ? value as Turn[] : [];
  } catch { return []; }
}

export function writeTurns(turns: Turn[]) {
  try {
    if (turns.length) sessionStorage.setItem(storageKey, JSON.stringify(turns.slice(-200)));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The chat works without session storage; a reload then starts afresh. */ }
}

/** An unsent question follows the person through sign-in, in this tab only. */
export function readDraft(): string {
  try { return (sessionStorage.getItem(draftKey) || "").slice(0, 32000); } catch { return ""; }
}

export function writeDraft(text: string) {
  try {
    if (text.trim()) sessionStorage.setItem(draftKey, text);
    else sessionStorage.removeItem(draftKey);
  } catch { /* The question then stays on this page only. */ }
}

/** Signing out on a shared computer leaves nothing of the earlier visitor chat behind. */
export function forgetGuestChat() { writeTurns([]); writeDraft(""); }
