// All settings come from .env (see .env.example). Nothing secret is hardcoded.
const num = (value, fallback) =>
  value === undefined || value === "" || Number.isNaN(Number(value)) ? fallback : Number(value);

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

const xBearer = process.env.X_BEARER_TOKEN ?? "";

export const config = {
  // Branding: used by the reply drafter, the admin panel and the public site.
  projectName: process.env.PROJECT_NAME || "SIMP",
  projectTagline: process.env.PROJECT_TAGLINE || "Self-Improving Meme Parasite",
  xHandle: (process.env.X_HANDLE ?? "").replace(/^@/, ""),

  host: process.env.HOST || "127.0.0.1", // local only by default
  port: num(process.env.PORT, 3000),
  adminPassword: process.env.ADMIN_PASSWORD ?? "",

  // X (read-only: the app only searches; you post replies yourself on x.com)
  xBearer,
  demo: process.argv.includes("--demo") || process.env.DEMO === "1" || !xBearer,
  searchQueries: (process.env.SEARCH_QUERIES ?? "AI agents|video games|tech news|internet culture")
    .split("|")
    .map((q) => q.trim())
    .filter(Boolean),
  postsPerSearch: clamp(num(process.env.POSTS_PER_SEARCH, 20), 10, 100),
  maxReadsPerDay: num(process.env.MAX_POST_READS_PER_DAY, 300),
  minLikes: num(process.env.MIN_LIKES, 20),
  findEveryMinutes: num(process.env.FIND_EVERY_MINUTES, 0), // 0 = only when you press "Find posts"

  // Human approval limits
  dailyReplyCap: num(process.env.DAILY_REPLY_CAP, 30),

  // Reply drafter
  drafter: process.env.DRAFTER || "claude", // "claude" or "mock" (no API calls, for testing)
  model: process.env.CLAUDE_MODEL || "claude-opus-5-6",
  effort: process.env.CLAUDE_EFFORT || "medium",
};

// Reported X API pay-per-use rates, for the cost estimate on the panel.
export const X_COST = { perPostRead: 0.005, perUserRead: 0.01 };
