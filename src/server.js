// Admin panel + API. Every reply is approved by a person, one at a time.
import crypto from "node:crypto";
import express from "express";
import { config, X_COST } from "./config.js";
import * as store from "./store.js";
import { findPosts, draftOne } from "./finder.js";
import { postUrl, replyIntentUrl } from "./x.js";
import { writeFeed } from "./site-feed.js";
import { claimFees, fuelStatus, hasFuel, startClaimLoop, useFuel } from "./fuel.js";
import { autopilotStatus, startAutopilot } from "./autopilot.js";

const app = express();
app.use(express.json());

// Password gate (HTTP basic auth) when ADMIN_PASSWORD is set.
app.use((req, res, next) => {
  if (!config.adminPassword) return next();
  const [, encoded = ""] = (req.headers.authorization ?? "").split(" ");
  const [, pass = ""] = Buffer.from(encoded, "base64").toString().split(/:(.*)/s);
  const a = Buffer.from(pass);
  const b = Buffer.from(config.adminPassword);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  res.set("WWW-Authenticate", `Basic realm="${config.projectName} admin"`).status(401).send("Password required");
});

app.use(express.static("public"));
app.use("/site", express.static("site")); // local preview of the public website

const withLinks = (p) => ({ ...p, url: postUrl(p) });

app.get("/api/state", (req, res) => {
  const u = store.today();
  res.json({
    name: config.projectName,
    demo: config.demo,
    drafter: config.drafter,
    queue: store.listPosts(["ready", "opened", "error", "drafting"]).map(withLinks),
    autoSkipped: store.listPosts(["auto_skipped"]).slice(0, 30).map(withLinks),
    today: {
      ...u,
      cap: config.dailyReplyCap,
      readBudget: config.maxReadsPerDay,
      estCost: +(u.postReads * X_COST.perPostRead + u.userReads * X_COST.perUserRead).toFixed(2),
    },
    queries: config.demo ? ["demo data"] : config.searchQueries,
    fuel: fuelStatus(),
    autopilot: autopilotStatus(),
    log: store.readAudit(20),
  });
});

app.post("/api/find", async (req, res) => {
  try {
    res.json(await findPosts());
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post("/api/fuel/claim", async (req, res) => {
  try {
    const result = await claimFees();
    writeFeed();
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post("/api/posts/:id/redraft", async (req, res) => {
  if (!store.getPost(req.params.id)) return res.status(404).json({ error: "Not found" });
  store.updatePost(req.params.id, { status: "drafting" });
  res.json(withLinks(await draftOne(req.params.id)));
});

app.post("/api/posts/:id/skip", (req, res) => {
  const post = store.updatePost(req.params.id, { status: "skipped" });
  if (!post) return res.status(404).json({ error: "Not found" });
  store.audit({ action: "skipped", postId: post.id, author: post.author.username });
  res.json({ ok: true });
});

// Approve: saves your final text and gives back X's reply box, pre-filled.
app.post("/api/posts/:id/approve", (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: "Not found" });
  const text = String(req.body?.text ?? "").trim();
  if (!text) return res.status(400).json({ error: "Reply text is empty." });
  if (text.length > 280) return res.status(400).json({ error: "Reply is over 280 characters." });
  const u = store.today();
  if (u.posted + u.opened >= config.dailyReplyCap) {
    return res.status(429).json({ error: `Daily cap of ${config.dailyReplyCap} replies reached.` });
  }
  if (!hasFuel()) {
    return res.status(429).json({ error: "Out of fuel: no replies left until more creator fees are claimed." });
  }
  const edited = text !== post.draft;
  store.updatePost(post.id, { status: "opened", finalText: text });
  store.adjustToday("opened", +1);
  useFuel(+1);
  store.audit({ action: "approved", postId: post.id, author: post.author.username, text, editedByHuman: edited });
  res.json({ intentUrl: replyIntentUrl(post.id, text) });
});

app.post("/api/posts/:id/posted", (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post || post.status !== "opened") return res.status(400).json({ error: "Approve it first." });
  store.updatePost(post.id, { status: "posted" });
  store.adjustToday("opened", -1);
  store.adjustToday("posted", +1);
  store.audit({ action: "posted", postId: post.id, author: post.author.username, text: post.finalText });
  writeFeed();
  publishFeed();
  res.json({ ok: true });
});

app.post("/api/posts/:id/not-posted", (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post || post.status !== "opened") return res.status(400).json({ error: "Nothing to undo." });
  store.updatePost(post.id, { status: "ready" });
  store.adjustToday("opened", -1);
  useFuel(-1); // give the fuel back
  store.audit({ action: "not_posted", postId: post.id, author: post.author.username });
  res.json({ ok: true });
});

writeFeed();

// Pushes site/feed.json to GitHub after a reply is posted, so Vercel updates the live site
// (about a minute). Turn off with AUTO_PUBLISH_FEED=0.
import { execFile } from "node:child_process";
let publishing = false, publishAgain = false;
function publishFeed() {
  if (process.env.AUTO_PUBLISH_FEED === "0" || config.demo) return;
  if (publishing) { publishAgain = true; return; }
  publishing = true;
  const git = (args) => new Promise((ok, fail) => execFile("git", args, (e, out, err) => (e ? fail(new Error(err || e.message)) : ok(out))));
  git(["add", "site/feed.json"])
    .then(() => git(["commit", "-m", "Update live feed", "--", "site/feed.json"]))
    .then(() => git(["push"]))
    .then(() => console.log("Live site: feed published."))
    .catch((e) => { if (!/nothing to commit/.test(e.message)) console.error("Live site: publish failed:", e.message.trim().slice(0, 200)); })
    .finally(() => { publishing = false; if (publishAgain) { publishAgain = false; publishFeed(); } });
}

app.listen(config.port, config.host, () => {
  console.log(`${config.projectName} admin panel: http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}`);
  console.log(`Public site preview: http://${config.host}:${config.port}/site/`);
  if (config.demo) console.log("Demo mode: using fixtures/sample-posts.json, no X API calls.");
  if (config.drafter === "mock") console.log("Mock drafter: no Claude API calls.");
  if (!config.adminPassword) console.log("No ADMIN_PASSWORD set: anyone on this machine can open the panel.");
});

startClaimLoop();
startAutopilot({ onPosted: () => { writeFeed(); publishFeed(); } });

// Start with a big batch so the queue is full right away, then search less often.
// Every search still counts against MAX_POST_READS_PER_DAY, and every reply still waits for your approval.
const logFind = (label) => (r) =>
  console.log(`${label}: ${r.added ?? 0} new posts queued${r.skippedByFilter ? `, ${r.skippedByFilter} filtered out` : ""}${r.note ? ` (${r.note})` : ""}.`);
if (config.startupPostsPerSearch > 0) {
  setTimeout(() => {
    console.log(`Startup batch: searching up to ${config.startupPostsPerSearch} posts per topic…`);
    findPosts({ perSearch: config.startupPostsPerSearch }).then(logFind("Startup batch")).catch((e) => console.error("Startup batch failed:", e.message));
  }, 2000);
}
if (config.findEveryMinutes > 0) {
  setInterval(() => findPosts().then(logFind("Scheduled search")).catch((e) => console.error("Scheduled search failed:", e.message)), config.findEveryMinutes * 60_000);
}
