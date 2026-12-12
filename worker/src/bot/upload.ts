import { MAX_BENCH_BYTES } from "../../../src/lib/bench";
import { MAX_PAD_INPUT_BYTES } from "../../../src/lib/pad-input";
import { MAX_RECIPE_BYTES } from "../../../src/lib/recipe";
import { MAX_REPORT_BYTES } from "../../../src/lib/run-report";
import { acceptUpload } from "../site/reports";
import { baseUrl, log, type Env } from "./env";
import { Bot, EPHEMERAL, privately, text, value, type Interaction } from "./guild";

/**
 * /upload: a run report sent from Discord, as the site's /report page takes it. The member's linked GitHub account
 * (from Linked Roles) is the uploader, so the site's rules all apply the same: the checks, the daily limit, review,
 * blocked accounts, and a second tester confirming before a game's stage moves.
 *
 * Reading the files and checking them can take longer than Discord's three seconds, so the reply is deferred and
 * filled in afterwards.
 */

const DEFERRED = 5;
/** Where Discord keeps the files people attach. */
const CDN = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  url: string;
}

const LIMITS = {
  report: [MAX_REPORT_BYTES, "A run report is at most 64 KB."],
  bench: [MAX_BENCH_BYTES, "A frame-time file is at most 8 MB."],
  recipe: [MAX_RECIPE_BYTES, "A run recipe is at most 32 KB."],
  input: [MAX_PAD_INPUT_BYTES, "A controller recording is at most 4 MB. Compress it with gzip if it's bigger."],
} as const;

const NOT_LINKED = [
  "Uploads are made under your GitHub account, and yours isn't linked yet. To link it:",
  "1. Click the server's name at the top, then **Linked Roles**.",
  "2. Pick **Contributor** and connect **AnyPS5**, signing in with Discord, then GitHub. You don't need any merges for this; just close the window after connecting.",
  "Then run `/upload` again.",
].join("\n");

export function uploadCommand(env: Env, i: Interaction, wait: (p: Promise<unknown>) => void): Response {
  const user = i.member?.user.id ?? i.user?.id;
  if (!user || !i.token) return privately("Use this in the server.");
  if (!env.SITE_DB) return privately("Uploads aren't available here.");
  const options = i.data?.options ?? [];
  const attachments = (i.data?.resolved as { attachments?: Record<string, Attachment> } | undefined)?.attachments ?? {};
  const file = (name: keyof typeof LIMITS) => attachments[String(value(options, name) ?? "")];
  const files = { report: file("report"), bench: file("bench"), recipe: file("recipe"), input: file("input") };
  if (!files.report) return privately("Attach your anyps5-report.json.");
  for (const [name, f] of Object.entries(files) as [keyof typeof LIMITS, Attachment | undefined][]) {
    if (f && f.size > LIMITS[name][0]) return privately(LIMITS[name][1]);
  }
  const choices = { titleId: text(options, "game") || null, name: text(options, "name") || null, reached: text(options, "reached") || null };
  wait(finish(env, i.token, user, files, choices, wait));
  return Response.json({ type: DEFERRED, data: { flags: EPHEMERAL } });
}

async function finish(
  env: Env,
  token: string,
  discordId: string,
  files: Record<keyof typeof LIMITS, Attachment | undefined>,
  choices: { titleId: string | null; name: string | null; reached: string | null },
  wait: (p: Promise<unknown>) => void,
): Promise<void> {
  const bot = new Bot(env);
  const answer = (content: string) =>
    bot.status("discord upload reply", "PATCH", `/webhooks/${env.DISCORD_CLIENT_ID}/${token}/messages/@original`, { content: content.slice(0, 2000), allowed_mentions: { parse: [] } });
  try {
    const linked = await env.DB.prepare("SELECT github_id, github_login FROM users WHERE discord_id = ? AND github_id IS NOT NULL")
      .bind(discordId)
      .first<{ github_id: number; github_login: string }>();
    if (!linked) return void (await answer(NOT_LINKED));

    const read = async (f: Attachment | undefined, limit: number): Promise<Uint8Array | null | "bad"> => {
      if (!f) return null;
      if (!CDN.has(new URL(f.url).hostname)) return "bad";
      const res = await fetch(f.url);
      if (!res.ok) return "bad";
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.length > limit ? "bad" : bytes;
    };
    const report = await read(files.report, MAX_REPORT_BYTES);
    const bench = await read(files.bench, MAX_BENCH_BYTES);
    const recipe = await read(files.recipe, MAX_RECIPE_BYTES);
    const input = await read(files.input, MAX_PAD_INPUT_BYTES);
    if (report === "bad" || bench === "bad" || recipe === "bad" || input === "bad" || !report) return void (await answer("Discord didn't hand over the files. Try again in a minute."));

    // The site's account for this GitHub user, made on their first upload if they've never signed in there.
    const db = env.SITE_DB!;
    const now = Math.floor(Date.now() / 1000);
    await db
      .prepare("INSERT INTO accounts (github_id, login, created_at) VALUES (?, ?, ?) ON CONFLICT(github_id) DO UPDATE SET login = excluded.login")
      .bind(linked.github_id, linked.github_login, now)
      .run();
    const account = await db.prepare("SELECT github_id, login, avatar, blocked FROM accounts WHERE github_id = ?").bind(linked.github_id).first<{
      github_id: number;
      login: string;
      avatar: string | null;
      blocked: number;
    }>();

    const res = await acceptUpload(env, account!, { report, bench, recipe, input }, choices, baseUrl(env), wait);
    const body = await res.json<Record<string, unknown>>();
    await answer(res.ok ? accepted(env, body, linked.github_login, Boolean(choices.name)) : refused(body));
  } catch (err) {
    log("upload_failed", { error: String(err) });
    await answer("Something went wrong on our side, so nothing was uploaded. Try again in a few minutes.");
  }
}

function accepted(env: Env, body: Record<string, unknown>, login: string, named: boolean): string {
  const titleId = String(body.titleId);
  const what = `**${titleId}**, ${body.stage}${typeof body.fps === "number" ? `, measured at ${body.fps.toFixed(1)} fps` : ""}`;
  const next = body.verified
    ? "As a maintainer's report it's approved and confirmed already. The game's page updates after the next site update, in a few minutes."
    : body.status === "review"
      ? named
        ? "A maintainer checks new games first; the game gets its page once they have."
        : "Something in it needs a maintainer to look at it first; it shows once they have."
      : "It shows on the game's page after the next site update, in a few minutes, and moves the game's stage once another tester or a Discussions report confirms it.";
  return `Thanks! Uploaded as **${login}**: ${what}.\n${next}\n${baseUrl(env)}/compatibility?q=${encodeURIComponent(titleId)}`;
}

/** The site's refusal, with what to do: choose the game, name it, or add the frame-time file. */
function refused(body: Record<string, unknown>): string {
  const issues = Array.isArray(body.issues) ? body.issues.slice(0, 5).map((x) => `- ${typeof x === "string" ? x : JSON.stringify(x)}`) : [];
  const hint = body.needsGame
    ? "Run `/upload` again with **game** set to its title ID, like PPSA12345."
    : body.needsName
      ? "Run `/upload` again with the game's **name** as well."
      : body.needsBench
        ? "Run `/upload` again with the frame-time file as **bench**."
        : body.needsReached
          ? "Run `/upload` again with **reached** set to how far it got."
          : "";
  return [`Not uploaded: ${String(body.error ?? "the report was refused.")}`, ...issues, hint].filter(Boolean).join("\n");
}
