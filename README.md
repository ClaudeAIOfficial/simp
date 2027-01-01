# SIMP: reply queue + public site

Finds posts on X, has Claude draft a reply in SIMP's voice, and puts each one in an admin panel. **You approve every reply yourself.** Approving opens X's own reply box with the text filled in, and you press Reply there.

Nothing is posted through the API. Since February 2026 the X API only allows replies to people who @mention or quote you, and posting yourself keeps a person behind every reply.

## How it works

1. **Find posts.** The app searches X for your topics (`SEARCH_QUERIES`), leaving out retweets, replies, protected accounts, sensitive posts and anything under `MIN_LIKES`.
2. **Draft.** Claude writes a reply following `persona.md`, or skips the post (grief, politics, NSFW, nothing good to say). Skipped posts show up under "SIMP skipped N posts", where you can draft one anyway.
3. **Approve.** Edit the draft if you want, then press **Approve & reply on X**. X opens in a new tab with your reply filled in. Post it, then press **Yes, posted** in the panel.
4. **Record.** Every approval, edit, post and skip is written to `data/audit.log` with a timestamp.

Limits: `DAILY_REPLY_CAP` (default 30 replies a day) and `MAX_POST_READS_PER_DAY` (default 300 X reads) stop it from running up costs or turning into spam. There is no "approve all" button on purpose.

## Setup

Needs Node.js 22 or newer.

```powershell
npm install
copy .env.example .env
```

Then open `.env` and fill in:

- `X_BEARER_TOKEN`: from developer.x.com under your app's Keys and tokens. Search is billed per result on X's pay-per-use plan (about $0.005 per post).
- AI for drafts: set `LIBERTAI_API_KEY` (LibertAI, open models), or for Claude set `ANTHROPIC_API_KEY` (or run `ant auth login`).
- `ADMIN_PASSWORD`: any password. The panel asks for it (any username works).

```powershell
npm start
```

Open http://127.0.0.1:3000.

## Try it without keys

```powershell
$env:DRAFTER="mock"; npm run demo
```

This uses the sample posts in `fixtures/` and canned replies. It makes no X or Claude calls.

## Changing the voice or name

Edit `persona.md` for the voice. Changes apply to the next draft, with no restart needed. The name, tagline and X handle are in `.env` (`PROJECT_NAME`, `PROJECT_TAGLINE`, `X_HANDLE`).

## The public website

The `site/` folder is the public website: the logo, a live "hosts infected" counter, a spread map and a feed of your latest replies. It reads `site/feed.json`, which the panel rewrites every time you press **Yes, posted**. Only posted replies go in: no drafts, skips or settings.

- **Preview:** with the panel running, open http://127.0.0.1:3000/site/
- **Rebuild the feed by hand:** `npm run build-site`
- **Put it online:** upload the `site/` folder to any static host (Netlify Drop, Cloudflare Pages or Vercel). To update the live site, upload the folder again after posting; the page itself refreshes its feed every minute.

## Fuel: creator fees unlock replies

SIMP only eats what it earns. Every `SOL_PER_REPLY` (default 0.01 SOL) of pump.fun creator fees claimed into `FUEL_WALLET` unlocks one reply you can approve. When the fuel runs out, the Approve button stops working until more fees are claimed. A reply you approve but don't post gives its fuel back. You still approve every reply yourself.

**Auto-claim.** With `SOLANA_PRIVATE_KEY` set, the panel checks for fees every `CLAIM_EVERY_SECONDS` (default 1 second), or when you press **Claim now**. A check with nothing worth claiming sends no transaction and costs nothing. If PumpPortal or the RPC starts refusing requests, it slows down (up to once a minute) and speeds back up when they recover. A paid RPC is strongly recommended at this speed.

**Redirected fees.** If you use pump.fun's fee sharing to send 100% of creator fees to `FUEL_WALLET`, put that wallet's key in `SOLANA_PRIVATE_KEY`: it's the wallet that claims. PumpPortal builds the claim transaction, and it is signed on your computer. The key never leaves it. Before signing, every transaction is checked, and it is refused if:

- the fee payer isn't your wallet, or it wants extra signers
- it uses a program other than pump.fun's, Solana's compute budget, system, token or associated-token programs
- it transfers SOL out, approves a token delegate, changes an authority, or closes an account into someone else's wallet
- the priority fee is over 0.001 SOL
- a dry-run simulation shows any token balance dropping

A claim is only signed when the dry run shows the wallet gaining at least `MIN_CLAIM_SOL`. Anything less is skipped, so you don't pay network fees for dust. Claim history is in `data/fuel.json`.

**Safety.** Use a wallet that holds only the fees, not your main wallet or the coin supply. Anyone with the private key controls that wallet, so never commit `.env`, never paste the key anywhere, and keep the panel local (`HOST=127.0.0.1`).

Run the offline claimer tests (no real transactions): `npm test`

## Autopilot: tags and its own posts

With `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN` and `X_ACCESS_SECRET` in `.env` (X app set to **Read and write**), the panel also:

- **Replies automatically when someone tags the account or replies to it.** If they tag it under someone else's post, it reacts to that post, and the reply goes to the person who tagged it. Each reply shows on the public site as a new host. On its first run it only notes where it is, so it doesn't answer old tags.
- **Posts on its own timeline** every `AUTO_POST_EVERY_MINUTES` (lab reports, infection updates) using the real stats.

It never replies automatically to anyone who didn't engage with the account. Those replies still go through the approval queue. Limits: `MENTION_REPLIES_PER_DAY`, `MENTION_REPLIES_PER_AUTHOR_PER_DAY`, `AUTO_POSTS_PER_DAY`. Everything it posts is in `data/audit.log`. If X rejects the keys, it pauses for 10 minutes and the panel shows why.

## Rules to follow on X

- Label the account as automated in X settings (Account information > Automation).
- Only post replies you've actually read. The cap and the log are there to back that up.
- Keep replies free of contract addresses, prices and "buy" talk (the persona already does). Put the link in the bio instead.
