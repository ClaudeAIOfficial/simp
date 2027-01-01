// Autopilot: what the account is allowed to do on its own under X's automation rules.
// 1. Replies to people who @mention the account or reply to it (they asked for it).
// 2. Original posts on its own timeline.
// It never replies to anyone who didn't engage with the account first: those stay in the approval queue.
import { config } from "./config.js";
import * as store from "./store.js";
import { createPost, getMe, getMentions, XApiError } from "./x.js";
import { draftMentionReply, draftTimelinePost } from "./drafter.js";
import { fuelStatus, hasFuel, useFuel } from "./fuel.js";

const MAX_MENTION_AGE_MS = 24 * 3600_000;

export const autopilotEnabled = () =>
  !config.autopilotOff && !config.demo && Object.values(config.xUserKeys).every(Boolean);

const status = { running: false, me: null, lastError: null, pausedUntil: 0 };

export function autopilotStatus() {
  const s = store.autopilotState();
  const day = s.days[store.todayKey()] ?? { replies: 0, posts: 0 };
  return {
    enabled: autopilotEnabled(),
    running: status.running,
    account: status.me?.username ?? null,
    repliesToday: day.replies,
    postsToday: day.posts,
    replyCap: config.mentionRepliesPerDay,
    postCap: config.autoPostsPerDay,
    lastPostAt: s.lastPostAt,
    lastError: status.lastError,
    pausedUntil: status.pausedUntil > Date.now() ? new Date(status.pausedUntil).toISOString() : null,
    missingKeys: Object.entries(config.xUserKeys).filter(([, v]) => !v).map(([k]) => k),
  };
}

// 401/403 = wrong keys or the app is still read-only: pause instead of hammering X.
function handleError(label, err, log) {
  status.lastError = `${label}: ${err.message}`.slice(0, 300);
  log.error(`Autopilot ${status.lastError}`);
  if (err instanceof XApiError && [401, 403, 429].includes(err.status)) {
    const minutes = err.status === 429 ? 15 : 10;
    status.pausedUntil = Date.now() + minutes * 60_000;
    if (err.status !== 429) {
      status.lastError += " (check that the X app is set to Read and write and that the access token was regenerated after that)";
    }
  }
}

const paused = () => status.pausedUntil > Date.now();

// Skip reasons for a mention, or null to reply.
export function mentionSkipReason(m, { meId, repliedIds, authorCountToday, now = Date.now() }) {
  if (m.authorId === meId) return "own post";
  if (repliedIds.has(m.id)) return "already replied";
  if (m.author.protected) return "protected account";
  if (m.sensitive) return "marked sensitive";
  if (now - new Date(m.createdAt).getTime() > MAX_MENTION_AGE_MS) return "older than a day";
  if ((authorCountToday[m.authorId] ?? 0) >= config.perAuthorPerDay) return "author hit the daily limit";
  return null;
}

export async function checkMentions({ onPosted = () => {}, log = console } = {}) {
  if (paused()) return { replied: 0, note: "paused" };
  const s = store.autopilotState();
  const { mentions, newestId, reads, userReads } = await getMentions(status.me.id, s.sinceId);
  if (reads) store.addReads(reads, userReads);

  // First run: remember where we are instead of answering the whole backlog.
  if (!s.sinceId) {
    store.updateAutopilot({ sinceId: newestId ?? "0" });
    return { replied: 0, note: "baseline set" };
  }

  let replied = 0;
  for (const m of mentions) {
    const day = store.autopilotDay();
    if (day.replies >= config.mentionRepliesPerDay) break;
    if (!hasFuel()) { log.log("Autopilot: out of fuel, mention replies wait for more fees."); break; }
    const skip = mentionSkipReason(m, {
      meId: status.me.id,
      repliedIds: new Set(s.repliedIds),
      authorCountToday: day.perAuthor,
    });
    store.updateAutopilot({ sinceId: m.id });
    if (skip) continue;

    const text = m.text.replace(new RegExp(`@${status.me.username}\\b`, "gi"), "").trim();
    const draft = await draftMentionReply({ ...m, text: text || "(just the tag)" });
    if (draft.skip || !draft.reply) {
      store.audit({ action: "auto_skipped_mention", postId: m.id, author: m.author.username, reason: draft.reason });
      continue;
    }
    const reply = draft.reply.length > 280 ? draft.reply.slice(0, 277).trimEnd() + "..." : draft.reply;
    const replyId = await createPost(reply, m.id);
    useFuel(+1);
    store.recordAutoReply(m, reply, replyId);
    store.audit({ action: "auto_replied", postId: m.id, author: m.author.username, text: reply, replyId, reason: "they tagged or replied to the account" });
    log.log(`Autopilot: replied to @${m.author.username} (they tagged the account).`);
    replied++;
  }
  if (newestId) store.updateAutopilot({ sinceId: newestId });
  if (replied) onPosted();
  return { replied };
}

export async function maybeTimelinePost({ log = console } = {}) {
  if (paused() || config.autoPostEveryMinutes <= 0) return null;
  const s = store.autopilotState();
  if (s.lastPostAt && Date.now() - new Date(s.lastPostAt).getTime() < config.autoPostEveryMinutes * 60_000) return null;
  if (store.autopilotDay().posts >= config.autoPostsPerDay) return null;

  const posted = store.listPosts(["posted"]);
  const f = fuelStatus();
  const draft = await draftTimelinePost({
    hosts: new Set(posted.map((p) => p.author?.username).filter(Boolean)).size,
    replies: posted.length,
    claimedSol: f.enabled ? f.claimedSol : 0,
    topics: [...new Set(posted.slice(-20).map((p) => p.query).filter(Boolean))].slice(0, 5),
    recent: s.recentPosts.slice(-8),
  });
  const text = (draft.reply || "").trim();
  if (!text || s.recentPosts.includes(text)) return null;
  const final = text.length > 280 ? text.slice(0, 277).trimEnd() + "..." : text;
  const id = await createPost(final);
  store.recordTimelinePost(final, id);
  store.audit({ action: "auto_posted", postId: id, text: final });
  log.log("Autopilot: posted to the timeline.");
  return id;
}

// Looks up which account the keys belong to. Needed before reading mentions.
export async function initAutopilot() {
  status.me = await getMe();
  return status.me;
}

export async function startAutopilot({ onPosted, log = console } = {}) {
  if (!autopilotEnabled()) {
    if (!config.autopilotOff && !config.demo) {
      log.log(`Autopilot off: add ${autopilotStatus().missingKeys.map((k) => ({ apiKey: "X_API_KEY", apiSecret: "X_API_SECRET", accessToken: "X_ACCESS_TOKEN", accessSecret: "X_ACCESS_SECRET" })[k]).join(", ")} to .env.`);
    }
    return;
  }
  try {
    await initAutopilot();
  } catch (err) {
    handleError("sign-in check failed", err, log);
    setTimeout(() => startAutopilot({ onPosted, log }), 10 * 60_000);
    return;
  }
  status.running = true;
  log.log(`Autopilot on as @${status.me.username}: replies to tags every ${config.mentionPollSeconds}s, own posts every ${config.autoPostEveryMinutes} min.`);

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await checkMentions({ onPosted, log }); status.lastError = null; }
    catch (err) { handleError("mention check failed", err, log); }
    try { await maybeTimelinePost({ log }); }
    catch (err) { handleError("timeline post failed", err, log); }
    busy = false;
  };
  tick();
  setInterval(tick, config.mentionPollSeconds * 1000);
}
