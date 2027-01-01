// Offline test for the autopilot with a fake X API and a fake LibertAI. Nothing is posted anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "simp-autopilot-")),
  X_BEARER_TOKEN: "test-bearer",
  X_API_KEY: "k", X_API_SECRET: "ks", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts",
  LIBERTAI_API_KEY: "test-key", LIBERTAI_MODEL: "fake-model",
  FUEL_WALLET: "", AUTO_POST_EVERY_MINUTES: "60", MENTION_REPLIES_PER_AUTHOR_PER_DAY: "1",
});
delete process.env.DRAFTER;
delete process.env.AUTOPILOT;

const now = new Date().toISOString();
let mentionsPage = { data: [], meta: { newest_id: "100" } };
const posted = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const json = (body) => ({ ok: true, json: async () => body });
  if (url.includes("api.x.com")) assert.match(init.headers.Authorization, /^OAuth .*oauth_signature="/);
  if (url.endsWith("/2/users/me")) return json({ data: { id: "1", username: "simp_protocol" } });
  if (url.includes("/mentions")) return json(mentionsPage);
  if (url.endsWith("/2/tweets")) {
    posted.push(JSON.parse(init.body));
    return json({ data: { id: `r${posted.length}` } });
  }
  if (url.includes("chat/completions")) {
    return json({ choices: [{ message: { content: '{"skip": false, "reason": "ok", "reply": "host acquired. tasty thread."}' } }] });
  }
  throw new Error("unexpected fetch " + url);
};

const ap = await import("../src/autopilot.js");
const store = await import("../src/store.js");

test("first check sets a baseline; then replies only to new mentions from others, once per author per day", async () => {
  const { checkMentions } = ap;
  assert.equal((await ap.initAutopilot()).username, "simp_protocol");
  await checkMentions({ log: { log() {}, error() {} } }); // first check: baseline only
  assert.equal(store.autopilotState().sinceId, "100"); // baseline, nothing posted
  assert.equal(posted.filter((p) => p.reply).length, 0);

  mentionsPage = {
    data: [
      { id: "104", text: "@simp_protocol again", author_id: "7", created_at: now },
      { id: "103", text: "@simp_protocol look", author_id: "7", created_at: now },
      { id: "102", text: "@simp_protocol sensitive", author_id: "8", created_at: now, possibly_sensitive: true },
      { id: "101", text: "my own post", author_id: "1", created_at: now },
    ],
    includes: { users: [{ id: "7", username: "fan" }, { id: "8", username: "other" }, { id: "1", username: "simp_protocol" }] },
    meta: { newest_id: "104" },
  };
  const r = await checkMentions({ log: { log() {}, error() {} } });
  assert.equal(r.replied, 1);
  const replies = posted.filter((p) => p.reply);
  assert.deepEqual(replies.map((p) => p.reply.in_reply_to_tweet_id), ["103"]); // oldest first; 104 hits the per-author limit
  assert.equal(store.getPost("103").status, "posted"); // shows on the public site as a host
  assert.equal(store.autopilotState().sinceId, "104");

  const again = await checkMentions({ log: { log() {}, error() {} } });
  assert.equal(again.replied, 0); // same page again: already replied / limit
});

test("timeline post goes out once per interval, not as a reply", async () => {
  const id = await ap.maybeTimelinePost({ log: { log() {} } });
  assert.ok(id);
  const last = posted.at(-1);
  assert.equal(last.reply, undefined);
  assert.equal(last.text, "host acquired. tasty thread.");
  assert.equal(await ap.maybeTimelinePost({ log: { log() {} } }), null); // too soon
});
