// Finds candidate posts, filters them, and queues a draft reply for each.
import fs from "node:fs";
import { config } from "./config.js";
import * as store from "./store.js";
import { searchRecent } from "./x.js";
import { draftReply } from "./drafter.js";

let running = false;

function demoSearch() {
  const posts = JSON.parse(fs.readFileSync("fixtures/sample-posts.json", "utf8"));
  return { posts, userCount: posts.length };
}

export async function findPosts() {
  if (running) return { added: 0, note: "A search is already running." };
  running = true;
  try {
    let added = 0;
    let skippedByFilter = 0;
    const queries = config.demo ? ["demo"] : config.searchQueries;

    for (const query of queries) {
      const budgetLeft = config.maxReadsPerDay - store.today().postReads;
      if (budgetLeft < 10) {
        return { added, skippedByFilter, note: "Daily X read budget reached (MAX_POST_READS_PER_DAY)." };
      }
      const { posts, userCount } = config.demo
        ? demoSearch()
        : await searchRecent(query, Math.min(config.postsPerSearch, budgetLeft));
      if (!config.demo) store.addReads(posts.length, userCount);

      for (const post of posts) {
        if (store.hasSeen(post.id)) continue;
        store.markSeen(post.id);
        if (post.likes < config.minLikes || post.sensitive || post.author.protected) {
          skippedByFilter++;
          continue;
        }
        store.addPost({ ...post, query: post.topic ?? query, status: "drafting" });
        added++;
      }
    }
    await draftPending();
    return { added, skippedByFilter };
  } finally {
    running = false;
  }
}

export async function draftPending() {
  for (const post of store.listPosts(["drafting"])) {
    await draftOne(post.id);
  }
}

export async function draftOne(id) {
  const post = store.getPost(id);
  if (!post) return undefined;
  try {
    const draft = await draftReply(post);
    return store.updatePost(id, {
      status: draft.skip ? "auto_skipped" : "ready",
      draft: draft.reply,
      reason: draft.reason,
      error: undefined,
    });
  } catch (err) {
    return store.updatePost(id, { status: "error", error: err.message });
  }
}
