# AnyPS5 website

The official website for [AnyPS5](https://github.com/boykopovar/AnyPS5), which relinks PS5 executables into native Linux and Windows programs: https://anyps5.gg (staging: https://demo.anyps5.gg).

It has the browser converter, a setup guide and the release docs, downloads, library and shader progress, updates with feeds, the game compatibility list with uploaded run reports, and the project's Discord bot.

## Quick start

Needs Node 24 and, for anything that talks to GitHub, a GitHub token (`GITHUB_TOKEN`, or `gh auth login`).

```sh
npm install
npm run fetch:upstream   # the converter, release info, docs and progress
npm run dev              # http://localhost:4321
```

The committed `data/generated/` files are enough to build every page. Search works only on a built site (`npm run build`, then `npx astro preview`). Sign-in, uploads and moderation need the Worker, so the dev server shows them as unavailable.

| Command | What it does |
|---|---|
| `npm run dev` / `npm run build` | Develop / build into `dist/` |
| `npm test` / `npm run test:worker` | The site's tests / the Worker's (bot, sign-in, uploads, moderation) |
| `npm run check` | Type-check the site (the Worker: `npm run typecheck --prefix worker`) |
| `npm run validate` | Check `data/games/`, `data/tracked.yaml` and `data/bot.yaml` |
| `npm run sync` | Refresh compatibility data: reports, uploads, builds, titles, issues, art, screenshots, merges |
| `npm run fetch:upstream` | The converter, release info, docs and library progress |
| `npm run fetch:coverage` / `fetch:commits` | Shader recompiler coverage / commits per day, from upstream source |
| `npm run deploy:demo` / `deploy:production` | Build and deploy demo.anyps5.gg / anyps5.gg |

`SGDB_API_KEY` (in the environment or a local `.env`) adds SteamGridDB art; without it, art comes from the PlayStation Store only.

## How it fits together

- **The site** is static [Astro](https://astro.build), built from `data/`.
- **The Worker** (`worker/`) serves it on Cloudflare and adds the converter's library proxy, GitHub sign-in, run report uploads, maintainer tools and the Discord bot.
- **Two D1 databases:** `anyps5-site` (accounts, uploads, moderation) and `gh-discord-roles` (the bot's linked members, merge history and server settings).
- **GitHub Actions** (`.github/workflows/site.yml`) refreshes the data, runs every test and deploys anyps5.gg: on each push to `main`, when the Worker asks (uploads, moderation, upstream changes, and a check every 30 minutes), and daily.

## Data

Nothing on the site is maintained by hand; `npm run sync` and the `fetch:` scripts write `data/generated/`.

- **Compatibility:** reports from the upstream [Game bring-up](https://github.com/boykopovar/AnyPS5/discussions/categories/game-bring-up) discussions (`src/lib/parse.ts`) and uploaded run reports, grouped into games by title ID (`src/lib/resolve.ts`), on an eight-stage ladder from Converts to Playable. `data/games/<slug>.yaml` overrides any of it (see [CONTRIBUTING.md](CONTRIBUTING.md)); `data/tracked.yaml` lists the games retested on every release. Games listed by title ID in `src/lib/hidden.ts` aren't shown anywhere and take no uploads.
- **Progress:** system libraries from upstream's `progress.json`, shader recompiler coverage measured from upstream source (`scripts/lib/coverage.ts`), and what games are waiting on (`src/lib/needs.ts`).
- **Run reports:** people sign in with GitHub on `/report` and upload `anyps5-report.json`. `src/lib/run-report/run-report.schema.json` is an unchanged copy of upstream's schema; to update it, copy in the new schema and fixtures and bump `SCHEMA_COMMIT` in `src/lib/run-report.ts`. An upload moves a game's stage once a second account or a Discussions report confirms it.
- **Maintainers** are listed in `MAINTAINERS` in `wrangler.jsonc` by GitHub account id (`gh api users/<login> --jq .id`) and get the tools on game pages and `/moderate`.

## Discord bot

The production Worker also runs the bot: linked roles by merged pull requests, announcements, community commands, and the server tools (moderation, role panels, tags, logs, welcome, autorole and automod, over a gateway connection in a Durable Object, `worker/src/bot/gateway.ts`). The demo has no bot.

- **Setup:** in the Developer Portal, turn on the Server Members and Message Content intents. Add the bot with `https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot+applications.commands&permissions=1374658063510` and keep its role above the roles it hands out. After changing the command list, deploy, then run `npm --prefix worker run register-commands` (needs `DISCORD_CLIENT_ID` and `DISCORD_BOT_TOKEN`).
- **Announcements:** `/announce` picks a channel for each kind (merges, other merges, releases, games reaching a new stage, daily and weekly summaries, library milestones), and the bot posts there itself (`worker/src/bot/announce.ts`).
- **Answers and rules** for `/faq` and `/rules` live in `data/bot.yaml`; automod's filters are in `worker/src/bot/automod-rules.ts`.
- `/moderate/bot` on the site lists every command with more detail.

Every command answers only the person who ran it, except `/faq`, `/rules` and `/rule`, which the channel sees.

| Command | What it does | Who can use it |
|---|---|---|
| **Games** | | |
| `/game <name>` | A game's stage on the compatibility list | Everyone |
| `/games <stage> [gpu] [os]` | Games that reach a stage, on any system or on yours | Everyone |
| `/screenshot [game]` | A community screenshot, from any game or one you pick | Everyone |
| `/report [game]` | How to report how far a game gets | Everyone |
| `/upload [report] [bench] [recipe] [input] [game] [name] [reached]` | Upload a run report (anyps5-report.json), with its frame-time file, recipe and controller recording, as on the site's report page; with no files attached it opens a dialog | Everyone |
| `/follow <game>` | Get a direct message when a game reaches a new stage | Everyone |
| `/unfollow <game>` | Stop following a game | Everyone |
| `/following` | The games you follow | Everyone |
| **Progress and news** | | |
| `/progress [area]` | System library, shader recompiler and game progress | Everyone |
| `/progressmap` | The progress map: every library function, shader forms and what is still needed | Everyone |
| `/library <name>` | One system library's progress, and what games wait on in it | Everyone |
| `/wanted` | The missing functions most games are waiting on | Everyone |
| `/release` | The latest AnyPS5 release and its downloads | Everyone |
| `/tracked` | How the tracked games do on the latest release | Everyone |
| `/recent [period] [area]` | What changed lately: games that moved, releases and progress | Everyone |
| `/stats` | AnyPS5 in numbers: merges, contributors, libraries, games and testing | Everyone |
| **People** | | |
| `/leaderboard [board] [period]` | Top contributors or testers, all time, this month or this week | Everyone |
| `/profile [user] [github]` | Someone's merged pull requests and test reports, and where they rank | Everyone |
| `/prs [user]` | Show how many merged pull requests a member has | Everyone |
| **Help and the server** | | |
| `/help` | Every bot command you can use | Everyone |
| `/setup [step]` | The setup guide in short, one step at a time | Everyone |
| `/error <text>` | What an error message or a missing function means, and whether it's fixed on main | Everyone |
| `/faq <topic>` | Answers to common questions | Everyone |
| `/rules` | The server rules | Everyone |
| `/rule <number>` | One server rule, to point someone at it | Everyone |
| `/tag <name>` | Post a saved reply | Everyone |
| `/votekick <user> <action> <reason>` | Start a vote to ban or silence someone, for when no moderator is around | Everyone |
| `/honeypot` | How many spam bots and hacked accounts the honeypot channel has caught | Everyone |
| **Moderation** | | |
| `/ban <user> [reason] [delete_messages]` | Ban a member, or anyone by ID | Ban Members |
| `/unban <user> [reason]` | Lift a ban | Ban Members |
| `/kick <user> [reason]` | Kick a member | Kick Members |
| `/timeout <user> <duration> [reason]` | Stop a member from talking for a while | Timeout Members |
| `/untimeout <user> [reason]` | End a member's timeout early | Timeout Members |
| `/warn <user> <reason>` | Warn a member; it's kept as a case | Timeout Members |
| `/warnings [user]` | Every warning that still counts, with buttons to remove them, or one member's record | Timeout Members |
| `/unwarn <case>` | Take back a warning or timeout, so it no longer counts | Timeout Members |
| `/purge [count] [user] [within]` | Delete this channel's latest messages, or one member's across the server | Manage Messages |
| `/slowmode <seconds> [channel]` | How long members wait between messages | Manage Channels |
| `/lock [channel] [reason]` | Stop members posting in a channel | Manage Channels |
| `/unlock [channel]` | Let members post in a locked channel again | Manage Channels |
| **Server setup** | | |
| `/roles create\|add\|remove\|edit\|delete\|list\|linked` | Panels where members pick their own roles | Admins |
| `/tags add\|edit\|delete\|list` | Manage the saved replies /tag posts | Manage Messages |
| `/logs set\|off\|show` | Where the bot logs what happens in the server | Admins |
| `/announce set\|off\|ping\|show` | Where the bot posts merges, releases, game news and summaries, and the role each one pings | Admins |
| `/welcome join\|leave\|off\|show` | Messages for members joining and leaving | Admins |
| `/autorole add\|remove\|list` | Roles every new member gets | Admins |
| `/automod filter\|words\|allow\|links\|ignore\|setup\|rules\|test\|honeypot\|timeout\|show` | Catch spam, links, invites and blocked words | Admins |
| `/sticky set\|remove\|pause\|resume\|list` | Keep a message at the bottom of this channel | Admins |
| `/votekicks on\|off\|channel\|show` | Community votes to ban or silence members | Admins |

## Deploying

anyps5.gg deploys itself from `main` (see above); a push to `main` is a release. demo.anyps5.gg is staging, deployed by hand with `npm run deploy:demo`, and shares the site database with the live site. Each deploy runs the tests first and checks the databases have the migrations the code needs.

| Name | Where | For |
|---|---|---|
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SGDB_API_KEY` | GitHub secrets | Deploying ("Edit Cloudflare Workers", plus "D1: Edit" to apply migrations); SteamGridDB art |
| `SITE_URL` | GitHub variable | The live site's address |
| `PUBLIC_PRIVACY_EMAIL` | Optional GitHub variable | Monitored public mailbox for privacy requests. If omitted, visitors are directed to ask for a private contact. |
| `PUBLIC_WEB_ANALYTICS_TOKEN` | Optional GitHub variable | Public Cloudflare Web Analytics site token for manual setup. Leave empty to keep optional analytics off. Never use a Cloudflare API token here. |
| `SITE_GITHUB_CLIENT_ID`, `SITE_GITHUB_CLIENT_SECRET` | Worker secrets | Sign-in (an OAuth app with the callback `https://<site>/auth/github/callback`) |
| `SITE_DISPATCH_TOKEN` | Worker secret | Rebuilds after uploads and upstream changes by starting the Update site workflow (a fine-grained token with only "Actions: read and write" on this repository; it can't push code or read secrets) |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_TOKEN`, `TOKEN_KEY` | Worker secrets, production | The bot |

`bash scripts/secrets.sh NAME...` sets production secrets without showing them, and keeps a copy in `~/.config/anyps5/production.env`.

### Privacy settings

Both public variables are baked into the site at build time. Set them in the shell for a demo build. Confirm the contact and review the text on `/privacy` and `/terms` before going live, including retention of account records, uploads and hosting logs.

Use [manual Cloudflare Web Analytics setup](https://developers.cloudflare.com/web-analytics/faq/) and disable automatic injection. Static responses use `no-transform` in `public/_headers` to prevent automatic beacon insertion. This header also limits other edge transformations, so check compression and caching on staging. An independently injected beacon would bypass the site's settings.

Verify in a fresh profile on staging. With no choice there should be no analytics script or RUM request. With a public site token configured, enable analytics at `/privacy#analytics`, visit `/community` and confirm a single script load. Check that `/report`, `/convert` and pages with query strings still skip it. Turn it off, reload and repeat the initial check. The demo shares production data, so use local fixtures for upload testing.

## Languages

The home page, setup guide and FAQ are also in Spanish, Brazilian Portuguese, Simplified Chinese and Russian. Interface text is in `src/i18n/<locale>.ts` (`en.ts` is the source; the build fails on a missing key), and guide steps in `src/content/guide/<locale>/`, falling back to English. To add a language, add it to `src/i18n/locales.ts`, add a strings file and translate the guide folder.

## Layout

```
src/pages/          routes: home, compatibility, convert, docs and guide, download, progress, updates, report, moderate, feeds
src/components/     page pieces (game cards, art, screenshots, uploads, maintainer tools, header, footer)
src/content/guide/  setup guide, one MDX file per step and language
src/lib/            data loading, parsing, resolution, merges, run reports, uploads, docs, OG images
src/i18n/           interface text per language
scripts/            data sync, upstream fetch, coverage, validation, deploy scripts
worker/             the Cloudflare Worker: library proxy, sign-in, uploads, moderation and the Discord bot, with its own tests
data/games/         curated game files
data/generated/     synced data
```

## Legal

AnyPS5 is not affiliated with Sony Interactive Entertainment. Game art belongs to its publishers. It comes from the PlayStation Store, whose images the site links to, and from SteamGridDB, whose images the site serves as resized copies. Title names come from [andshrew/PlayStation-Titles](https://github.com/andshrew/PlayStation-Titles).
