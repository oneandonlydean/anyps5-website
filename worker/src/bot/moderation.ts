import type { Env } from "./env";
import {
  addCase,
  Bot,
  canModerate,
  canTakeBack,
  caseEntry,
  displayName,
  nameOf,
  formatDuration,
  guildInfo,
  logCase,
  noticeFor,
  P,
  parseDuration,
  privately,
  profile,
  refused,
  takeBack,
  text,
  topRole,
  value,
  type Case,
  type Interaction,
  type Option,
} from "./guild";

/**
 * Moderation commands, as Carl-bot had them: /ban, /unban, /kick, /timeout, /untimeout, /warn, /warnings, /unwarn,
 * /purge, /slowmode, /lock and /unlock. Discord decides who can run each one (default_member_permissions in
 * scripts/commands.mjs); this checks that a moderator only acts on members below them, records a numbered case, tells
 * the member by direct message, and posts the case to the server's moderation log.
 */

export const MODERATION = new Set(["ban", "unban", "kick", "timeout", "untimeout", "warn", "warnings", "unwarn", "purge", "slowmode", "lock", "unlock"]);

const MAX_TIMEOUT = 28 * 86400;
/** Discord only bulk-deletes messages younger than 14 days. */
const BULK_AGE_MS = 14 * 86400_000 - 60_000;
const LOCKED = P.SEND_MESSAGES | P.SEND_MESSAGES_IN_THREADS | P.CREATE_PUBLIC_THREADS | P.CREATE_PRIVATE_THREADS;
/** Cases on a page of /warnings; each active one gets a button, and Discord allows 25 buttons in all. */
const WARNINGS_PAGE = 8;
const UPDATE_MESSAGE = 7;
/** How far back /purge clears a member's messages across the server, unless told otherwise. */
const PURGE_HOURS = 24;

/** Discord's snowflake ids carry their creation time. */
const createdAt = (id: string) => Number(BigInt(id) >> 22n) + 1420070400000;

type Act = "ban" | "kick" | "timeout" | "untimeout" | "warn";
const PAST: Record<Act, string> = { ban: "Banned", kick: "Kicked", timeout: "Timed out", untimeout: "Lifted the timeout on", warn: "Warned" };
const INFINITIVE: Record<Act, string> = { ban: "ban", kick: "kick", timeout: "time out", untimeout: "lift the timeout on", warn: "warn" };

export async function moderation(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  const caller = i.member?.user.id;
  const name = i.data?.name ?? "";
  if (!guild || !caller || !i.member) return privately("Use this in a server.");
  const options = i.data?.options ?? [];
  const bot = new Bot(env);

  switch (name) {
    case "ban":
    case "kick":
    case "timeout":
    case "untimeout":
    case "warn":
      return act(bot, i, guild, caller, name, options);
    case "unban":
      return unban(bot, guild, caller, options);
    case "warnings": {
      const view = await warningsView(env, guild, String(value(options, "user") ?? "") || ALL, 0);
      return privately(view.content, { embeds: view.embeds, components: view.components });
    }
    case "unwarn":
      return unwarn(env, guild, options);
    case "purge":
      return purge(bot, i, options);
    case "slowmode":
      return slowmode(bot, i, options);
    case "lock":
    case "unlock":
      return lock(bot, i, guild, name === "lock", options);
  }
  return privately("Unknown command.");
}

async function act(bot: Bot, i: Interaction, guild: string, caller: string, action: Act, options: Option[]): Promise<Response> {
  const target = String(value(options, "user") ?? "");
  const user = i.data?.resolved?.users?.[target];
  const member = i.data?.resolved?.members?.[target];
  const reason = text(options, "reason") || null;
  const who = user ? `**${user.username}**` : `<@${target}>`;

  if (!target) return privately("Pick a member.");
  if (target === caller) return privately(`You can't ${INFINITIVE[action]} yourself.`);
  if (target === bot.env.DISCORD_CLIENT_ID) return privately(`I can't ${INFINITIVE[action]} myself.`);
  if (!member && action !== "ban") return privately(`${who} isn't in this server.`);

  let duration: number | null = null;
  if (action === "timeout") {
    duration = parseDuration(text(options, "duration")) ?? null;
    if (!duration) return privately("Give the duration like `10m`, `1h`, `2d` or `1w`.");
    if (duration > MAX_TIMEOUT) return privately("Discord allows timeouts of up to 28 days.");
  }

  const server = await guildInfo(bot, guild);
  if (member) {
    if (target === server.owner_id) return privately(`You can't ${INFINITIVE[action]} the server owner.`);
    if (caller !== server.owner_id && topRole(server, i.member!.roles) <= topRole(server, member.roles)) {
      return privately(`You can't ${INFINITIVE[action]} ${who}: their highest role is the same as or above yours.`);
    }
  }

  // A member who's kicked or banned can't get a message afterwards, so they're told first.
  const notice = { content: noticeFor({ action, reason, duration }, server.name) };
  const toldFirst = member && (action === "ban" || action === "kick") ? await bot.dm(target, notice) : undefined;

  const audit = `${reason ?? "No reason given"} (by ${i.member!.user.username})`;
  let status = 204;
  if (action === "ban") {
    const seconds = Number(value(options, "delete_messages") ?? 0);
    status = await bot.status("discord ban", "PUT", `/guilds/${guild}/bans/${target}`, { delete_message_seconds: seconds }, audit);
  } else if (action === "kick") {
    status = await bot.status("discord kick", "DELETE", `/guilds/${guild}/members/${target}`, undefined, audit);
  } else if (action === "timeout" || action === "untimeout") {
    const until = action === "timeout" ? new Date(Date.now() + duration! * 1000).toISOString() : null;
    status = await bot.status("discord timeout", "PATCH", `/guilds/${guild}/members/${target}`, { communication_disabled_until: until }, audit);
  }
  if (status >= 300) return privately(refused(status, `${INFINITIVE[action]} ${who}`));

  const c = await addCase(bot.env, { guild_id: guild, action, user_id: target, moderator_id: caller, reason, duration, user_name: user ? displayName(user) : null });
  const told = toldFirst ?? (await bot.dm(target, notice));
  await logCase(bot, c, user);
  return privately(
    `${PAST[action]} ${who}${duration ? ` for ${formatDuration(duration)}` : ""} (case ${c.number}). ${told ? "They were told by direct message." : "They don't accept direct messages, so they weren't told."}`,
  );
}

async function unban(bot: Bot, guild: string, caller: string, options: Option[]): Promise<Response> {
  const target = String(value(options, "user") ?? "");
  const reason = text(options, "reason") || null;
  const status = await bot.status("discord unban", "DELETE", `/guilds/${guild}/bans/${target}`, undefined, reason ?? undefined);
  if (status === 404) return privately(`<@${target}> isn't banned.`);
  if (status >= 300) return privately(refused(status, `unban <@${target}>`));
  const c = await addCase(bot.env, { guild_id: guild, action: "unban", user_id: target, moderator_id: caller, reason, duration: null });
  await logCase(bot, c);
  return privately(`Unbanned <@${target}> (case ${c.number}).`);
}

/** /warnings with no member: every active warning and timeout in the server. */
const ALL = "all";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * A page of /warnings: one member's whole record, or with ALL every active warning and timeout in the server. Each
 * warning or timeout that still counts has a Remove button, and older pages are a click away.
 */
/**
 * Names Discord knows for the members and moderators on a page whose cases don't have them, looked up at once: a
 * mention shows only an id until the reader's Discord has loaded that member.
 */
async function lookUpNames(env: Env, cases: Case[], scope: string): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const c of cases) {
    if (!c.user_name) ids.add(c.user_id);
    if (/^\d+$/.test(c.moderator_id) && c.moderator_id !== "0" && c.moderator_id !== env.DISCORD_CLIENT_ID) ids.add(c.moderator_id);
  }
  if (scope !== ALL && !cases.some((c) => c.user_name)) ids.add(scope);
  const bot = new Bot(env);
  const found = await Promise.all([...ids].map(async (id) => [id, await nameOf(bot, id)] as const));
  const names = new Map<string, string>();
  for (const [id, name] of found) if (name) names.set(id, name);
  for (const c of cases) if (c.user_name) names.set(c.user_id, c.user_name);
  return names;
}

async function warningsView(env: Env, guild: string, scope: string, page: number, note = ""): Promise<{ content: string; embeds: unknown[]; components: unknown[] }> {
  const everyone = scope === ALL;
  const where = everyone ? "guild_id = ? AND active = 1 AND action IN ('warn', 'timeout')" : "guild_id = ? AND user_id = ?";
  const binds = everyone ? [guild] : [guild, scope];
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM cases WHERE ${where}`).bind(...binds).first<number>("n")) ?? 0;
  const pages = Math.max(1, Math.ceil(total / WARNINGS_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const { results } = await env.DB.prepare(`SELECT * FROM cases WHERE ${where} ORDER BY number DESC LIMIT ? OFFSET ?`)
    .bind(...binds, WARNINGS_PAGE, page * WARNINGS_PAGE)
    .all<Case>();

  const names = await lookUpNames(env, results, scope);
  const who = everyone ? "" : names.has(scope) ? profile(scope, names.get(scope)!) : `<@${scope}>`;
  let header: string;
  if (everyone) {
    header = total ? `**${total}** ${total === 1 ? "warning or timeout still counts" : "warnings and timeouts still count"} toward automod's ladder, newest first.` : "Nobody has a warning or timeout that still counts.";
  } else if (!total) {
    header = `${who} has a clean record.`;
  } else {
    const active = (await env.DB.prepare("SELECT COUNT(*) AS n FROM cases WHERE guild_id = ? AND user_id = ? AND active = 1 AND action IN ('warn', 'timeout')").bind(guild, scope).first<number>("n")) ?? 0;
    header = `${who}: ${plural(total, "case")}, **${active}** still counting toward automod's ladder.`;
  }
  const entries = results.map((c) => caseEntry(c, env.DISCORD_CLIENT_ID, names, everyone)).join("\n\n");
  const removable = results.filter(canTakeBack);
  const footer = [
    ...(pages > 1 ? [`Page ${page + 1} of ${pages}.`] : []),
    ...(removable.length ? ["Remove takes one back: it stays on the record but no longer counts toward automod's warning, timeout, ban ladder."] : []),
  ];
  const content = [...(note ? [note, ""] : []), header, ...(footer.length ? ["", ...footer] : [])].join("\n");
  // The cases go in an embed, which holds twice what a message does: enough for each one's removed message.
  const embeds = entries ? [{ description: entries.length > 4096 ? `${entries.slice(0, 4095)}…` : entries, color: 0xf0b232 }] : [];

  const buttons = removable.map((c) => ({ type: 2, style: 4, label: `Remove #${c.number}`, custom_id: `warnings:remove:${c.number}:${scope}:${page}` }));
  const rows: unknown[] = [];
  for (let n = 0; n < buttons.length; n += 5) rows.push({ type: 1, components: buttons.slice(n, n + 5) });
  if (pages > 1) {
    rows.push({
      type: 1,
      components: [
        { type: 2, style: 2, label: "Newer", emoji: { name: "◀️" }, custom_id: `warnings:page:${scope}:${page - 1}`, disabled: page === 0 },
        { type: 2, style: 2, label: "Older", emoji: { name: "▶️" }, custom_id: `warnings:page:${scope}:${page + 1}`, disabled: page >= pages - 1 },
      ],
    });
  }
  return { content, embeds, components: rows };
}

async function unwarn(env: Env, guild: string, options: Option[]): Promise<Response> {
  return privately((await takeBack(env, guild, Number(value(options, "case")))).text);
}

/**
 * Buttons: Remove and the page arrows on /warnings, and Take back on a warning or timeout in the moderation log. Only
 * members who can time out members may use them, whoever can see the message.
 */
export async function moderationClick(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  if (!guild || !i.member) return privately("Use this in a server.");
  if (!canModerate(i)) return privately("Only moderators who can time out members can do that.");
  const [kind, verb, ...rest] = (i.data?.custom_id ?? "").split(":");
  const update = (data: Record<string, unknown>) => Response.json({ type: UPDATE_MESSAGE, data: { allowed_mentions: { parse: [] }, ...data } });

  if (kind === "warnings" && verb === "page") {
    const [scope, page] = rest;
    return update(await warningsView(env, guild, scope!, Number(page)));
  }
  if (kind === "warnings" && verb === "remove") {
    const [number, scope, page] = rest;
    const done = await takeBack(env, guild, Number(number));
    return update(await warningsView(env, guild, scope!, Number(page), `${done.ok ? "✅" : "⚠️"} ${done.text}`));
  }
  if (kind === "case" && verb === "undo") {
    const done = await takeBack(env, guild, Number(rest[0]));
    if (!done.ok) return privately(done.text);
    const [embed] = i.message?.embeds ?? [];
    const fields = [...((embed?.fields as unknown[]) ?? []), { name: "Taken back", value: `By <@${i.member.user.id}> <t:${Math.floor(Date.now() / 1000)}:R>: it no longer counts toward the ladder.` }];
    return update({ embeds: embed ? [{ ...embed, fields, color: 0x80848e }] : [], components: [] });
  }
  return privately("Unknown button.");
}

/**
 * /purge with a count clears this channel's latest messages (only the member's, with a user). With only a user it clears
 * theirs in every channel, from what the gateway saw: it keeps a week of messages, and its queue does the deleting, so
 * a big clean-up never runs into the 3 seconds Discord gives a reply.
 */
async function purge(bot: Bot, i: Interaction, options: Option[]): Promise<Response> {
  const channel = i.channel_id!;
  const from = String(value(options, "user") ?? "");
  if (value(options, "count") === undefined) {
    return from ? purgeEverywhere(bot, i, from, options) : privately("Give a count to clear this channel, or a member to clear their messages across the server.");
  }
  const count = Math.min(100, Math.max(1, Number(value(options, "count"))));
  const res = await bot.call("discord messages", "GET", `/channels/${channel}/messages?limit=100`);
  if (!res.ok) {
    await res.body?.cancel();
    return privately(refused(res.status, "read this channel"));
  }
  const recent = await res.json<{ id: string; author: { id: string }; pinned?: boolean }[]>();
  const matching = recent.filter((m) => !m.pinned && (!from || m.author.id === from)).slice(0, count);
  const young = matching.filter((m) => Date.now() - createdAt(m.id) < BULK_AGE_MS).map((m) => m.id);
  const old = matching.length - young.length;
  if (!young.length) return privately(old ? "Those messages are older than 14 days, which Discord won't bulk delete." : "No messages to delete.");

  const reason = `Purge by ${i.member!.user.username}`;
  const status =
    young.length === 1
      ? await bot.status("discord delete", "DELETE", `/channels/${channel}/messages/${young[0]}`, undefined, reason)
      : await bot.status("discord bulk delete", "POST", `/channels/${channel}/messages/bulk-delete`, { messages: young }, reason);
  if (status >= 300) return privately(refused(status, "delete messages here"));
  return privately(
    `Deleted ${young.length} message${young.length === 1 ? "" : "s"}${from ? ` from <@${from}>` : ""}.${old ? ` ${old} older than 14 days were left, since Discord won't bulk delete them.` : ""} Pinned messages are never deleted.`,
  );
}

async function purgeEverywhere(bot: Bot, i: Interaction, from: string, options: Option[]): Promise<Response> {
  const gateway = bot.env.GATEWAY;
  if (!gateway) return privately("Clearing a member's messages across the server needs the bot's live connection, which doesn't run here. Add a count to clear this channel.");
  const hours = Number(value(options, "within") ?? PURGE_HOURS);
  const span = formatDuration(hours * 3600);
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const { messages, channels } = await gateway.getByName("gateway").purge(i.guild_id!, from, since, `Purge by ${i.member!.user.username}`);
  if (!messages) return privately(`I haven't seen any messages from <@${from}> in the last ${span}. Add a count to clear their recent ones in this channel instead.`);
  return privately(
    `Deleting ${messages} message${messages === 1 ? "" : "s"} from <@${from}> in ${channels} channel${channels === 1 ? "" : "s"}, from the last ${span}. A big clean-up takes a minute or so.`,
  );
}

async function slowmode(bot: Bot, i: Interaction, options: Option[]): Promise<Response> {
  const channel = String(value(options, "channel") ?? i.channel_id);
  const seconds = Number(value(options, "seconds") ?? 0);
  const status = await bot.status("discord slowmode", "PATCH", `/channels/${channel}`, { rate_limit_per_user: seconds }, `Slowmode by ${i.member!.user.username}`);
  if (status >= 300) return privately(refused(status, "change the slowmode there"));
  return privately(seconds ? `Slowmode in <#${channel}> is now ${formatDuration(seconds)}.` : `Turned off slowmode in <#${channel}>.`);
}

interface Overwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

async function lock(bot: Bot, i: Interaction, guild: string, locking: boolean, options: Option[]): Promise<Response> {
  const channel = String(value(options, "channel") ?? i.channel_id);
  const reason = text(options, "reason");
  const res = await bot.call("discord channel", "GET", `/channels/${channel}`);
  if (!res.ok) {
    await res.body?.cancel();
    return privately(refused(res.status, "read that channel"));
  }
  const { permission_overwrites = [] } = await res.json<{ permission_overwrites?: Overwrite[] }>();
  const everyone = permission_overwrites.find((o) => o.id === guild) ?? { id: guild, type: 0, allow: "0", deny: "0" };
  let allow = BigInt(everyone.allow);
  let deny = BigInt(everyone.deny);
  if (locking === Boolean(deny & P.SEND_MESSAGES)) return privately(`<#${channel}> is already ${locking ? "locked" : "unlocked"}.`);
  if (locking) {
    allow &= ~LOCKED;
    deny |= LOCKED;
  } else deny &= ~LOCKED;

  // Posted before locking, since afterwards the bot may not be able to post there either.
  const notice = { content: `${locking ? "🔒 This channel is locked." : "🔓 This channel is unlocked."}${reason ? ` ${reason}` : ""}` };
  if (locking) await bot.post(channel, notice);
  const status = await bot.status(
    "discord overwrite",
    "PUT",
    `/channels/${channel}/permissions/${guild}`,
    { type: 0, allow: allow.toString(), deny: deny.toString() },
    `${locking ? "Lock" : "Unlock"} by ${i.member!.user.username}`,
  );
  if (status >= 300) return privately(refused(status, `${locking ? "lock" : "unlock"} that channel`));
  if (!locking) await bot.post(channel, notice);
  return privately(
    locking ? `Locked <#${channel}>. Administrators and roles allowed to send there can still post. \`/unlock\` opens it again.` : `Unlocked <#${channel}>.`,
  );
}
