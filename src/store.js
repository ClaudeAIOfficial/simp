// Tiny JSON-file store. One process, low volume: no database needed.
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.log");
const MAX_SEEN = 20000;

fs.mkdirSync(DATA_DIR, { recursive: true });

const empty = () => ({ posts: {}, seen: [], usage: {} });
let db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, "utf8")) : empty();
let seen = new Set(db.seen);

function save() {
  db.seen = [...seen].slice(-MAX_SEEN);
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

export const dataDir = DATA_DIR;

export const todayKey = () => new Date().toISOString().slice(0, 10);

export function today() {
  const key = todayKey();
  db.usage[key] ??= { postReads: 0, userReads: 0, opened: 0, posted: 0 };
  return db.usage[key];
}

export function addReads(posts, users) {
  const u = today();
  u.postReads += posts;
  u.userReads += users;
  save();
}

export function hasSeen(id) {
  return seen.has(id);
}

export function markSeen(id) {
  seen.add(id);
}

export function addPost(post) {
  db.posts[post.id] = { ...post, foundAt: new Date().toISOString() };
  save();
}

export function getPost(id) {
  return db.posts[id];
}

export function updatePost(id, changes) {
  const post = db.posts[id];
  if (!post) return undefined;
  Object.assign(post, changes, { updatedAt: new Date().toISOString() });
  save();
  return post;
}

export function listPosts(statuses) {
  return Object.values(db.posts)
    .filter((p) => statuses.includes(p.status))
    .sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
}

export function adjustToday(field, delta) {
  const u = today();
  u[field] = Math.max(0, u[field] + delta);
  save();
}

// Append-only record of every human decision: who approved what, and when.
export function audit(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  fs.appendFileSync(AUDIT_FILE, line + "\n");
}

export function readAudit(limit = 50) {
  if (!fs.existsSync(AUDIT_FILE)) return [];
  return fs
    .readFileSync(AUDIT_FILE, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .slice(-limit)
    .map((l) => JSON.parse(l))
    .reverse();
}

// ---------- Autopilot (replies to people who tagged the account, and its own posts) ----------

export function autopilotState() {
  db.autopilot ??= { sinceId: null, repliedIds: [], recentPosts: [], lastPostAt: null, days: {} };
  return db.autopilot; // live object
}

export function updateAutopilot(changes) {
  Object.assign(autopilotState(), changes);
  save();
}

export function autopilotDay() {
  const s = autopilotState();
  s.days[todayKey()] ??= { replies: 0, posts: 0, perAuthor: {} };
  return s.days[todayKey()];
}

export function recordAutoReply(mention, reply, replyId) {
  const s = autopilotState();
  const day = autopilotDay();
  const now = new Date().toISOString();
  db.posts[mention.id] = {
    id: mention.id,
    text: mention.text,
    author: mention.author,
    likes: 0,
    query: "tagged",
    source: "mention",
    status: "posted",
    draft: reply,
    finalText: reply,
    replyId,
    foundAt: now,
    updatedAt: now,
  };
  s.repliedIds = [...s.repliedIds, mention.id].slice(-5000);
  day.replies++;
  day.perAuthor[mention.authorId] = (day.perAuthor[mention.authorId] ?? 0) + 1;
  save();
}

export function recordTimelinePost(text, id) {
  const s = autopilotState();
  s.recentPosts = [...s.recentPosts, text].slice(-30);
  s.lastPostAt = new Date().toISOString();
  s.lastPostId = id;
  autopilotDay().posts++;
  save();
}
