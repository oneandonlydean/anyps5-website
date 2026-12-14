import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strings } from "../i18n";
import { spanText } from "./bench";
import { buildLabel, reportBuild, uploadBuild, type BuildData, type Tested } from "./builds";
import { gameSeries } from "./compat-history";
import { getBuilds, getGames, getNeeds, getRetest, getScreenshots, getTested, getTrackedGames } from "./data";
import { loadBotText, loadGenerated } from "./load";
import { HIDDEN_TITLE_IDS } from "./hidden";
import type { Title } from "./schema";
import { openFunctions, tallyWanted } from "./needs";
import { newReportUrl } from "./site";
import { stageRank, type StageOrNone } from "./stages";
import { CATEGORY, getUpdates } from "./updates";
import { getCompatHistory, getCoverage, getLibraryHistory, getProgress, getRelease } from "./upstream";
import { hostArt } from "./art";
import type { RunCard, RunFact } from "./og";

/**
 * Everything the Discord bot answers commands from, in one file it reads from the site's own assets: games, library and
 * shader coverage, what games wait on, the release, the tracked games, the FAQ and data/bot.yaml. Links are paths on
 * the site; the bot adds its domain.
 */

const BLOCKERS_SHOWN = 3;
const WANTED_SHOWN = 15;
const MILESTONES_SHOWN = 8;
const DAY = 864e5;
/** /recent looks back this far; single merges are left out, as the day's digest covers them. */
const RECENT_DAYS = 30;
const RECENT_SHOWN = 80;

/**
 * Who reports how far games get: Discussions reports and uploaded run reports per GitHub account, in total and over the
 * last 30 and 7 days, most first.
 */
function testers(games: Awaited<ReturnType<typeof getGames>>, now: number) {
  const people = new Map<string, { login: string; reports: number; uploads: number; games: Set<string>; month: number; week: number; last: string }>();
  const add = (login: string | null, date: string, slug: string, kind: "reports" | "uploads") => {
    if (!login) return;
    const p = people.get(login.toLowerCase()) ?? { login, reports: 0, uploads: 0, games: new Set<string>(), month: 0, week: 0, last: date };
    p[kind]++;
    p.games.add(slug);
    const age = now - Date.parse(date);
    if (age <= 30 * DAY) p.month++;
    if (age <= 7 * DAY) p.week++;
    if (date > p.last) p.last = date;
    people.set(login.toLowerCase(), p);
  };
  for (const g of games) {
    for (const r of g.reports) add(r.author, r.date, g.slug, "reports");
    for (const u of g.uploads) add(u.login, u.at, g.slug, "uploads");
  }
  const all = [...people.values()].map((p) => ({ login: p.login, reports: p.reports, uploads: p.uploads, games: p.games.size, month: p.month, week: p.week, last: p.last }));
  return {
    totals: {
      testers: all.length,
      reports: all.reduce((n, p) => n + p.reports, 0),
      uploads: all.reduce((n, p) => n + p.uploads, 0),
      month: all.reduce((n, p) => n + p.month, 0),
      week: all.reduce((n, p) => n + p.week, 0),
    },
    // Everyone, most reports first: the leaderboard ranks them by any period, and /profile finds anyone.
    people: all.sort((a, b) => b.reports + b.uploads - (a.reports + a.uploads) || b.last.localeCompare(a.last)),
  };
}

type BotGame = Awaited<ReturnType<typeof getGames>>[number];
const LATEST_LISTED = 5;

type Upload = BotGame["uploads"][number];
type GameReport = BotGame["reports"][number];

/** One uploaded run, as the bot shows it: who ran it where, how far it got, how it ended and how fast it ran. */
function uploadRun(game: BotGame, upload: Upload, builds: BuildData, first: string | undefined) {
  const list = (names: string[] | null, cut: number) => (names ? { names: names.slice(0, LATEST_LISTED), more: Math.max(0, names.length - LATEST_LISTED) + cut } : null);
  const p = upload.perf;
  return {
    source: "upload" as const,
    date: upload.at,
    by: upload.login,
    stage: upload.stage,
    stated: upload.stated ?? null,
    os: upload.os,
    gpu: upload.gpu ?? upload.gpuVendor,
    build: buildLabel(uploadBuild(upload, builds), first),
    version: upload.contentVersion,
    stop: upload.stop,
    recovered: upload.recovered,
    missing: list(upload.missing, upload.truncated.functions),
    unsupported: list(upload.unsupported, upload.truncated.unsupported),
    perf: p ? { fps: p.fps, low1: p.low1, seconds: p.seconds, cap: p.cap, resolution: p.resolutions[0] ?? null, freeze: p.freeze ?? null } : null,
    verified: Boolean(upload.verifiedBy),
    shown: null,
    url: `/compatibility/${game.slug}?report=u${upload.id}`,
  };
}

/** One Discussions report, as the bot shows it. */
function reportRun(report: GameReport, builds: BuildData, first: string | undefined) {
  return {
    source: "report" as const,
    date: report.date,
    by: report.author,
    stage: report.stage,
    stated: null,
    os: report.platform,
    gpu: report.gpu ?? report.gpuVendor,
    // A report that names no build is placed by its date, which is a guess: it isn't shown.
    build: report.build ? buildLabel(reportBuild(report, builds), first) : null,
    buildKind: report.buildKind,
    version: report.version,
    stop: null,
    recovered: false,
    missing: null,
    unsupported: null,
    perf: null,
    verified: false,
    shown: report.shown?.slice(0, 400) ?? null,
    url: report.url,
  };
}

/**
 * A game's newest run, for /game: a Discussions report or an uploaded run report, whichever is newer, with what it
 * says about the system, the build and, for uploads, how the run ended and how fast it ran.
 */
function latestRun(game: BotGame, builds: BuildData, first: string | undefined) {
  const report = game.reports.filter((r) => r.stage || r.shown).sort((a, b) => b.date.localeCompare(a.date))[0];
  const upload = [...game.uploads].sort((a, b) => b.at.localeCompare(a.at))[0];
  if (upload && (!report || upload.at > report.date)) return uploadRun(game, upload, builds, first);
  return report ? reportRun(report, builds, first) : null;
}

/** How long the run behind a stage change is kept for the announcements, which post within minutes. */
const ANNOUNCED_RUNS_DAYS = 14;

/** Where a stage change's picture is served: /bot/cards/runs/stage-astro-bot-ingame.jpg. */
export const runCardPath = (id: string) => `/bot/cards/runs/${id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.jpg`;

const OS_NAME: Record<string, string> = { linux: "Linux", windows: "Windows", macos: "macOS" };
const ENDED: Record<string, string> = {
  "guest-exit": "The game exited",
  "quit-requested": "Ran until closed",
  "runtime-stop": "AnyPS5 stopped it",
  crash: "It crashed",
  "unclean-unknown": "Ended uncleanly",
};

type AnnouncedRun = ReturnType<typeof uploadRun> | ReturnType<typeof reportRun>;

/** The figures a run card shows, from the run: system, build, frame rate, and how it ended or what was missing. */
function runFacts(run: AnnouncedRun): RunFact[] {
  const facts: RunFact[] = [];
  const gpu = run.gpu?.replace(/\((?:R|TM)\)/gi, "").replace(/\s+/g, " ").trim();
  const system = [run.os && (OS_NAME[run.os.toLowerCase()] ?? run.os), gpu].filter(Boolean).join(" · ");
  if (system) facts.push({ label: "System", value: system });
  if (run.build) facts.push({ label: "Build", value: [run.build, run.version && `game ${run.version}`].filter(Boolean).join(" · ") });
  const f = run.perf?.freeze;
  if (f) facts.push({ label: "Performance", value: `${f.typicalFps}\u00a0fps while drawing · froze for ${spanText(f.seconds, "\u00a0")}` });
  else if (run.perf) facts.push({ label: "Performance", value: `${run.perf.fps.toFixed(1)}\u00a0fps average · ${run.perf.low1}\u00a0fps 1%\u00a0low` });
  const missing = run.missing ? run.missing.names.length + run.missing.more : 0;
  if (missing) facts.push({ label: "Result", value: `${missing} missing function${missing === 1 ? "" : "s"}` });
  else if (run.stop) facts.push({ label: "Result", value: (run.stop.kind === "none" && ENDED[run.stop.reason]) || ENDED[run.stop.reason] || "Stopped" });
  return facts;
}

/**
 * The run behind each recent stage change and "reported lower" entry in the games feed, by entry id, so the bot's
 * announcement can show it: the report that set the stage, or the upload that confirmed it, or the first result on
 * the lower release. A stage a maintainer set has no run. Each entry also gets a picture (see runCards).
 */
function announced(games: BotGame[], updates: Awaited<ReturnType<typeof getUpdates>>, builds: BuildData, first: string | undefined, now: number) {
  const bySlug = new Map(games.map((g) => [g.slug, g]));
  const runs: Record<string, AnnouncedRun> = {};
  const cards = new Map<string, RunCard>();
  const paths: Record<string, string> = {};
  const at = (game: BotGame, date: string) => {
    const upload = game.uploads.find((u) => u.at === date);
    if (upload) return uploadRun(game, upload, builds, first);
    const report = game.reports.find((r) => r.date === date);
    return report ? reportRun(report, builds, first) : null;
  };
  for (const u of updates) {
    if ((u.kind !== "stage" && u.kind !== "regression") || !u.game || now - Date.parse(u.date) > ANNOUNCED_RUNS_DAYS * DAY) continue;
    const game = bySlug.get(u.game.slug);
    if (!game) continue;
    let run: AnnouncedRun | null = null;
    if (u.kind === "stage") {
      const event = game.timeline.find((e) => e.stage === u.stage);
      const report = event?.url ? game.reports.find((r) => r.url === event.url) : undefined;
      if (event && event.source !== "maintainer") run = report ? reportRun(report, builds, first) : at(game, event.date);
    } else run = at(game, u.date);
    if (run) runs[u.id] = run;
    const caption =
      u.kind === "regression" ? `Lower than ${u.from} before` : u.from ? `Up from ${u.from}` : u.first ? "First tested" : "First result on a main build";
    paths[u.id] = runCardPath(u.id);
    cards.set(runCardPath(u.id), {
      name: game.name,
      stage: u.stage ?? null,
      caption,
      date: (run?.date ?? u.date).slice(0, 10),
      cover: game.art?.cover ? hostArt(game.art.cover, 440) : null,
      hero: game.art?.hero ? hostArt(game.art.hero, 1280) : null,
      color: game.art?.color ?? null,
      tester: run?.by && /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(run.by) ? { login: run.by, source: run.source === "upload" ? "Uploaded run report" : "Discussions report" } : null,
      facts: run ? runFacts(run) : [{ label: "Result", value: "Set by a maintainer" }],
    });
  }
  return { runs, cards, paths };
}

let cardsCache: Promise<Map<string, RunCard>> | undefined;
/** The pictures of recent stage changes, by path, for src/pages/bot/cards/runs/[card].jpg.ts to draw. */
export const runCards = () => (cardsCache ??= botData().then(() => builtCards!));
let builtCards: Map<string, RunCard> | undefined;

/** A game's furthest stage on each release it was run on, newest first, and whether the newest is a step back. */
const releaseHistory = (tested: Tested | undefined, first: string | undefined) => ({
  releases: (tested?.releases ?? []).slice(0, 4).map((r) => ({ release: r.release ?? (first ? `before ${first}` : "main"), stage: r.stage, results: r.results })),
  regression: tested?.regression ? { was: tested.regression.was.stage, release: tested.regression.was.release } : null,
});

/** The FAQ's HTML answers as Discord markdown. */
const markdown = (html: string) =>
  html
    .replace(/<a href="([^"]+)">(.*?)<\/a>/g, "[$2]($1)")
    .replace(/<\/?(b|strong)>/g, "**")
    .replace(/<\/?code>/g, "`")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!);

/** The furthest stage a game reached on each system ("linux/NVIDIA"), from every report and upload, for /games. */
function systems(game: Awaited<ReturnType<typeof getGames>>[number]): Record<string, StageOrNone> {
  const out: Record<string, StageOrNone> = {};
  const add = (os: string | null, vendor: string | null, stage: StageOrNone | null) => {
    if (!stage || !os || !vendor) return;
    const key = `${os.toLowerCase()}/${vendor.toUpperCase() === "NVIDIA" || vendor.toUpperCase() === "AMD" ? vendor.toUpperCase() : vendor}`;
    if (stageRank(stage) > stageRank(out[key] ?? null)) out[key] = stage;
  };
  for (const r of game.reports) add(r.platform, r.gpuVendor, r.stage);
  for (const u of game.uploads) add(u.os, u.gpuVendor, u.stage as StageOrNone | null);
  return out;
}

/** A heading's anchor, as Astro writes it (github-slugger's rule). */
const anchor = (heading: string) =>
  heading
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

/** MDX prose as Discord markdown: components, HTML and images dropped, site links kept as paths. */
const plain = (mdx: string) =>
  mdx
    .replace(/<[A-Z][\s\S]*?\/>/g, "")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const SECTION_CHARS = 700;

/**
 * A guide section's opening, as Discord markdown: its first blocks up to about SECTION_CHARS, and the block after one
 * that ends in a colon. Tabs and callouts keep their content (the first tab is Linux's); a table becomes a list.
 */
function opening(section: string): string {
  const PLATFORM: Record<string, string> = { linux: "Linux", windows: "Windows", macos: "macOS" };
  const text = section
    .split("\n")
    // A platform tab keeps its name as a label; other component tags go.
    .map((line) => line.replace(/^\s*<Tab platform="(\w+)">\s*$/, (_, p: string) => `**${PLATFORM[p] ?? p}**`))
    .filter((line) => !/^\s*<\/?[A-Z][^>]*>\s*$/.test(line))
    .join("\n")
    // A table's rows as "- **first cell**: the rest", without its header and divider.
    .replace(/(?:^\|.*\|\s*$\n?)+/gm, (table) =>
      table
        .trim()
        .split("\n")
        .slice(2)
        .map((row) => row.split("|").slice(1, -1).map((c) => c.trim()))
        .map(([first, ...others]) => `- **${first}**: ${others.join(" · ")}`)
        .join("\n") + "\n",
    );
  const blocks = plain(text).split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const out: string[] = [];
  for (const block of blocks) {
    const wanted = out.length === 0 || out.at(-1)!.endsWith(":") || out.join("\n\n").length + block.length < SECTION_CHARS;
    if (!wanted) break;
    out.push(block);
  }
  return out.join("\n\n");
}

/**
 * The setup guide's steps (src/content/guide, English), for /setup: each step's summary, and each section's first
 * paragraph with a link to it. Long answers stay on the site.
 */
async function guide() {
  const dir = resolve(process.cwd(), "src/content/guide");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".mdx"));
  const steps = await Promise.all(
    files.map(async (file) => {
      const raw = await readFile(resolve(dir, file), "utf8");
      const front = raw.match(/^---\n([\s\S]*?)\n---\n/);
      const meta = Object.fromEntries((front?.[1] ?? "").split("\n").map((l) => l.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((m) => [m![1], m![2]!.replace(/^["']|["']$/g, "")]));
      const body = raw.slice(front?.[0].length ?? 0);
      const sections = body
        .split(/^## /m)
        .slice(1)
        .map((part) => {
          const [heading, ...rest] = part.split("\n");
          return { heading: heading!.trim(), anchor: anchor(heading!), text: opening(rest.join("\n")) };
        });
      return { slug: file.replace(/\.mdx$/, ""), step: Number(meta.step), title: meta.title ?? file, summary: meta.summary ?? "", sections };
    }),
  );
  return steps.sort((a, b) => a.step - b.step);
}

/** Builds once per site build: the bot's data file and its pictures share it. */
let built: ReturnType<typeof build> | undefined;
export const botData = () => (built ??= build());

async function build() {
  const [games, builds, tested, retest, trackedGames, needs, progress, coverage, release, text, libraryHistory, compatHistory, updates, screenshots, steps] = await Promise.all([
    getGames(),
    getBuilds(),
    getTested(),
    getRetest(),
    getTrackedGames(),
    getNeeds(),
    getProgress(),
    getCoverage(),
    getRelease(),
    loadBotText(),
    getLibraryHistory(),
    getCompatHistory(),
    getUpdates(),
    getScreenshots(),
    guide(),
  ]);
  const titles = await loadGenerated<Record<string, Title>>("titles.json", {});
  const code = await loadGenerated<{ total: number; commits?: number; people: { login: string; contributions: number }[] }>("contributors.json", { total: 0, people: [] });
  const now = Date.now();
  // Games per stage now, a week ago and a month ago (or the first day there is, while there are fewer).
  const series = gameSeries(games, compatHistory, new Date(now).toISOString().slice(0, 10)).days;
  const day = (back: number) => series.at(-1 - back) ?? series[0];
  const firstRelease = builds.releases.at(-1)?.tag;
  const latest = builds.releases[0]?.tag;
  const name = new Map(games.map((g) => [g.slug, g.name]));
  const asset = (pattern: RegExp) => {
    const found = release?.assets.find((a) => pattern.test(a.name));
    return found ? { name: found.name, url: found.url, size: found.size } : null;
  };

  const recentRuns = announced(games, updates, builds, firstRelease, now);
  builtCards = recentRuns.cards;
  const data = {
    generated: new Date().toISOString(),
    games: games.map((g) => {
      const last = retest.get(g.slug)!;
      return {
        slug: g.slug,
        name: g.name,
        kind: g.kind,
        ids: g.titleIds,
        stage: g.stage,
        cover: g.art?.cover ? hostArt(g.art.cover, 240) : null,
        tested: last.lastTested ? { date: last.lastTested, build: last.lastBuild ? buildLabel(last.lastBuild, firstRelease) : null, releasesSince: last.releasesSince } : null,
        blockers: g.blockers.slice(0, BLOCKERS_SHOWN).map((b) => ({ number: b.number, kind: b.kind, title: b.title, url: b.url })),
        thread: g.threads[0]?.url ?? newReportUrl(`${g.name} (${g.titleIds[0]})`),
        systems: systems(g),
        latest: latestRun(g, builds, firstRelease),
        runs: {
          reports: g.reports.length,
          uploads: g.uploads.length,
          testers: new Set([...g.reports.map((r) => r.author), ...g.uploads.map((u) => u.login)].filter(Boolean).map((l) => l!.toLowerCase())).size,
        },
        history: releaseHistory(tested.get(g.slug), firstRelease),
        retest: { stale: last.stale, ready: last.ready, fixed: [...last.fixed.functions.slice(0, 4), ...last.fixed.issues.slice(0, 3).map((i) => `#${i.number}`)] },
      };
    }),
    libraries: progress && {
      done: progress.libraries.done,
      total: progress.libraries.total,
      groups: progress.libraries.groups.map((l) => ({ name: l.label, done: l.done, total: l.total })),
      // The record keeps them oldest first; /progress lists the newest.
      milestones: [...(libraryHistory?.milestones ?? [])].sort((a, b) => b.date.localeCompare(a.date)).slice(0, MILESTONES_SHOWN),
    },
    shaders: coverage && {
      decoded: coverage.instructions.decoded,
      translated: coverage.instructions.translated,
      total: coverage.instructions.total,
      dpp: coverage.dpp,
      formats: coverage.formats,
      throws: { total: coverage.throws.total, areas: coverage.throws.areas.slice(0, 5) },
      untranslated: coverage.untranslated.slice(0, 20),
    },
    stages: { now: day(0)?.counts ?? {}, week: { date: day(7)?.date ?? null, counts: day(7)?.counts ?? {} }, month: { date: day(30)?.date ?? null, counts: day(30)?.counts ?? {} } },
    testers: testers(games, now),
    /** The run behind each recent stage change in the games feed, by entry id (stage:<slug>:<stage>), for announcements. */
    runs: recentRuns.runs,
    /** The picture of each recent stage change, by entry id (a path on the site). */
    cards: recentRuns.paths,
    /** Store games the site hides (hidden.ts), by name: not listed anywhere, but the automod still knows them. */
    hiddenGames: [...new Set([...HIDDEN_TITLE_IDS].map((id) => titles[id]?.name).filter((n): n is string => Boolean(n)))],
    /**
     * Commits as the home page counts them: on the default branch, by everyone who authored one (people without a GitHub
     * account included), and per GitHub login, for the bot to show next to merged pull requests.
     */
    commits: {
      total: code.commits ?? code.people.reduce((n, p) => n + p.contributions, 0),
      people: code.total,
      byLogin: Object.fromEntries(code.people.map((p) => [p.login.toLowerCase(), p.contributions])),
    },
    /** Games stuck on at least one missing function. */
    wantedGames: [...needs.values()].filter((n) => openFunctions(n).length > 0).length,
    wanted: tallyWanted(needs, openFunctions, (f) => f.name)
      .slice(0, WANTED_SHOWN)
      .map(({ item, games: slugs }) => ({ name: item.name, library: item.library, games: slugs.map((s) => name.get(s) ?? s) })),
    release: release && {
      tag: release.tag,
      name: release.name,
      url: release.url,
      published: release.published,
      downloads: { linux: asset(/^relinker-v[\d.]+$/), windows: asset(/^relinker-v[\d.]+\.exe$/), librariesLinux: asset(/^prx-linux-v[\d.]+\.zip$/), librariesWindows: asset(/^prx-windows-v[\d.]+\.zip$/) },
    },
    tracked: latest
      ? {
          release: latest,
          // Furthest first, so the bot can list them as they are.
          games: trackedGames
            .map((g) => {
              const on = tested.get(g.slug)?.releases.find((r) => r.release === latest);
              return { slug: g.slug, name: g.name, stage: on?.stage ?? null, ready: retest.get(g.slug)?.ready ?? false };
            })
            .sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || a.name.localeCompare(b.name)),
        }
      : null,
    /** The Updates feed's last month, newest first, for /recent. */
    recent: updates
      .filter((u) => u.kind !== "merge" && now - Date.parse(u.date) <= RECENT_DAYS * DAY)
      .slice(0, RECENT_SHOWN)
      .map((u) => ({ kind: u.kind, category: CATEGORY[u.kind], date: u.date, title: u.title, url: u.url, game: u.game?.slug ?? null })),
    /** Community screenshots, for /screenshot: the site's WebP copy, who took it and where it was posted. */
    screenshots: [...screenshots].flatMap(([slug, list]) =>
      list.map((s) => ({ slug, image: `/community/${s.id}-full.webp`, author: s.author, url: s.url, date: s.date, stage: s.stage })),
    ),
    guide: steps,
    faq: strings("en").faq.groups.flatMap((group, gi) => group.questions.map(({ q, a }, qi) => ({ id: `q${gi + 1}-${qi + 1}`, q, a: markdown(a) }))),
    answers: text.answers,
    rules: text.rules.trim() || null,
  };
  return data;
}

export type BotData = Awaited<ReturnType<typeof build>>;
