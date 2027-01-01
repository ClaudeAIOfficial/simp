// Read-only X API access: recent search. This app never posts through the API.
// Since Feb 2026 the X API only allows replies to people who @mention or quote you,
// so replies are posted by you on x.com (see replyIntentUrl).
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
