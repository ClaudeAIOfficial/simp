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
  startupPostsPerSearch: clamp(num(process.env.STARTUP_POSTS_PER_SEARCH, 100), 0, 100), // big first batch when the panel starts; 0 = off
  findEveryMinutes: num(process.env.FIND_EVERY_MINUTES, 30), // then a smaller search this often; 0 = only the button
  draftConcurrency: clamp(num(process.env.DRAFT_CONCURRENCY, 4), 1, 16), // drafts written at the same time

  // Autopilot: the account's own posts and replies to people who tag it. Needs all four user keys
  // (X app set to "Read and write"). AUTOPILOT=0 turns it off.
  xUserKeys: {
    apiKey: process.env.X_API_KEY ?? "",
    apiSecret: process.env.X_API_SECRET ?? "",
    accessToken: process.env.X_ACCESS_TOKEN ?? "",
    accessSecret: process.env.X_ACCESS_SECRET ?? "",
  },
  autopilotOff: process.env.AUTOPILOT === "0",
  mentionPollSeconds: Math.max(15, num(process.env.MENTION_POLL_SECONDS, 60)),
  mentionRepliesPerDay: num(process.env.MENTION_REPLIES_PER_DAY, 100),
  perAuthorPerDay: num(process.env.MENTION_REPLIES_PER_AUTHOR_PER_DAY, 3), // stops reply loops with other bots
  autoPostEveryMinutes: num(process.env.AUTO_POST_EVERY_MINUTES, 180), // own timeline posts; 0 = off
  autoPostsPerDay: num(process.env.AUTO_POSTS_PER_DAY, 8),

  // Human approval limits
  dailyReplyCap: num(process.env.DAILY_REPLY_CAP, 30),

  // Reply drafter
  drafter: process.env.DRAFTER || (process.env.LIBERTAI_API_KEY ? "libertai" : "claude"), // "libertai", "claude" or "mock"
  libertaiKey: process.env.LIBERTAI_API_KEY ?? "",
  libertaiBaseUrl: process.env.LIBERTAI_BASE_URL || "https://api.libertai.io/v1",
  libertaiModel: process.env.LIBERTAI_MODEL ?? "", // empty = first model LibertAI lists
  model: process.env.CLAUDE_MODEL || "claude-opus-5-6",
  effort: process.env.CLAUDE_EFFORT || "medium",

  // Fuel: claimed pump.fun creator fees decide how many replies you can approve.
  // Leave FUEL_WALLET empty to turn fuel off (then only DAILY_REPLY_CAP applies).
  // The private key is read only inside src/fuel.js, never stored here.
  fuelWallet: (process.env.FUEL_WALLET ?? "").trim(),
  feeShareMint: (process.env.FEE_SHARE_MINT ?? "").trim(), // coin whose pump.fun fee sharing pays FUEL_WALLET
  solanaRpc: process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
  solPerReply: num(process.env.SOL_PER_REPLY, 0.01),
  baseReplies: Math.max(0, Math.floor(num(process.env.BASE_REPLIES, 10))), // free replies before fees are needed
  claimEverySeconds: num(process.env.CLAIM_EVERY_SECONDS, 1), // 0 = only when you press "Claim now"
  minClaimSol: num(process.env.MIN_CLAIM_SOL, 0.002), // don't pay network fees to claim dust
  priorityFeeSol: num(process.env.CLAIM_PRIORITY_FEE_SOL, 0.000001),
  extraAllowedPrograms: (process.env.EXTRA_ALLOWED_PROGRAMS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
};

// Reported X API pay-per-use rates, for the cost estimate on the panel.
export const X_COST = { perPostRead: 0.005, perUserRead: 0.01 };
