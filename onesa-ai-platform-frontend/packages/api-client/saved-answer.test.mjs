import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { answeredSince, askedAgain, citedDocuments, continueRequest, isShortened } from "./saved-answer.ts";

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

test("a question without an answer is looked up before it is sent again", () => {
  const chat = (...turns) => turns.map((turn, n) => ({ id: `${n}`, role: turn.startsWith("?") ? "user" : "assistant", content: { text: turn.replace("?", "") } }));
  const open = chat("?Plan", "Half", "?Costs");
  assert.equal(askedAgain(open, " Costs ", false), true);
  assert.equal(askedAgain(open, "Dates", false), false, "another question");
  assert.equal(askedAgain(open, "Go on", true), true);
  for (const chatWithoutOpenQuestion of [[], chat("?Plan", "Half")]) for (const continuing of [true, false])
    assert.equal(askedAgain(chatWithoutOpenQuestion, "Plan", continuing), false);

  const answered = chat("?Plan", "Half", "?Costs", "Ten");
  for (const continuing of [true, false]) {
    assert.equal(answeredSince(answered, open, "Costs", continuing), true);
    assert.equal(answeredSince(open, open, "Costs", continuing), false, "still without an answer");
  }
  // Written on another device meanwhile: Continue no longer fits the newest answer, a question of one's own still does.
  assert.equal(answeredSince(chat("?Plan", "Half", "?Costs", "Ten", "?Dates", "May"), open, "Costs", false), false);
  assert.equal(answeredSince(chat("?Plan", "Half", "?Dates", "May"), open, "Go on", true), true);
  // A chat that could not be read shows nothing; an older answer is not taken for the one to this question.
  assert.equal(answeredSince(open, [], "Costs", false), false);
  assert.equal(answeredSince(answered, [], "Costs", false), true);
});

test("passages are grouped by document, in reading order, and keep their text untouched", () => {
  const passage = (document_id, title, chunk, text) => ({ document_id, title, chunk, text, distance: 0.1 });
  const documents = citedDocuments([
    passage("a", "Handbook.pdf", 4, "<b>Later</b> **words**"), passage("b", "Notes.txt", 0, "Only one"), passage("a", "Handbook.pdf", 1, "Earlier"),
  ]);
  assert.deepEqual(documents.map(({ id, title, passages }) => [id, title, passages.map(({ text }) => text)]), [
    ["a", "Handbook.pdf", ["Earlier", "<b>Later</b> **words**"]], ["b", "Notes.txt", ["Only one"]],
  ]);
  // Two documents may share a name; they stay apart.
  assert.equal(citedDocuments([passage("a", "Same.pdf", 0, "1"), passage("b", "Same.pdf", 0, "2")]).length, 2);
  for (const nothing of [undefined, null, "text", [null, 7, {}, { document_id: "a", title: "No text" }]])
    assert.deepEqual(citedDocuments(nothing), []);
});
