import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { continueRequest, isShortened } from "./saved-answer.ts";

test("only an answer that the service marked counts as shortened", () => {
  assert.equal(isShortened({ text: "Half", truncated: true }), true);
  for (const content of [{ text: "Whole" }, { text: "Whole", truncated: false }, { text: "Whole", truncated: "true" }])
    assert.equal(isShortened(content), false);
});

test("the API knows the words that Continue sends", async () => {
  const api = await readFile(new URL("../../../onesa-ai-platform-backend/app/chat.py", import.meta.url), "utf8");
  const known = /CONTINUE_REQUESTS = \(([\s\S]*?)\n\)/.exec(api)[1];
  for (const locale of ["en", "de"]) assert.ok(known.includes(`"${continueRequest(locale)}"`), locale);
});
