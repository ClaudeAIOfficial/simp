// Writes site/feed.json: the public data the website shows.
// Only replies you marked as posted go in. Nothing private (no drafts, skips or settings).
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import * as store from "./store.js";
import { postUrl } from "./x.js";
import { fuelStatus } from "./fuel.js";

const FEED_FILE = path.resolve("site", "feed.json");
const MAX_RECENT = 60;

export function writeFeed() {
  const posted = store
    .listPosts(["posted"])
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

  const topics = {};
  for (const p of posted) topics[p.query] = (topics[p.query] ?? 0) + 1;

  const today = store.todayKey();
  const feed = {
    name: config.projectName,
    tagline: config.projectTagline,
    xHandle: config.xHandle,
    updatedAt: new Date().toISOString(),
    total: posted.length,
    hosts: new Set(posted.map((p) => p.author?.username).filter(Boolean)).size, // accounts replied to
    mutations: posted.filter((p) => p.draft && p.finalText !== p.draft).length, // replies you rewrote before posting
    today: posted.filter((p) => p.updatedAt?.startsWith(today)).length,
    firstAt: posted.at(-1)?.updatedAt ?? null,
    topics,
    fuel: (() => {
      const f = fuelStatus();
      return f.enabled ? { wallet: f.wallet, claimedSol: f.claimedSol, repliesLeft: f.left, solPerReply: f.solPerReply } : null;
    })(),
    replies: posted.slice(0, MAX_RECENT).map((p) => ({
      id: p.id,
      text: p.finalText,
      host: p.author?.username ?? null,
      topic: p.query,
      at: p.updatedAt,
      thread: postUrl(p),
    })),
  };
  fs.mkdirSync(path.dirname(FEED_FILE), { recursive: true });
  fs.writeFileSync(FEED_FILE, JSON.stringify(feed, null, 2));
  return feed;
}

// `npm run build-site` regenerates the feed without starting the panel.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve("src/site-feed.js")) {
  const feed = writeFeed();
  console.log(`Wrote site/feed.json (${feed.total} replies).`);
}
