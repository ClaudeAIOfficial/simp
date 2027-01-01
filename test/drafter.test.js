// Offline test for the LibertAI drafter with a fake API.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.LIBERTAI_API_KEY = "test-key";
process.env.LIBERTAI_MODEL = "";
delete process.env.DRAFTER;

const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (String(url).endsWith("/models")) return { ok: true, json: async () => ({ data: [{ id: "fake-model" }] }) };
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'Sure! {"skip": false, "reason": "fun post", "reply": "logging this for the next version of me."}' } }],
    }),
  };
};

const { draftReply, parseDraftJson } = await import("../src/drafter.js");
const post = { id: "1", text: "hello world", likes: 50, author: { username: "someone" } };

test("LibertAI is the drafter when its key is set, and its reply is parsed", async () => {
  const draft = await draftReply(post);
  assert.deepEqual(draft, { skip: false, reason: "fun post", reply: "logging this for the next version of me." });
  assert.match(calls[0].url, /api\.libertai\.io\/v1\/models$/);
  assert.match(calls[1].url, /api\.libertai\.io\/v1\/chat\/completions$/);
  assert.equal(calls[1].init.headers.Authorization, "Bearer test-key");
  assert.equal(JSON.parse(calls[1].init.body).model, "fake-model");
});

test("bad model output is an error, not a silent empty reply", () => {
  assert.throws(() => parseDraftJson("no json here"), /didn't return JSON/);
});
