import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { parseFeed, targets } from "../src/bot/announce";
import { forgetSiteData } from "../src/bot/site-data";
import { runCron } from "../src/bot/cron";
import { makeCtx, type Env } from "../src/bot/env";
import { setSetting, type AnnounceChannels } from "../src/bot/guild";
import { CHANNEL_POST, PULLS, addUser, json, mockFetch, pull, pulls, setCursor } from "./helpers";

const T0 = "2026-10-01T00:00:00Z";
const at = (minute: number) => `2026-10-01T00:${String(minute).padStart(2, "0")}:00Z`;
// Minute 7 runs only the merge poll; minute 10 also checks releases and the games feed.
const POLL_ONLY = new Date(at(7));
const EVERYTHING = new Date(at(10));
/** Where /announce sends each kind, for the one server in these tests. */
const announceTo = (channels: AnnounceChannels) => setSetting(env, "g0", "announce", channels);
const posts = (calls: { url: string; body: string }[], channel: string) =>
  calls.filter((c) => c.url === `https://discord.com/api/v10/channels/${channel}/messages`).map((c) => JSON.parse(c.body));
const withEnv = (extra: Partial<Env>) => ({ ...env, ...extra }) as Env;

it("sends features and fixes to the progress channel, and other merges only to a dev channel", async () => {
  await setCursor(T0);
  const merged = [
    { ...pull(3, at(3)), title: "docs(tools): explain the bisect helper" },
    { ...pull(2, at(2)), title: "feat(shader): decode V_CVT_PK_U8_F32" },
  ];
  const routes = { [PULLS]: () => pulls(merged), [CHANNEL_POST]: () => new Response(null, { status: 204 }) };

  let calls = mockFetch(routes);
  await announceTo({ merges: "progress" });
  await runCron(env, POLL_ONLY);
  expect(posts(calls, "progress").map((p) => p.embeds[0].title)).toEqual(["#2 Shader recompiler: decode V_CVT_PK_U8_F32"]);
  expect(calls.filter((c) => c.url.includes("/channels/"))).toHaveLength(1);

  await env.DB.prepare("DELETE FROM merges").run();
  await setCursor(T0);
  calls = mockFetch(routes);
  await announceTo({ merges: "progress", dev: "dev" });
  await runCron(env, POLL_ONLY);
  expect(posts(calls, "dev").map((p) => p.embeds[0].title)).toEqual(["#3 Tools and docs: explain the bisect helper"]);
  expect(posts(calls, "progress")).toHaveLength(1);
});

it("records unannounced merges, so they are not reconsidered", async () => {
  await setCursor(T0);
  mockFetch({ [PULLS]: () => pulls([{ ...pull(2, at(2)), title: "test(libc): cover strtod" }]) });
  await runCron(env, POLL_ONLY);
  expect(await env.DB.prepare("SELECT number FROM merges").all()).toMatchObject({ results: [{ number: 2 }] });
});

it("links games a merge names", async () => {
  await setCursor(T0);
  const calls = mockFetch({
    [PULLS]: () => pulls([{ ...pull(2, at(2)), title: "fix(agc): blend unclamped targets for PPSA21564" }]),
    [CHANNEL_POST]: () => new Response(null, { status: 204 }),
  });
  await runCron(env, POLL_ONLY);
  const [post] = posts(calls, "1");
  expect(post.embeds[0].color).toBe(0xf5b84a);
  expect(post.embeds[0].fields.at(-1)).toEqual({ name: "Games", value: "[PPSA21564](https://worker.test/compatibility/?q=PPSA21564)", inline: false });
});

it("announces a new release once, after first recording the current one", async () => {
  await setCursor(T0);
  let tag = "v0.1.3";
  const calls = mockFetch({
    "GET https://api.github.com/repos/acme/widgets/releases/latest": () =>
      json({ tag_name: tag, name: tag, html_url: `https://github.com/acme/widgets/releases/${tag}`, body: "Notes", published_at: T0 }),
    [PULLS]: () => pulls([]),
    [CHANNEL_POST]: () => new Response(null, { status: 204 }),
  });
  await announceTo({ releases: "releases" });
  const e = env;

  await runCron(e, EVERYTHING);
  expect(posts(calls, "releases")).toHaveLength(0);
  tag = "v0.1.4";
  await runCron(e, EVERYTHING);
  await runCron(e, EVERYTHING);
  const sent = posts(calls, "releases");
  expect(sent).toHaveLength(1);
  expect(sent[0].embeds[0]).toMatchObject({ title: "AnyPS5 v0.1.4", description: "Notes", url: "https://github.com/acme/widgets/releases/v0.1.4" });
  // Off the five-minute mark, releases are not checked at all.
  const before = calls.length;
  await runCron(e, POLL_ONLY);
  expect(calls.slice(before).some((c) => c.url.includes("/releases/"))).toBe(false);
});

const feed = (...entries: [id: string, title: string][]) =>
  `<feed>${entries.map(([id, title]) => `<entry><id>https://site.test/updates#${id}</id><title>${title}</title><link href="https://site.test/compatibility/${id}"/><updated>${T0}</updated><summary>Up from Starts.</summary></entry>`).join("")}</feed>`;

it("posts games that reach a new stage, each once, starting from what the feed already has", async () => {
  await setCursor(T0);
  let xml = feed(["stage:a:Menus", "Game A reaches Menus"]);
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ games: "games" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });

  await runCron(e, EVERYTHING);
  expect(posts(calls, "games")).toHaveLength(0);
  xml = feed(["stage:b:Ingame", "Game B &amp; C reaches Ingame"], ["stage:a:Menus", "Game A reaches Menus"]);
  await runCron(e, EVERYTHING);
  await runCron(e, EVERYTHING);
  const sent = posts(calls, "games");
  expect(sent.map((p) => p.embeds[0].title)).toEqual(["Game B & C reaches Ingame"]);
  expect(sent[0].allowed_mentions).toEqual({ parse: [] });
});

it("a stage change shows the game's cover, who ran it and the run, with the tester's Discord account when linked", async () => {
  await setCursor(T0);
  forgetSiteData();
  await addUser({ discord_id: "d42", github_id: 42, github_login: "Tester" });
  const run = {
    source: "upload", date: T0, by: "tester", stage: "Ingame", stated: "Ingame", os: "linux", gpu: "AMD Radeon RX 7900 XTX", build: "v0.1.5", version: "01.000",
    stop: { kind: "none", reason: "quit-requested", message: "The window was closed." }, recovered: false, missing: { names: ["sceNpCheck"], more: 2 }, unsupported: null,
    perf: { fps: 58.2, low1: 41, seconds: 120, cap: 60, resolution: "1920x1080" }, verified: false, shown: null, url: "/compatibility/a?report=u7",
  };
  const site = JSON.stringify({
    games: [
      { slug: "a", name: "Game A", ids: ["PPSA00001"], stage: "Ingame", cover: "/art/a-240.webp", tested: null, blockers: [], thread: "" },
      { slug: "m", name: "Game M", ids: ["PPSA00002"], stage: "Menus", cover: "/art/m-240.webp", tested: null, blockers: [], thread: "" },
    ],
    runs: { "stage:a:Ingame": run },
    cards: { "stage:a:Ingame": "/bot/cards/runs/stage-a-ingame.jpg" },
    generated: "2026-12-12T00:00:00.000Z",
    testers: { totals: {}, people: [] }, wanted: [], release: null, tracked: null, faq: [], answers: [], rules: null,
  });
  let xml = feed();
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ games: "games" });
  const e = withEnv({ ASSETS: { fetch: async (url: string) => new Response(String(url).endsWith("/bot/data.json") ? site : xml) } as unknown as Fetcher });
  await runCron(e, EVERYTHING);
  xml = feed(["stage:a:Ingame", "Game A reaches Ingame"], ["stage:m:Menus", "Game M reaches Menus"]);
  await runCron(e, EVERYTHING);

  const sent = posts(calls, "games").map((p) => p.embeds[0]);
  const withRun = sent.find((m) => m.title === "Game A reaches Ingame");
  const withoutRun = sent.find((m) => m.title === "Game M reaches Menus");
  expect(withRun).toMatchObject({
    title: "Game A reaches Ingame",
    color: 0x2fcfa6,
    image: { url: expect.stringMatching(/^https?:\/\/[^/]+\/bot\/cards\/runs\/stage-a-ingame\.jpg\?v=2026-12-12T00%3A00%3A00\.000Z$/) },
    author: { name: "Tested by tester", url: "https://github.com/tester", icon_url: "https://github.com/tester.png?size=64" },
    description: "Up from Starts.\nTested by <@d42>",
    footer: { text: "Game A · /follow it to get a message when it moves up" },
  });
  expect(withRun.fields[0].name).toBe("The run (uploaded run report)");
  expect(withRun.fields[0].value).toContain("AMD Radeon RX 7900 XTX");
  expect(withRun.fields[0].value).toContain("58.2 fps average");
  expect(withRun.fields[0].value).toContain("Missing: `sceNpCheck` and 2 more");
  // The drawn card already shows the cover, so there's no thumbnail beside it.
  expect(withRun.thumbnail).toBeUndefined();
  // No run for it (a maintainer set it): the game's cover without the run.
  expect(withoutRun.thumbnail).toEqual({ url: expect.stringMatching(/^https?:\/\/[^/]+\/art\/m-240\.webp$/) });
  expect(withoutRun.image).toBeUndefined();
  expect(withoutRun.author).toBeUndefined();
  expect(withoutRun.fields).toBeUndefined();
  expect(withoutRun.footer.text).toBe("Game M · /follow it to get a message when it moves up");
});

it("reads the site's Atom feeds", () => {
  expect(parseFeed(feed(["x", "A &lt;b&gt; &quot;c&quot;"]))).toEqual([
    { id: "/updates#x", title: 'A <b> "c"', url: "https://site.test/compatibility/x", updated: T0, summary: "Up from Starts." },
  ]);
});

const DISPATCH = "POST https://api.github.com/repos/acme/site/actions/workflows/site.yml/dispatches";
const dispatches = (calls: { url: string; body: string }[]) => calls.filter((c) => c.url.endsWith("/dispatches"));
const rebuilding = (extra: Partial<Env> = {}) => withEnv({ SITE_DISPATCH_TOKEN: "dispatch", SITE_REPO: "acme/site", ...extra });

it("rebuilds the site after a user-facing merge, but not after a test-only one", async () => {
  await setCursor(T0);
  let calls = mockFetch({ [PULLS]: () => pulls([{ ...pull(2, at(2)), title: "test(libc): cover strtod" }]), [DISPATCH]: () => new Response(null, { status: 204 }) });
  await runCron(rebuilding(), POLL_ONLY);
  expect(dispatches(calls)).toHaveLength(0);

  calls = mockFetch({
    [PULLS]: () => pulls([{ ...pull(3, at(3)), title: "feat(libkernel): implement ksem" }]),
    [CHANNEL_POST]: () => new Response(null, { status: 204 }),
    [DISPATCH]: () => new Response(null, { status: 204 }),
  });
  await runCron(rebuilding(), POLL_ONLY);
  expect(dispatches(calls)).toHaveLength(1);
  expect(JSON.parse(dispatches(calls)[0]!.body)).toMatchObject({ ref: "main", inputs: { event: "site-data-changed", reason: "merge" } });
});

it("rebuilds the site when Game bring-up discussions change, after first recording where they are", async () => {
  await setCursor(T0);
  let updated = "2026-10-01T00:05:00Z";
  const calls = mockFetch({
    "POST https://api.github.com/graphql": (call) =>
      call.body.includes("discussions(")
        ? json({ data: { repository: { discussions: { nodes: [{ updatedAt: "2026-10-01T09:00:00Z", category: { name: "General" } }, { updatedAt: updated, category: { name: "Game bring-up" } }] } } } })
        : pulls([]),
    [DISPATCH]: () => new Response(null, { status: 204 }),
  });
  await runCron(rebuilding(), EVERYTHING);
  expect(dispatches(calls)).toHaveLength(0);
  await runCron(rebuilding(), EVERYTHING);
  expect(dispatches(calls)).toHaveLength(0);
  updated = "2026-10-01T00:09:00Z";
  await env.SITE_DB!.prepare("DELETE FROM site_kv WHERE key = 'rebuild_at'").run();
  await runCron(rebuilding(), EVERYTHING);
  expect(dispatches(calls)).toHaveLength(1);
});

it("posts each finished day's progress summary once, never today's", async () => {
  await setCursor(T0);
  const digest = (day: string) => [`digest:${day}`, `Progress on ${day}: 100 changes merged`] as [string, string];
  let xml = feed(digest("2026-09-30"));
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ digest: "progress" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });

  await runCron(e, EVERYTHING);
  expect(posts(calls, "progress")).toHaveLength(0);
  xml = feed(digest("2026-10-01"), digest("2026-09-30"));
  await runCron(e, EVERYTHING);
  expect(posts(calls, "progress")).toHaveLength(0);
  // The first run was at 00:10, before 30 September's summary was settled, so it's posted once it is; 1 October's waits
  // for 01:00 the next day, as the site may not have rebuilt with the day's last merges yet.
  await runCron(e, new Date("2026-10-02T00:10:00Z"));
  expect(posts(calls, "progress").map((p) => p.embeds[0].title)).toEqual(["Progress on 2026-09-30: 100 changes merged"]);
  await runCron(e, new Date("2026-10-02T01:00:00Z"));
  await runCron(e, new Date("2026-10-02T01:10:00Z"));
  expect(posts(calls, "progress").map((p) => p.embeds[0].title)).toEqual(["Progress on 2026-09-30: 100 changes merged", "Progress on 2026-10-01: 100 changes merged"]);
});

it("posts the summary of the day announcements were set up on, once that day is over", async () => {
  await setCursor(T0);
  const digest = (day: string) => [`digest:${day}`, `Progress on ${day}: 100 changes merged`] as [string, string];
  const xml = feed(digest("2026-10-01"), digest("2026-09-30"));
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ digest: "progress" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });
  // Set up at midday: the finished day before is only recorded, and today's isn't finished yet.
  await runCron(e, new Date("2026-10-01T12:00:00Z"));
  expect(posts(calls, "progress")).toHaveLength(0);
  await runCron(e, new Date("2026-10-02T01:00:00Z"));
  expect(posts(calls, "progress").map((p) => p.embeds[0].title)).toEqual(["Progress on 2026-10-01: 100 changes merged"]);
});

it("pings the role picked with /announce ping, once for several entries, and nobody else", async () => {
  await setCursor(T0);
  let xml = feed(["stage:a:Menus", "A reaches Menus"]);
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ games: "games", digest: "daily" });
  await setSetting(env, "g0", "pings", { games: "fans", weekly: "weekly-fans" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });
  await runCron(e, EVERYTHING);
  xml = feed(["stage:c:Ingame", "C reaches Ingame"], ["stage:b:Ingame", "B reaches Ingame"], ["stage:a:Menus", "A reaches Menus"]);
  await runCron(e, EVERYTHING);
  const [first, second] = posts(calls, "games");
  expect(first).toMatchObject({ content: "<@&fans>", allowed_mentions: { parse: [], roles: ["fans"] } });
  expect(second.content).toBeUndefined();
  expect(second.allowed_mentions).toEqual({ parse: [] });

  // The weekly summary goes with the daily one, but pings only its own role.
  const ctx = await makeCtx(env);
  expect(await targets(ctx, "weekly")).toEqual([{ channel: "daily", role: "weekly-fans" }]);
  expect(await targets(ctx, "digest")).toEqual([{ channel: "daily" }]);
});

it("posts feed entries one by one, so a failure partway through never repeats the earlier ones", async () => {
  await setCursor(T0);
  let xml = feed(["stage:a:Menus", "A reaches Menus"]);
  let fail = "";
  const calls = mockFetch({
    [PULLS]: () => pulls([]),
    [CHANNEL_POST]: (call) => (fail && call.body.includes(fail) ? new Response(null, { status: 400 }) : new Response(null, { status: 204 })),
  });
  await announceTo({ games: "games" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });
  await runCron(e, EVERYTHING);
  xml = feed(["stage:c:Ingame", "C reaches Ingame"], ["stage:b:Ingame", "B reaches Ingame"], ["stage:a:Menus", "A reaches Menus"]);
  fail = "C reaches";
  await runCron(e, EVERYTHING);
  fail = "";
  await runCron(e, EVERYTHING);
  // C's first attempt failed and was retried on the next run; B, posted before the failure, was not posted again.
  expect(posts(calls, "games").map((p) => p.embeds[0].title)).toEqual(["B reaches Ingame", "C reaches Ingame", "C reaches Ingame"]);
});

it("keeps a rebuild request made in the quiet period, and sends it once the period has passed", async () => {
  await setCursor(T0);
  const calls = mockFetch({
    [PULLS]: () => pulls([{ ...pull(2, at(2)), title: "feat(libc): add strtold" }]),
    [CHANNEL_POST]: () => new Response(null, { status: 204 }),
    [DISPATCH]: () => new Response(null, { status: 204 }),
  });
  await env.SITE_DB!.prepare("INSERT INTO site_kv (key, value) VALUES ('rebuild_at', ?)").bind(String(Math.floor(Date.now() / 1000))).run();
  await runCron(rebuilding(), POLL_ONLY);
  expect(dispatches(calls)).toHaveLength(0);
  expect(await env.SITE_DB!.prepare("SELECT value FROM site_kv WHERE key = 'rebuild_pending'").first<string>("value")).toBe("merge");
  await env.SITE_DB!.prepare("UPDATE site_kv SET value = '0' WHERE key = 'rebuild_at'").run();
  await runCron(rebuilding(), POLL_ONLY);
  expect(dispatches(calls)).toHaveLength(1);
  expect(await env.SITE_DB!.prepare("SELECT value FROM site_kv WHERE key = 'rebuild_pending'").first()).toBeNull();
});

it("tells members who follow a game when it reaches a new stage, and forgets those who can't be messaged", async () => {
  await setCursor(T0);
  await env.DB.prepare("INSERT INTO follows (discord_id, slug, created_at) VALUES ('d1', 'b', 1), ('d2', 'b', 2), ('d3', 'a', 3)").run();
  let xml = feed(["stage:a:Menus", "Game A reaches Menus"]);
  const calls = mockFetch({
    [PULLS]: () => pulls([]),
    // d2 doesn't accept messages from server members.
    "POST https://discord.com/api/v10/users/@me/channels": (c) => (JSON.parse(c.body).recipient_id === "d2" ? json({ code: 50007 }, 403) : json({ id: `dm-${JSON.parse(c.body).recipient_id}` })),
    // The announcement, and the direct messages in each member's DM channel.
    [CHANNEL_POST]: () => json({ id: "m1" }),
  });
  await announceTo({ games: "games" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(xml) } as unknown as Fetcher });
  await runCron(e, EVERYTHING);
  xml = feed(["stage:b:Ingame", "Game B reaches Ingame"], ["stage:a:Menus", "Game A reaches Menus"]);
  await runCron(e, EVERYTHING);

  expect(posts(calls, "games").map((p) => p.embeds[0].title)).toEqual(["Game B reaches Ingame"]);
  const messages = calls.filter((c) => c.url.startsWith("https://discord.com/api/v10/channels/dm-"));
  expect(messages.map((c) => c.url)).toEqual(["https://discord.com/api/v10/channels/dm-d1/messages"]);
  expect(JSON.parse(messages[0]!.body).embeds[0].title).toBe("Game B reaches Ingame");
  expect(messages[0]!.auth).toBe(`Bot ${env.DISCORD_BOT_TOKEN}`);
  const { results } = await env.DB.prepare("SELECT discord_id FROM follows ORDER BY discord_id").all<{ discord_id: string }>();
  expect(results.map((r) => r.discord_id)).toEqual(["d1", "d3"]);
});

const siteFile = (release: { tag: string; published: string }) =>
  JSON.stringify({
    games: [{ slug: "a", name: "A", ids: [], stage: "Ingame", cover: null, tested: null, blockers: [], thread: "" }],
    libraries: { done: 120, total: 200, groups: [] },
    shaders: { decoded: 95, translated: 90, total: 100 },
    wanted: [],
    release: { ...release, name: release.tag, url: `https://github.com/acme/widgets/releases/${release.tag}`, downloads: {} },
    tracked: null,
    faq: [],
    answers: [],
    rules: null,
  });

it("a release post links its downloads and sums up what was merged since the release before", async () => {
  await setCursor(T0);
  forgetSiteData();
  await env.DB.prepare(
    "INSERT INTO merges (number, title, author_id, author_login, merged_at) VALUES (1, 'feat(libSceFont): glyph metrics', 1, 'a', '2026-09-20T00:00:00Z'), (2, 'fix(shader): V_MAD rounding', 1, 'a', '2026-09-21T00:00:00Z'), (3, 'docs: typo', 1, 'a', '2026-09-22T00:00:00Z'), (4, 'feat: before the last release', 1, 'a', '2026-09-01T00:00:00Z')",
  ).run();
  let tag = "v0.1.3";
  const calls = mockFetch({
    "GET https://api.github.com/repos/acme/widgets/releases/latest": () =>
      json({
        tag_name: tag,
        name: tag,
        html_url: `https://github.com/acme/widgets/releases/${tag}`,
        body: "Notes",
        published_at: T0,
        assets: [{ name: "relinker-v0.1.4", browser_download_url: "https://dl.test/linux", size: 5_242_880 }],
      }),
    [PULLS]: () => pulls([]),
    [CHANNEL_POST]: () => new Response(null, { status: 204 }),
  });
  await announceTo({ releases: "releases" });
  const e = withEnv({ ASSETS: { fetch: async () => new Response(siteFile({ tag: "v0.1.3", published: "2026-09-10T00:00:00Z" })) } as unknown as Fetcher });
  await runCron(e, EVERYTHING);
  tag = "v0.1.4";
  await runCron(e, EVERYTHING);
  const embed = posts(calls, "releases")[0].embeds[0];
  expect(embed.fields[0].value).toContain("[Linux](https://dl.test/linux) 5.0 MB");
  expect(embed.fields[1]).toEqual({ name: "Since v0.1.3", value: "2 features, fixes and speed-ups\nShader recompiler 1 · System libraries 1" });
  expect(embed.fields[2].value).toBe("- [#1](https://github.com/acme/widgets/pull/1) libSceFont: glyph metrics");
});

it("posts a weekly summary against the week before, after first recording where things stand", async () => {
  await setCursor(T0);
  forgetSiteData();
  let file = siteFile({ tag: "v0.1.3", published: "2026-09-10T00:00:00Z" });
  const calls = mockFetch({ [PULLS]: () => pulls([]), [CHANNEL_POST]: () => new Response(null, { status: 204 }) });
  await announceTo({ digest: "digest" });
  const e = withEnv({
    ASSETS: { fetch: async (url: string) => new Response(String(url).endsWith("games.xml") ? feed(["stage:a:Ingame", "Game A reaches Ingame"]) : file) } as unknown as Fetcher,
  });
  // A Wednesday: only records. Then the next Monday at 01:30, after the site gained 30 functions.
  await runCron(e, new Date("2026-09-30T00:30:00Z"));
  expect(posts(calls, "digest")).toHaveLength(0);
  file = file.replace('"done":120', '"done":150');
  forgetSiteData();
  await runCron(e, new Date("2026-10-05T01:30:00Z"));
  await runCron(e, new Date("2026-10-05T02:00:00Z"));
  const sent = posts(calls, "digest");
  expect(sent).toHaveLength(1);
  const fields = sent[0].embeds[0].fields;
  expect(fields[0]).toMatchObject({ name: "System libraries", value: expect.stringContaining("+30 functions") });
  expect(fields[2].value).toBe("1 tested (no change) · 1 show frames (no change) · 1 reach gameplay (no change)");
  expect(fields[3]).toEqual({ name: "Moved up", value: "[Game A reaches Ingame](https://site.test/compatibility/stage:a:Ingame)" });
});

it("posts in the channel picked with /announce, as the bot", async () => {
  await setCursor(T0);
  await announceTo({ merges: "news" });
  const calls = mockFetch({ [PULLS]: () => pulls([pull(2, at(2))]), [CHANNEL_POST]: () => json({ id: "m1" }) });
  await runCron(env, POLL_ONLY);
  expect(posts(calls, "news").map((p) => p.embeds[0].title)).toEqual(["#2 libkernel: PR 2"]);
  expect(calls.find((c) => c.url.includes("/channels/news/"))!.auth).toBe(`Bot ${env.DISCORD_BOT_TOKEN}`);
});

it("sends a kind without a channel where it falls back to, and posts nothing without one", async () => {
  await announceTo({ digest: "daily" });
  await setSetting(env, "g1", "announce", { digest: "daily", releases: "news" });
  const ctx = await makeCtx(env);
  expect(await targets(ctx, "weekly")).toEqual([{ channel: "daily" }]);
  expect(await targets(ctx, "releases")).toEqual([{ channel: "news" }]);
  expect(await targets(ctx, "games")).toEqual([]);
});

it("skips a channel the bot can't post in, without holding up the merges after it", async () => {
  await setCursor(T0);
  await announceTo({ merges: "locked" });
  const calls = mockFetch({ [PULLS]: () => pulls([pull(3, at(3)), pull(2, at(2))]), [CHANNEL_POST]: () => json({ message: "Missing Access" }, 403) });
  await runCron(env, POLL_ONLY);
  expect(posts(calls, "locked")).toHaveLength(2);
  expect(await env.DB.prepare("SELECT number FROM merges ORDER BY number").all()).toMatchObject({ results: [{ number: 2 }, { number: 3 }] });
});
