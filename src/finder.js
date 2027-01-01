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

export async function findPosts({ perSearch = config.postsPerSearch } = {}) {
  if (running) return { added: 0, note: "A search is already running." };
  running = true;
  try {
    let added = 0;
    let skippedByFilter = 0;
    let note;
    const queries = config.demo ? ["demo"] : config.searchQueries;

    for (const query of queries) {
      const budgetLeft = config.maxReadsPerDay - store.today().postReads;
      if (budgetLeft < 10) {
        note = "Daily X read budget reached (MAX_POST_READS_PER_DAY).";
        break;
      }
      const { posts, userCount } = config.demo
        ? demoSearch()
        : await searchRecent(query, Math.max(10, Math.min(perSearch, budgetLeft)));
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
    await draftPending(); // also retries drafts left over from before
    return { added, skippedByFilter, note };
  } finally {
    running = false;
  }
}

// Drafts queued posts a few at a time, so a big batch fills the queue quickly.
export async function draftPending() {
  const queue = store.listPosts(["drafting"]).map((p) => p.id);
  const worker = async () => {
    while (queue.length) await draftOne(queue.shift());
  };
  await Promise.all(Array.from({ length: Math.min(config.draftConcurrency, queue.length) }, worker));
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
