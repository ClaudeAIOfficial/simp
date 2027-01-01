// X API access.
// - Search (Bearer token): finds posts for the approval queue. Replies to those are posted by you on x.com
//   (see replyIntentUrl): automated replies to people who never engaged with the account break X's rules,
//   and since Feb 2026 the API rejects them.
// - Posting (OAuth 1.0a user keys): only the account's own timeline posts, and replies to people who
//   @mention the account or reply to it. Used by src/autopilot.js.
import crypto from "node:crypto";
import { config } from "./config.js";

export async function searchRecent(query, maxResults) {
  const url = new URL("https://api.x.com/2/tweets/search/recent");
  url.searchParams.set("query", `${query} -is:retweet -is:reply lang:en`);
  url.searchParams.set("max_results", String(Math.min(100, Math.max(10, maxResults))));
  url.searchParams.set("sort_order", "relevancy"); // popular posts first, so fewer reads are wasted on posts with no likes
  url.searchParams.set("tweet.fields", "created_at,public_metrics,author_id,possibly_sensitive");
  url.searchParams.set("expansions", "author_id");
  url.searchParams.set("user.fields", "username,name,protected");

  const res = await fetch(url, { headers: { Authorization: `Bearer ${config.xBearer}` } });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`X search failed (${res.status}): ${detail}`);
  }
  const body = await res.json();
  const users = new Map((body.includes?.users ?? []).map((u) => [u.id, u]));
  const posts = (body.data ?? []).map((t) => {
    const user = users.get(t.author_id) ?? {};
    return {
      id: t.id,
      text: t.text,
      createdAt: t.created_at,
      likes: t.public_metrics?.like_count ?? 0,
      replies: t.public_metrics?.reply_count ?? 0,
      sensitive: Boolean(t.possibly_sensitive),
      author: { username: user.username ?? "unknown", name: user.name ?? "", protected: Boolean(user.protected) },
    };
  });
  return { posts, userCount: users.size };
}

export const postUrl = (post) => `https://x.com/${post.author.username}/status/${post.id}`;

// Opens X's own reply box with the text filled in. You press Reply there yourself.
export function replyIntentUrl(postId, text) {
  const url = new URL("https://x.com/intent/tweet");
  url.searchParams.set("in_reply_to", postId);
  url.searchParams.set("text", text);
  return url.toString();
}

// ---------- Signed requests as the account (OAuth 1.0a, HMAC-SHA1) ----------

const enc = (v) => encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// Builds the Authorization header. `params` = query (and form) parameters that are part of the signature.
// A JSON body is not signed, per the OAuth 1.0a spec. `fixed` lets tests pin the nonce and timestamp.
export function oauthHeader(method, baseUrl, params, keys, fixed = {}) {
  const oauth = {
    oauth_consumer_key: keys.apiKey,
    oauth_nonce: fixed.nonce ?? crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: fixed.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_token: keys.accessToken,
    oauth_version: "1.0",
  };
  const all = Object.entries({ ...params, ...oauth })
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const base = [method.toUpperCase(), enc(baseUrl), enc(all)].join("&");
  const signingKey = `${enc(keys.apiSecret)}&${enc(keys.accessSecret)}`;
  oauth.oauth_signature = crypto.createHmac("sha1", signingKey).update(base).digest("base64");
  return "OAuth " + Object.keys(oauth).sort().map((k) => `${enc(k)}="${enc(oauth[k])}"`).join(", ");
}

export class XApiError extends Error {
  constructor(status, detail) {
    super(`X API error ${status}: ${detail}`);
    this.status = status;
  }
}

async function signed(method, baseUrl, { query = {}, json } = {}) {
  const url = new URL(baseUrl);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: oauthHeader(method, baseUrl, query, config.xUserKeys),
      ...(json ? { "Content-Type": "application/json" } : {}),
    },
    body: json ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new XApiError(res.status, (await res.text()).slice(0, 300));
  return res.json();
}

export async function getMe() {
  const body = await signed("GET", "https://api.x.com/2/users/me");
  return { id: body.data.id, username: body.data.username };
}

// Posts as the account. `replyTo` only for people who mentioned or replied to it.
export async function createPost(text, replyTo) {
  const body = await signed("POST", "https://api.x.com/2/tweets", {
    json: { text, ...(replyTo ? { reply: { in_reply_to_tweet_id: replyTo } } : {}) },
  });
  return body.data.id;
}

// New posts that @mention the account (this includes replies to it), oldest first.
export async function getMentions(userId, sinceId) {
  const query = {
    max_results: "50",
    "tweet.fields": "author_id,created_at,possibly_sensitive,referenced_tweets",
    expansions: "author_id,referenced_tweets.id,referenced_tweets.id.author_id",
    "user.fields": "username,protected",
  };
  if (sinceId) query.since_id = sinceId;
  const body = await signed("GET", `https://api.x.com/2/users/${userId}/mentions`, { query });
  const users = new Map((body.includes?.users ?? []).map((u) => [u.id, u]));
  const tweets = new Map((body.includes?.tweets ?? []).map((t) => [t.id, t]));
  const mentions = (body.data ?? []).map((t) => {
    const user = users.get(t.author_id) ?? {};
    const parentRef = t.referenced_tweets?.find((r) => r.type === "replied_to" || r.type === "quoted");
    const parent = parentRef && tweets.get(parentRef.id);
    return {
      id: t.id,
      text: t.text,
      createdAt: t.created_at,
      authorId: t.author_id,
      sensitive: Boolean(t.possibly_sensitive),
      author: { username: user.username ?? "unknown", protected: Boolean(user.protected) },
      parent: parent ? { id: parent.id, text: parent.text, authorId: parent.author_id, author: users.get(parent.author_id)?.username ?? "unknown" } : null,
    };
  });
  return { mentions: mentions.reverse(), newestId: body.meta?.newest_id ?? null, reads: mentions.length, userReads: users.size };
}
