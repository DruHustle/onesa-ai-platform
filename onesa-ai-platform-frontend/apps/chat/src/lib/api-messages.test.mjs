import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { germanApiMessages, localizeApiMessage } from "./api-messages.ts";

const backend = new URL("../../../../../onesa-ai-platform-backend/app/", import.meta.url);
// Operator areas that are switched off in production keep their English messages.
const operatorOnly = /^(cyber|twin|industrial|evaluation|mcp|collector)/;

/** Every literal message passed to fail(status, code, message) or IdentityError(code, message) in customer-facing modules. */
function customerMessages() {
  const messages = new Set();
  const call = /\b(?:fail\(\s*[^,()]+,|IdentityError\()\s*"[a-z_]+"\s*,\s*((?:"(?:[^"\\]|\\.)*"\s*)+)/g;
  for (const name of readdirSync(backend)) {
    if (!name.endsWith(".py") || operatorOnly.test(name)) continue;
    for (const match of readFileSync(new URL(name, backend), "utf8").matchAll(call))
      messages.add([...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(part => part[1]).join(""));
  }
  return [...messages].sort();
}

test("every customer-facing API error message has German wording", () => {
  const messages = customerMessages();
  assert.ok(messages.length > 80, `found only ${messages.length} messages; the extraction pattern may be broken`);
  assert.deepEqual(messages.filter(message => !(message in germanApiMessages)), []);
});

test("German API wording is formal and unknown messages stay readable", () => {
  for (const german of Object.values(germanApiMessages))
    assert.doesNotMatch(german, /\b(du|dich|dir|dein|deine|deinen|deinem|deiner)\b/i, german);
  assert.equal(localizeApiMessage("Trip not found", "de"), "Reise nicht gefunden");
  assert.equal(localizeApiMessage("Trip not found", "en"), "Trip not found");
  assert.equal(localizeApiMessage("A brand-new server message", "de"), "A brand-new server message");
});
