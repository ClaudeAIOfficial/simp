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
- Claude: run `ant auth login` once (or set `ANTHROPIC_API_KEY` in `.env`). Install the ant CLI from https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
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

## Rules to follow on X

- Label the account as automated in X settings (Account information > Automation).
- Only post replies you've actually read. The cap and the log are there to back that up.
- Keep replies free of contract addresses, prices and "buy" talk (the persona already does). Put the link in the bio instead.
