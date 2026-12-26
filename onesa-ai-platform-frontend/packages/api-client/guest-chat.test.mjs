import { test } from "node:test";
import assert from "node:assert/strict";
import { describeGuestFailure, guestRequest, recentTurns, renewalTime, usedUp } from "./guest-chat.ts";

const turn = (role, text = role) => ({ id: crypto.randomUUID(), role, text });
const talk = count => Array.from({ length: count }, (_, index) => turn(index % 2 ? "assistant" : "user", String(index)));

test("a request carries the newest turns and starts with a question", () => {
  assert.equal(recentTurns(talk(3)).length, 3);
  const long = recentTurns(talk(41));
  assert.ok(long.length <= 16);
  assert.equal(long[0].role, "user");
  assert.equal(long.at(-1).text, "40");
});

test("long answers drop out before the question does", () => {
  const kept = recentTurns([turn("user", "a".repeat(4000)), turn("assistant", "b".repeat(9000)), turn("user", "c".repeat(4000))]);
  assert.deepEqual(kept.map(item => item.text[0]), ["c"]);
});

test("limits offer sign-in only where signing in helps", () => {
  const describe = (code, locale = "en") => describeGuestFailure({ status: 429, code }, locale, "01:00");
  assert.deepEqual([describe("guest_limit").signIn, describe("guest_allowance").signIn], [true, true]);
  assert.match(describe("guest_limit").text, /Sign in to keep going, or come back after 01:00/);
  assert.match(describe("guest_limit", "de").text, /Melden Sie sich an, um weiterzumachen, oder kommen Sie nach 01:00 Uhr wieder/);
  for (const code of ["guest_rejected", "origin_rejected", "not_found"]) assert.equal(describe(code).signIn, true, code);
  assert.deepEqual(["model_budget", "guest_allowance", null, undefined].map(reason => usedUp(reason).code),
    ["model_budget", "guest_allowance", "guest_allowance", "guest_allowance"]);
  for (const code of ["model_budget", "model_capacity", "inference_timeout", "request_failed"])
    assert.equal(describe(code).signIn, false, code);
});

test("a request holds only roles and text", () => {
  assert.deepEqual(guestRequest([{ ...turn("user", "Hello"), shortened: true }]), { messages: [{ role: "user", content: "Hello" }] });
});

test("the renewal is midnight UTC in local time", () => {
  const now = new Date("2026-12-31T22:30:00Z"), reset = new Date("2027-01-01T00:00:00Z");
  assert.equal(renewalTime(now), reset.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
});

test("a stored answer without text never blocks later questions", () => {
  assert.deepEqual(guestRequest([turn("user", "Hi"), turn("assistant", "\n"), turn("user", "x")]).messages.map(item => item.content), ["Hi", "x"]);
});
