import { BENCH_REQUIRED_AFTER_SECONDS, MAX_BENCH_BYTES } from "../../../src/lib/bench";
import { MAX_PAD_INPUT_BYTES } from "../../../src/lib/pad-input";
import { MAX_RECIPE_BYTES } from "../../../src/lib/recipe";
import { MAX_REPORT_BYTES } from "../../../src/lib/run-report";
import { acceptUpload } from "../site/reports";
import { baseUrl, log, type Env } from "./env";
import { Bot, EPHEMERAL, privately, submitted, text, value, type Interaction } from "./guild";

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

const WHAT: Record<Kind, string> = { report: "the run report", bench: "the frame-time file", recipe: "the run recipe", input: "the controller input" };

const NOT_LINKED = [
  "Uploads are made under your GitHub account, and yours isn't linked yet. To link it:",
  "1. Click the server's name at the top, then **Linked Roles**.",
  "2. Pick **Contributor** and connect **AnyPS5**, signing in with Discord, then GitHub. You don't need any merges for this; just close the window after connecting.",
  "Then run `/upload` again.",
].join("\n");

type Kind = keyof typeof LIMITS;
type Choices = { titleId: string | null; name: string | null; reached: string | null };
const BIGGEST = Math.max(...Object.values(LIMITS).map(([limit]) => limit));

/** The dialog /upload opens when no file is attached; it comes back as a modal submit with this id. */
export const UPLOAD_FORM = "upload:form";
const MODAL = 9;
const REACHED: [string, string][] = [
  ["No frames: nothing ever showed on screen", "none"],
  ["Presents: frames on screen, but no menu responds yet", "presents"],
  ["Menus: a menu or title screen responds to input", "menus"],
  ["Ingame: gameplay is reached", "ingame"],
  ["Playable: start to finish with minor issues", "playable"],
];

/**
 * `/upload` alone opens a dialog: one box for the files, which are told apart as the site's drop zone does, how far it
 * got, and the game for a report that doesn't say. Attached as options, the files are taken as before.
 */
export function uploadCommand(env: Env, i: Interaction, wait: (p: Promise<unknown>) => void): Response {
  const user = i.member?.user.id ?? i.user?.id;
  if (!user || !i.token) return privately("Use this in the server.");
  if (!env.SITE_DB) return privately("Uploads aren't available here.");
  const options = i.data?.options ?? [];
  const attachments = (i.data?.resolved as { attachments?: Record<string, Attachment> } | undefined)?.attachments ?? {};
  const file = (name: Kind) => attachments[String(value(options, name) ?? "")];
  const files = (["report", "bench", "recipe", "input"] as const).flatMap((kind) => (file(kind) ? [{ kind, attachment: file(kind)! }] : []));
  if (!files.length) return uploadForm();
  if (!files.some((f) => f.kind === "report")) return privately("Attach your anyps5-report.json.");
  for (const f of files) if (f.attachment.size > LIMITS[f.kind][0]) return privately(LIMITS[f.kind][1]);
  const choices = { titleId: text(options, "game") || null, name: text(options, "name") || null, reached: text(options, "reached") || null };
  wait(finish(env, i.token, user, files, choices, wait));
  return Response.json({ type: DEFERRED, data: { flags: EPHEMERAL } });
}

/** Where AnyPS5 leaves each file, at the top of the dialog (upstream docs/user/run-report.md and docs/dev/ENVIRONMENT.md). */
export const WHERE_THE_FILES_ARE = [
  "**Where to find the files**",
  "When the game closes, AnyPS5 writes these next to the game's executable:",
  "- `anyps5-report.json`: the report, always needed",
  "- `anyps5-recipe.json`: how the game was started",
  "- `anyps5-pad.txt`: your button presses (builds from 12 Dec 2026 on)",
  `For the frame rate, start the game with \`APS5_TRACE_SUMMARY_EVERY=30 APS5_TRACE_BENCH=1\`, and it also writes \`aps5-bench-….json.gz\` in the folder you started it from. A run that showed frames for ${BENCH_REQUIRED_AFTER_SECONDS / 60} minute or more needs it.`,
  "No report? A crash or a killed game writes none. Otherwise look in `reports` in the AnyPS5 data folder: `%LOCALAPPDATA%\\AnyPS5` on Windows, `~/.local/share/AnyPS5` on Linux. [More help](https://anyps5.gg/report#upload)",
].join("\n");

function uploadForm(): Response {
  return Response.json({
    type: MODAL,
    data: {
      custom_id: UPLOAD_FORM,
      title: "Upload a run report",
      components: [
        { type: 10, content: WHERE_THE_FILES_ARE },
        {
          type: 18,
          label: "Files",
          description: "anyps5-report.json, plus any of the others from the same run",
          component: { type: 19, custom_id: "files", min_values: 1, max_values: 4, required: true, file_types: [".json", ".gz", ".txt"] },
        },
        {
          type: 18,
          label: "How far it got",
          description: "Past frames on screen, only you can say how far the game got",
          component: { type: 3, custom_id: "reached", required: true, min_values: 1, max_values: 1, options: REACHED.map(([label, value]) => ({ label, value })) },
        },
        {
          type: 18,
          label: "Title ID",
          description: "Only if the report doesn't say which game it was",
          component: { type: 4, custom_id: "game", style: 1, required: false, max_length: 9, placeholder: "PPSA12345" },
        },
        {
          type: 18,
          label: "Game name",
          description: "Only if the game isn't on the compatibility list yet",
          component: { type: 4, custom_id: "name", style: 1, required: false, max_length: 120 },
        },
      ],
    },
  });
}

/** The dialog sent back: its files, sorted once they are read, and the choices. */
export function uploadSubmit(env: Env, i: Interaction, wait: (p: Promise<unknown>) => void): Response {
  const user = i.member?.user.id ?? i.user?.id;
  if (!user || !i.token) return privately("Use this in the server.");
  if (!env.SITE_DB) return privately("Uploads aren't available here.");
  const components = i.data?.components;
  const attachments = (i.data?.resolved as { attachments?: Record<string, Attachment> } | undefined)?.attachments ?? {};
  const files = (picked(components, "files") ?? []).flatMap((id) => (attachments[id] ? [{ attachment: attachments[id]! }] : []));
  if (!files.length) return privately("Attach your anyps5-report.json.");
  const big = files.find((f) => f.attachment.size > BIGGEST);
  if (big) return privately(`${big.attachment.filename} is too big: a frame-time file is at most 8 MB, and the others smaller.`);
  const reached = picked(components, "reached")?.[0];
  const choices = {
    titleId: submitted(components, "game")?.trim() || null,
    name: submitted(components, "name")?.trim() || null,
    reached: reached && reached !== "none" ? reached : null,
  };
  wait(finish(env, i.token, user, files, choices, wait));
  return Response.json({ type: DEFERRED, data: { flags: EPHEMERAL } });
}

/** What was picked in a modal's select or file upload, from either layout Discord uses. */
function picked(components: unknown, id: string): string[] | undefined {
  if (!components || typeof components !== "object") return undefined;
  if (Array.isArray(components)) {
    for (const c of components) {
      const found = picked(c, id);
      if (found) return found;
    }
    return undefined;
  }
  const c = components as { custom_id?: string; values?: unknown; component?: unknown; components?: unknown };
  if (c.custom_id === id && Array.isArray(c.values)) return c.values.map(String);
  return picked(c.component, id) ?? picked(c.components, id);
}

/**
 * Which file this is, as the site's drop zone tells: a controller recording or pad script is text (anyps5-pad….txt,
 * or any .txt, gzipped or not), the frame-time file is aps5-bench-….json.gz, and of the JSON files the recipe says
 * it's one; anything else is taken as the report, which the site then checks.
 */
export function kindOf(filename: string, bytes: Uint8Array): Kind {
  const name = filename.toLowerCase();
  if (/^anyps5-pad/.test(name) || /\.txt(\.gz)?$/.test(name)) return "input";
  if (/^aps5-bench-/.test(name) || name.endsWith(".gz")) return "bench";
  if (/^anyps5-recipe/.test(name)) return "recipe";
  try {
    if (bytes.length <= MAX_RECIPE_BYTES && JSON.parse(new TextDecoder().decode(bytes))?.format === "anyps5-recipe") return "recipe";
  } catch {
    // Not JSON: the site says what's wrong with it as a report.
  }
  return "report";
}

async function finish(
  env: Env,
  token: string,
  discordId: string,
  files: { kind?: Kind; attachment: Attachment }[],
  choices: Choices,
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

    const read = async (f: Attachment): Promise<Uint8Array | null> => {
      if (!CDN.has(new URL(f.url).hostname)) return null;
      const res = await fetch(f.url);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.length > BIGGEST ? null : bytes;
    };
    const sorted: Partial<Record<Kind, { bytes: Uint8Array; name: string }>> = {};
    for (const f of files) {
      const bytes = await read(f.attachment);
      if (!bytes) return void (await answer("Discord didn't hand over the files. Try again in a minute."));
      const kind = f.kind ?? kindOf(f.attachment.filename, bytes);
      const other = sorted[kind];
      if (other) return void (await answer(`Not uploaded: ${other.name} and ${f.attachment.filename} both look like ${WHAT[kind]}. Attach one of each.`));
      if (bytes.length > LIMITS[kind][0]) return void (await answer(`Not uploaded: ${LIMITS[kind][1]}`));
      sorted[kind] = { bytes, name: f.attachment.filename };
    }
    const report = sorted.report?.bytes;
    if (!report) return void (await answer("Not uploaded: none of the files is a run report. Attach the anyps5-report.json AnyPS5 wrote."));
    const bench = sorted.bench?.bytes ?? null;
    const recipe = sorted.recipe?.bytes ?? null;
    const input = sorted.input?.bytes ?? null;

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
    ? "Run `/upload` again and give its **title ID**, like PPSA12345."
    : body.needsName
      ? "Run `/upload` again and give the **game's name** as well."
      : body.needsBench
        ? "Run `/upload` again with its frame-time file (aps5-bench-….json.gz) too."
        : body.needsReached
          ? "Run `/upload` again and choose **how far it got**."
          : "";
  return [`Not uploaded: ${String(body.error ?? "the report was refused.")}`, ...issues, hint].filter(Boolean).join("\n");
}
