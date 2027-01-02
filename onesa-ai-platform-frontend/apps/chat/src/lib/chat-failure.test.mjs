import { test } from "node:test";
import assert from "node:assert/strict";
import { describeAllowance, describeChatFailure, draftRestoredNote, localResetTime, nextAllowanceReset } from "./chat-failure.ts";

const evening = new Date("2026-12-10T22:30:00Z");

test("the daily allowance renews at the next 00:00 UTC", () => {
  assert.equal(nextAllowanceReset(evening).toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(nextAllowanceReset(new Date("2026-12-31T00:00:00Z")).toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(localResetTime(evening, "Europe/Berlin"), "01:00");
  assert.equal(localResetTime(new Date("2026-07-01T09:00:00Z"), "Europe/Berlin"), "02:00");
});

test("a used-up daily allowance in the stream names the reset time and keeps the draft", () => {
  const failure = describeChatFailure({ status: 0, code: "model_budget", accepted: true }, evening, "Europe/Berlin");
  assert.match(failure.message, /Today's free AI allowance is used up\. It renews at 01:00 your time\./);
  assert.equal(failure.restoreDraft, true);
});

test("refusals before the run started are explained and keep the draft", () => {
  const perMinute = describeChatFailure({ status: 429, code: "model_budget", accepted: false });
  assert.match(perMinute.message, /Wait about a minute/);
  const busy = describeChatFailure({ status: 429, code: "model_capacity", accepted: false });
  assert.match(busy.message, /busy with other requests/);
  const offline = describeChatFailure({ status: 0, code: "network", accepted: false, network: true });
  assert.match(offline.message, /could not be reached/);
  for (const failure of [perMinute, busy, offline]) assert.equal(failure.restoreDraft, true);
});

test("Stop is not an error and does not put the sent text back", () => {
  assert.deepEqual(describeChatFailure({ status: 0, code: "aborted", accepted: true, stopped: true }),
    { message: "Generation stopped.", restoreDraft: false });
});

test("unknown and generic failures never leak raw backend wording", () => {
  for (const code of ["generation_failed", "inference_unavailable", "something_new"]) {
    const failure = describeChatFailure({ status: 0, code, accepted: true });
    assert.equal(failure.message, "The answer was interrupted. Send your message again to retry.");
  }
  assert.match(describeChatFailure({ status: 0, code: "inference_timeout", accepted: true }).message, /took too long/);
  assert.match(describeChatFailure({ status: 401, code: "unauthorized", accepted: false }).message, /session ended/);
});

test("a failed Continue names the button, because there is no message to send again", () => {
  const failures = {
    network: { status: 0, code: "interrupted", accepted: false, network: true }, session: { status: 401, code: "unauthorized", accepted: false },
    faster: { status: 429, code: "model_budget", accepted: false }, busy: { status: 429, code: "model_capacity", accepted: false },
    timeout: { status: 0, code: "inference_timeout", accepted: true }, other: { status: 0, code: "generation_failed", accepted: true },
  };
  const said = locale => Object.fromEntries(Object.entries(failures).map(([name, input]) =>
    [name, describeChatFailure({ ...input, continuing: true }, evening, undefined, locale).message]));
  assert.deepEqual(said("en"), {
    network: "Onesa AI could not be reached. Check your connection, then press Continue again.",
    session: "Your session ended. Sign in with the same account, then press Continue again.",
    faster: "You are sending messages faster than the free plan allows. Wait about a minute, then press Continue again.",
    busy: "Onesa AI is busy with other requests. Wait a few seconds, then press Continue again.",
    timeout: "The answer took too long and was stopped. Press Continue to try again.",
    other: "The answer was interrupted. Press Continue to try again.",
  });
  assert.deepEqual(said("de"), {
    network: "Onesa AI ist nicht erreichbar. Prüfen Sie Ihre Verbindung und klicken Sie dann erneut auf Fortsetzen.",
    session: "Ihre Sitzung ist beendet. Melden Sie sich mit demselben Konto an und klicken Sie dann erneut auf Fortsetzen.",
    faster: "Sie senden Nachrichten schneller, als der kostenlose Tarif erlaubt. Warten Sie etwa eine Minute und klicken Sie dann erneut auf Fortsetzen.",
    busy: "Onesa AI ist gerade mit anderen Anfragen ausgelastet. Warten Sie einige Sekunden und klicken Sie dann erneut auf Fortsetzen.",
    timeout: "Die Antwort hat zu lange gedauert und wurde abgebrochen. Klicken Sie erneut auf Fortsetzen.",
    other: "Die Antwort wurde unterbrochen. Klicken Sie erneut auf Fortsetzen.",
  });
  // A used-up allowance and Stop read the same either way: pressing again at once would not help.
  for (const input of [{ status: 0, code: "model_budget", accepted: true }, { status: 0, code: "aborted", accepted: true, stopped: true }])
    assert.deepEqual(describeChatFailure({ ...input, continuing: true }, evening), describeChatFailure(input, evening));
});

test("the allowance wording follows the API's coarse state and renews at local time", () => {
  const resets_at = "2026-12-11T00:00:00Z";
  assert.equal(describeAllowance({ state: "unmetered", resets_at: null }), null);
  assert.equal(describeAllowance(null), null);
  assert.deepEqual(describeAllowance({ state: "available", resets_at }, "Europe/Berlin"), {
    level: "available",
    summary: "Available today",
    detail: "Everyone shares one free AI allowance. It renews every day at 01:00 your time.",
  });
  assert.equal(describeAllowance({ state: "low", resets_at }, "Europe/Berlin").detail,
    "Today's free AI allowance is running low. It renews at 01:00 your time.");
  const usedUp = describeAllowance({ state: "used_up", resets_at }, "Africa/Harare");
  assert.equal(usedUp.level, "used_up");
  assert.match(usedUp.detail, /^Today's free AI allowance is used up\. It renews at 02:00 your time\./);
});

test("failures and the allowance read in formal German, with the same reset time", () => {
  const evening = new Date("2026-12-10T22:30:00Z");
  assert.equal(
    describeChatFailure({ status: 0, code: "model_budget", accepted: true }, evening, "Europe/Berlin", "de").message,
    "Das kostenlose KI-Kontingent für heute ist aufgebraucht. Es erneuert sich um 01:00 Uhr Ihrer Zeit. Ihre Gespräche und Dokumente bleiben bis dahin verfügbar.");
  assert.equal(describeChatFailure({ status: 0, code: "anything", accepted: true }, evening, undefined, "de").message,
    "Die Antwort wurde unterbrochen. Senden Sie Ihre Nachricht erneut.");
  assert.equal(describeChatFailure({ status: 0, code: "x", accepted: false, stopped: true }, evening, undefined, "de").message,
    "Antwort angehalten.");
  assert.equal(draftRestoredNote("de"), " Ihre Nachricht steht wieder im Eingabefeld.");
  assert.deepEqual(describeAllowance({ state: "low", resets_at: "2026-12-11T00:00:00Z" }, "Europe/Berlin", "de"), {
    level: "low",
    summary: "Heute fast aufgebraucht",
    detail: "Das kostenlose KI-Kontingent für heute ist fast aufgebraucht. Es erneuert sich um 01:00 Uhr Ihrer Zeit.",
  });
  // German wording uses the formal "Sie" and never informal forms.
  const all = ["model_budget", "model_capacity", "inference_timeout", "request_too_large", "session_expired", "other"]
    .map(code => describeChatFailure({ status: 0, code, accepted: false }, evening, undefined, "de").message).join(" ");
  assert.doesNotMatch(all, /\b(du|dich|dein|deine)\b/i);
});
