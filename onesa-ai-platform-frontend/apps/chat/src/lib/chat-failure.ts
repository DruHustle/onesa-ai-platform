/**
 * Plain-language chat failures. Codes come from the API's error envelope or the
 * terminal SSE `error` event; nothing here changes what the API allows.
 */
export type ChatFailureInput = {
  /** HTTP status of a refused request, or 0 when the refusal arrived in the stream. */
  status: number;
  code: string;
  /** The API accepted the request and started a run (a `message_start` arrived). */
  accepted: boolean;
  /** The user pressed Stop. */
  stopped?: boolean;
  /** The request never reached the API (offline, DNS, connection reset). */
  network?: boolean;
};

export type ChatFailure = {
  message: string;
  /** Put the unsent text back so the user can send it again without retyping. */
  restoreDraft: boolean;
};

/** Workers AI daily free allocations, and the platform's own ceiling, reset at 00:00 UTC. */
export function nextAllowanceReset(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function localResetTime(now: Date, timeZone?: string): string {
  return nextAllowanceReset(now).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}),
  });
}

export function describeChatFailure(input: ChatFailureInput, now = new Date(), timeZone?: string): ChatFailure {
  if (input.stopped) return { message: "Generation stopped.", restoreDraft: false };
  if (input.network)
    return {
      message: "Onesa AI could not be reached. Check your connection, then send your message again.",
      restoreDraft: true,
    };
  if (input.code === "session_expired" || input.status === 401)
    return { message: "Your session ended. Sign in with the same account to continue your draft.", restoreDraft: true };
  if (input.code === "model_budget" && input.accepted)
    return {
      message: `Today's free AI allowance is used up. It renews at ${localResetTime(now, timeZone)} your time. ` +
        "Your conversations and documents are still available until then.",
      restoreDraft: true,
    };
  if (input.code === "model_budget")
    return {
      message: "You are sending messages faster than the free plan allows. Wait about a minute, then send again.",
      restoreDraft: true,
    };
  if (input.code === "model_capacity")
    return {
      message: "Onesa AI is busy with other requests. Wait a few seconds, then send again.",
      restoreDraft: true,
    };
  if (input.code === "inference_timeout")
    return {
      message: "The answer took too long and was stopped. Send your message again, or ask a shorter question.",
      restoreDraft: true,
    };
  if (input.code === "request_too_large")
    return { message: "This message is too long to send. Shorten it and try again.", restoreDraft: true };
  return { message: "The answer was interrupted. Send your message again to retry.", restoreDraft: true };
}

export type AllowanceState = "available" | "low" | "used_up" | "unmetered";

/**
 * Plain wording for today's shared free AI allowance (GET /api/v1/usage). The API
 * reports a coarse state only; nothing here estimates counts. `unmetered` (mock or
 * local models) shows nothing.
 */
export function describeAllowance(
  allowance: { state: AllowanceState; resets_at: string | null } | null,
  timeZone?: string,
): { level: "available" | "low" | "used_up"; summary: string; detail: string } | null {
  if (!allowance || allowance.state === "unmetered" || !allowance.resets_at) return null;
  const renews = new Date(allowance.resets_at).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}),
  });
  if (allowance.state === "used_up")
    return {
      level: "used_up",
      summary: "Used up for today",
      detail: `Today's free AI allowance is used up. It renews at ${renews} your time. ` +
        "Your conversations and documents are still available until then.",
    };
  if (allowance.state === "low")
    return {
      level: "low",
      summary: "Running low today",
      detail: `Today's free AI allowance is running low. It renews at ${renews} your time.`,
    };
  return {
    level: "available",
    summary: "Available today",
    detail: `Everyone shares one free AI allowance. It renews every day at ${renews} your time.`,
  };
}
