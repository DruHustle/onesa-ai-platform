import type { Turn } from "../../../../packages/api-client/guest-chat";

const storageKey = "onesa.ai.guest-chat";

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
