import { test } from "node:test";
import assert from "node:assert/strict";
import { readTurns, writeTurns } from "./guest-chat.ts";

test("the conversation is kept for the tab only and damaged data is ignored", () => {
  const held = new Map();
  globalThis.sessionStorage = {
    getItem: key => held.get(key) ?? null, setItem: (key, value) => held.set(key, value), removeItem: key => held.delete(key),
  };
  const turns = ["user", "assistant"].map((role, index) => ({ id: String(index), role, text: role }));
  writeTurns(turns);
  assert.deepEqual(readTurns(), turns);
  writeTurns([]);
  assert.equal(held.size, 0);
  for (const damaged of ["{", "{}", "[1]", '[{"id":"a","role":"system","text":"x"}]']) {
    held.set("onesa.ai.guest-chat", damaged);
    assert.deepEqual(readTurns(), []);
  }
  delete globalThis.sessionStorage;
  assert.deepEqual(readTurns(), []);
  writeTurns(turns);
});
