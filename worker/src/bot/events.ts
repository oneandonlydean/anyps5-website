import { scan, type Filter, type MessageFacts, type RulesIndex, type Verdict } from "./automod-rules";
import { actionOf, displayName, P, permissionsOf, profile, type Automod, type HoneypotAction, type Member, type Role, type Settings, type User } from "./guild";
import { emojiKey, type ReactionPanel } from "./roles";
import { renderWelcome } from "./settings";

/**
 * What the bot does with what happens in the server, as the gateway (gateway.ts) sees it: automod, message and member
 * logs, welcome and goodbye messages, and roles for new members. Everything here decides; nothing calls Discord. The
 * calls are jobs, which the gateway queues and runs (jobs.ts), so a failed call is retried and the connection never
 * waits on one.
 */

export type Job =
  | { kind: "post"; channel: string; message: Record<string, unknown>; /** Deleted again after this many seconds. */ expires?: number }
  /**
   * A member log entry that says who did it, from the audit log: who kicked or banned a member who left, who changed
   * their roles, nickname or timeout. Posted as it is if the audit log has nothing.
   */
  | { kind: "memberlog"; guild: string; channel: string; user: User; message: Record<string, unknown>; at: number; change: "left" | "updated"; roles?: string[] }
  | { kind: "delete"; channel: string; message: string; reason: string }
  /** A direct message; nothing happens if they don't accept them. */
  | { kind: "dm"; user: string; message: Record<string, unknown> }
  | { kind: "role"; guild: string; user: string; role: string; reason: string; remove?: boolean }
  /** Takes a member's reaction off a message: a unique reaction panel's other choice. */
  | { kind: "unreact"; channel: string; message: string; emoji: string; user: string }
  | {
      kind: "strike";
      guild: string;
      server: string;
      channel: string;
      user: User;
      filter: Filter;
      why: string;
      /** Skips the warning: hacked accounts and phishing. */
      severe: boolean;
      /** The rules channel the warning points to. */
      rules: string | null;
      /** How long the timeout lasts. */
      minutes: number;
      /** What the removed message said, for the case; jobs queued before it was kept don't have it. */
      content?: string;
    }
  | { kind: "ban"; guild: string; user: User; banned: boolean }
  /** Someone posted in the honeypot channel. */
  | { kind: "honeypot"; guild: string; server: string; channel: string; user: User; action: HoneypotAction }
  | { kind: "sticky"; channel: string }
  /** Deletes up to 100 messages in one channel, for /purge across the server. */
  | { kind: "purge"; channel: string; messages: string[]; reason: string };

export interface GuildState {
  id: string;
  name: string;
  owner_id: string;
  roles: Role[];
  memberCount: number;
  /** The server's rules channel, if it's a community server with one. */
  rulesChannel: string | null;
  /** Threads and the channel each sits in, so automod's ignored channels cover their threads. */
  parents: Map<string, string>;
}

/** What the gateway remembers of a member, to log what changed. Pending: hasn't accepted the server's rules yet. */
export interface KnownMember {
  nick: string | null;
  roles: string[];
  pending: boolean;
  /** When their timeout ends; members saved before this was kept don't have it. */
  timeout?: string | null;
}

const known = (m: Member): KnownMember => ({ nick: m.nick ?? null, roles: m.roles, pending: Boolean(m.pending), timeout: m.communication_disabled_until ?? null });

export interface CachedMessage {
  id: string;
  guild_id: string;
  channel_id: string;
  author_id: string;
  author_name: string;
  content: string;
  attachments: string[];
  created_at: number;
}

/** The gateway's memory and storage, as events need it. Tests give a plain in-memory one. */
export interface World {
  /** The bot's own user id: its messages never move a sticky or get checked. */
  botId: string;
  /** Channels with a sticky message that isn't paused. */
  hasSticky(channel: string): boolean;
  /** When each sticky channel last had its sticky queued to move, so a burst of messages moves it once. */
  stickyQueued: Map<string, number>;
  settings(guild: string): Settings | undefined;
  guild(guild: string): GuildState | undefined;
  message(id: string): CachedMessage | undefined;
  saveMessage(m: CachedMessage): void;
  /** Deleted messages are forgotten once logged, so a second /purge doesn't count them again. */
  forgetMessages(ids: string[]): void;
  member(guild: string, user: string): KnownMember | undefined;
  saveMember(guild: string, user: string, member: KnownMember): void;
  forgetMember(guild: string, user: string): void;
  enqueue(job: Job, delaySeconds?: number): void;
  /** Each member's recent messages, for the spam, repeat and cross-post filters. */
  recent: Map<string, { at: number; content: string; channel: string; id: string }[]>;
  /** The server rules, so quoting them is never caught. */
  rules(): RulesIndex;
  /** The FAQ's answer to "when will it work?", for ETA questions. */
  etaAnswer(): string | undefined;
  /** When each channel last got the ETA answer. */
  answered: Map<string, number>;
  /** The reaction role panel posted as this message, if it is one. */
  reactionPanel(message: string): ReactionPanel | undefined;
  /** Messages automod deleted, with why and what matched, so the delete log can say so. */
  removedByAutomod: Map<string, string>;
  /** When each member was last sent a copy of a removed message, so a burst sends one. */
  told: Map<string, number>;
  now(): number;
}

interface MessageEvent {
  id: string;
  guild_id?: string;
  channel_id: string;
  content?: string;
  author?: User;
  member?: Member;
  webhook_id?: string;
  attachments?: { filename: string; url: string; size?: number }[];
  mentions?: { id: string }[];
  mention_roles?: string[];
  mention_everyone?: boolean;
  edited_timestamp?: string | null;
  /** Forwarded messages. */
  message_snapshots?: { message?: { content?: string } }[];
}

const COLORS = { join: 0x23a55a, leave: 0xda373c, edit: 0xf0b232, delete: 0xda373c, member: 0x5b9bff };
const SPAM_WINDOW = 5;
const DUPLICATE_WINDOW = 60;
const NOTICE_SECONDS = 8;
const NEW_ACCOUNT_DAYS = 7;
/** How long after a message a sticky moves down: long enough for a burst of messages to move it once. */
const STICKY_DELAY = 3;
/** When a Discord id was made, in seconds; 0 (long ago) for anything that isn't one. */
const createdAt = (id: string) => (/^\d{1,20}$/.test(id) ? Number(BigInt(id) >> 22n) / 1000 + 1420070400 : 0);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Automod: scan() in automod-rules.ts reads the text; this adds what needs history, and decides what happens.

const CROSSPOST_WINDOW = 60;
/** ETA answers, at most this often per channel; questions in between are only removed. */
const ANSWER_EVERY = 180;
const NEWCOMER_SECONDS = 86400;
/** A member is sent a copy of a removed message at most this often. */
const TELL_EVERY = 60;
/**
 * Filters whose catches can be a member's honest mistake, so they're told by direct message and given back what they
 * wrote. Spam, repeats and cross-posts aren't worth a copy.
 */
const TELLS = new Set<Filter>(["scam", "piracy", "hidden", "invites", "links", "words", "caps", "mentions"]);

type Recent = { at: number; content: string; channel: string; id: string };

/**
 * What makes two messages the same, for repeats and cross-posts: the text, or for a message that is only images, the
 * files. Spam from hacked accounts is often one image posted in every channel.
 */
function sameness(m: MessageEvent): string {
  const content = (m.content ?? "").trim().toLowerCase();
  if (content || !m.attachments?.length) return content;
  return `files: ${m.attachments.map((a) => `${a.filename} ${a.size ?? ""}`).join(", ")}`;
}

/** Spam, repeats and the same message in several channels, from the member's recent messages. */
function fromHistory(config: Automod, m: MessageEvent, recent: Recent[], now: number): Verdict | undefined {
  const f = config.filters;
  const content = sameness(m);
  if (f.crosspost && content.length >= 10) {
    const channels = new Set(recent.filter((r) => now - r.at < CROSSPOST_WINDOW && r.content === content).map((r) => r.channel));
    channels.add(m.channel_id);
    if (channels.size >= (f.crosspost.limit ?? 3)) {
      return { filter: "crosspost", why: "the same message was posted in several channels", severe: true, evidence: [`${channels.size} channels`] };
    }
  }
  if (f.spam && recent.filter((r) => now - r.at < SPAM_WINDOW).length >= (f.spam.limit ?? 5)) {
    return { filter: "spam", why: "messages were sent too fast", severe: false, evidence: ["spam"] };
  }
  if (f.duplicates && content) {
    const repeats = (f.duplicates.limit ?? 3) - 1;
    const last = recent.filter((r) => now - r.at < DUPLICATE_WINDOW).slice(-repeats);
    if (repeats > 0 && last.length === repeats && last.every((r) => r.content === content)) {
      return { filter: "duplicates", why: "the same message was repeated", severe: false, evidence: ["repeats"] };
    }
  }
  return undefined;
}

/** The text automod reads: the message, and any message it forwards. */
const textOf = (m: MessageEvent) => [m.content ?? "", ...(m.message_snapshots ?? []).map((s) => s.message?.content ?? "")].filter(Boolean).join("\n");

function facts(world: World, m: MessageEvent): MessageFacts {
  const content = textOf(m);
  const joined = m.member?.joined_at ? Date.parse(m.member.joined_at) / 1000 : undefined;
  return {
    content,
    mentions: new Set(m.mentions?.map((u) => u.id)).size + (m.mention_roles?.length ?? 0) + (m.mention_everyone ? 1 : 0),
    everyone: Boolean(m.mention_everyone) || /@(?:everyone|here)\b/u.test(content),
    newcomer: world.now() - createdAt(m.author!.id) < NEW_ACCOUNT_DAYS * 86400 || (joined !== undefined && world.now() - joined < NEWCOMER_SECONDS),
  };
}

function exempt(world: World, settings: Settings, m: MessageEvent, roles: string[]): boolean {
  if (!m.guild_id || !m.author || m.author.bot || m.webhook_id) return true;
  const config = settings.automod;
  const parent = world.guild(m.guild_id)?.parents.get(m.channel_id);
  if (config.ignoredChannels.includes(m.channel_id) || (parent && config.ignoredChannels.includes(parent))) return true;
  if (roles.some((r) => config.ignoredRoles.includes(r))) return true;
  // Until the server's roles are known, moderators can't be told apart, so nobody is checked.
  const guild = world.guild(m.guild_id);
  if (!guild) return true;
  return Boolean(permissionsOf(guild, m.author.id, roles) & P.MANAGE_MESSAGES);
}

/** Checks a new or edited message; history (spam, repeats, cross-posts) only counts for new ones. */
function moderate(world: World, m: MessageEvent, recent: Recent[] | undefined): void {
  const settings = world.settings(m.guild_id!);
  if (!settings || !Object.keys(settings.automod.filters).length) return;
  const roles = m.member?.roles ?? world.member(m.guild_id!, m.author!.id)?.roles ?? [];
  if (exempt(world, settings, m, roles)) return;
  const config = settings.automod;
  const enabled = Object.fromEntries(Object.entries(config.filters).map(([k, v]) => [k, { limit: v.limit }]));
  const verdict =
    (recent && fromHistory(config, m, recent, world.now())) ??
    scan(facts(world, m), { enabled, words: config.words, allowed: config.allowed, allowedLinks: config.allowedLinks, rules: world.rules() });
  if (verdict) act(world, settings, m, verdict, recent ?? []);
}

function act(world: World, settings: Settings, m: MessageEvent, verdict: Verdict, recent: Recent[]): void {
  const guild = m.guild_id!;
  const user = m.author!;
  const action = actionOf(settings.automod.filters[verdict.filter]!);
  const reason = `Automod (${verdict.filter}): ${verdict.why}`;
  const logged = `${verdict.why}; matched ${verdict.evidence.map((e) => `“${e}”`).join(", ") || verdict.filter}`;
  world.removedByAutomod.set(m.id, logged);
  world.enqueue({ kind: "delete", channel: m.channel_id, message: m.id, reason });
  // A hacked account's copies in the other channels go too.
  if (verdict.filter === "crosspost") {
    const content = sameness(m);
    for (const r of recent) {
      if (r.content !== content || r.id === m.id) continue;
      world.removedByAutomod.set(r.id, logged);
      world.enqueue({ kind: "delete", channel: r.channel, message: r.id, reason });
    }
  }

  if (action === "answer") {
    const answer = world.etaAnswer();
    const last = world.answered.get(m.channel_id) ?? 0;
    if (answer && world.now() - last >= ANSWER_EVERY) {
      world.answered.set(m.channel_id, world.now());
      world.enqueue({ kind: "post", channel: m.channel_id, message: { content: `<@${user.id}> ${answer}`, allowed_mentions: { users: [user.id] }, flags: 4 } });
    }
    return;
  }
  if (!verdict.severe && TELLS.has(verdict.filter)) tell(world, m, verdict);
  if (action === "delete") {
    world.enqueue({ kind: "post", channel: m.channel_id, message: { content: `<@${user.id}>, your message was removed: ${verdict.why}.`, allowed_mentions: { users: [user.id] } }, expires: NOTICE_SECONDS });
    return;
  }
  const state = world.guild(guild);
  world.enqueue({
    kind: "strike",
    guild,
    server: state?.name ?? "the server",
    channel: m.channel_id,
    user,
    why: verdict.why,
    filter: verdict.filter,
    severe: verdict.severe,
    rules: settings.automod.rulesChannel ?? state?.rulesChannel ?? null,
    minutes: settings.automod.timeoutMinutes,
    content: textOf(m),
  });
}

/**
 * Sends a member what automod removed and why, so they can fix it and post it again rather than lose it, and know
 * to ask a moderator if automod got it wrong.
 */
function tell(world: World, m: MessageEvent, verdict: Verdict): void {
  const key = `${m.guild_id}:${m.author!.id}`;
  if (world.now() - (world.told.get(key) ?? -Infinity) < TELL_EVERY) return;
  world.told.set(key, world.now());
  const server = world.guild(m.guild_id!)?.name ?? "the server";
  const content = textOf(m);
  world.enqueue({
    kind: "dm",
    user: m.author!.id,
    message: {
      content: `Your message in <#${m.channel_id}> (**${server}**) was removed by automod: ${verdict.why}.\nIf you think it got this wrong, ask a moderator. Here's what you wrote, so you can change it and post it again:`,
      ...(content ? { embeds: [{ description: clip(content, 4000), color: COLORS.delete }] } : {}),
    },
  });
}

function onMessage(world: World, m: MessageEvent): void {
  if (!m.guild_id || !m.author || m.author.bot || m.webhook_id) return;
  const now = world.now();
  world.saveMessage({
    id: m.id,
    guild_id: m.guild_id,
    channel_id: m.channel_id,
    author_id: m.author.id,
    author_name: m.author.username,
    content: m.content ?? "",
    attachments: (m.attachments ?? []).map((a) => a.url),
    created_at: now,
  });
  if (m.member) world.saveMember(m.guild_id, m.author.id, known(m.member));

  const key = `${m.guild_id}:${m.author.id}`;
  const recent = (world.recent.get(key) ?? []).filter((r) => now - r.at < DUPLICATE_WINDOW);
  world.recent.set(key, [...recent, { at: now, content: sameness(m), channel: m.channel_id, id: m.id }].slice(-10));
  if (!honeypot(world, m)) moderate(world, m, recent);
}

/** A post in the honeypot channel: the message goes, and so does whoever posted it, unless they're a moderator. */
function honeypot(world: World, m: MessageEvent): boolean {
  const trap = world.settings(m.guild_id!)?.automod.honeypot;
  if (!trap || m.channel_id !== trap.channel) return false;
  const guild = world.guild(m.guild_id!);
  // Until the server's roles are known, moderators can't be told apart, so nobody is caught.
  if (!guild) return false;
  const roles = m.member?.roles ?? world.member(m.guild_id!, m.author!.id)?.roles ?? [];
  if (permissionsOf(guild, m.author!.id, roles) & P.MANAGE_MESSAGES) return false;
  const why = "posted in the honeypot channel";
  world.removedByAutomod.set(m.id, why);
  world.enqueue({ kind: "delete", channel: m.channel_id, message: m.id, reason: `Automod (honeypot): ${why}` });
  world.enqueue({ kind: "honeypot", guild: m.guild_id!, server: guild.name, channel: m.channel_id, user: m.author!, action: trap.action });
  return true;
}

/** Any message but the bot's own, webhooks and other bots included, pushes a sticky up. */
function buriesSticky(world: World, m: MessageEvent): void {
  if (!world.hasSticky(m.channel_id) || m.author?.id === world.botId) return;
  const last = world.stickyQueued.get(m.channel_id) ?? 0;
  if (world.now() - last < STICKY_DELAY) return;
  world.stickyQueued.set(m.channel_id, world.now());
  world.enqueue({ kind: "sticky", channel: m.channel_id }, STICKY_DELAY);
}

// Logs.

const jump = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;

function onEdit(world: World, m: MessageEvent): void {
  if (!m.guild_id || m.content === undefined || !m.edited_timestamp) return;
  const before = world.message(m.id);
  if (!before || before.content === m.content) return;
  // A message edited into spam after it was posted is checked again.
  if (m.author && !m.author.bot) moderate(world, m, undefined);
  world.saveMessage({ ...before, content: m.content });
  const channel = world.settings(m.guild_id)?.logs.messages;
  if (!channel) return;
  world.enqueue({
    kind: "post",
    channel,
    message: {
      embeds: [
        {
          author: { name: before.author_name },
          description: `**${profile(before.author_id, before.author_name)} edited a message in <#${m.channel_id}>** · [Jump](${jump(m.guild_id, m.channel_id, m.id)})`,
          color: COLORS.edit,
          fields: [
            { name: "Before", value: clip(before.content || "_empty_", 1024) },
            { name: "After", value: clip(m.content || "_empty_", 1024) },
          ],
          footer: { text: `User ${before.author_id} · Message ${m.id}` },
          timestamp: new Date(world.now() * 1000).toISOString(),
        },
      ],
    },
  });
}

function onDelete(world: World, guild: string | undefined, channelId: string, ids: string[]): void {
  if (!guild) return;
  logDeleted(world, guild, channelId, ids);
  world.forgetMessages(ids);
}

function logDeleted(world: World, guild: string, channelId: string, ids: string[]): void {
  const channel = world.settings(guild)?.logs.messages;
  const known = ids.map((id) => world.message(id)).filter((m): m is CachedMessage => Boolean(m));
  if (!channel || !known.length) return;
  if (ids.length > 1) {
    const lines = known.map((m) => `**${m.author_name}:** ${clip(m.content.replace(/\s+/g, " ") || "_attachment_", 150)}`);
    world.enqueue({
      kind: "post",
      channel,
      message: { embeds: [{ description: clip(`**${ids.length} messages were bulk deleted in <#${channelId}>**\n${lines.join("\n")}`, 4096), color: COLORS.delete, timestamp: new Date(world.now() * 1000).toISOString() }] },
    });
    return;
  }
  const m = known[0]!;
  const automod = world.removedByAutomod.get(m.id);
  world.removedByAutomod.delete(m.id);
  world.enqueue({
    kind: "post",
    channel,
    message: {
      embeds: [
        {
          author: { name: m.author_name },
          description: clip(`**A message from ${profile(m.author_id, m.author_name)} was deleted in <#${channelId}>${automod ? ` by automod (${automod})` : ""}**\n${m.content}`, 4096),
          color: COLORS.delete,
          ...(m.attachments.length ? { fields: [{ name: "Attachments", value: clip(m.attachments.join("\n"), 1024) }] } : {}),
          footer: { text: `User ${m.author_id} · Message ${m.id}` },
          timestamp: new Date(world.now() * 1000).toISOString(),
        },
      ],
    },
  });
}

/** Audit log entries take a moment to appear, so who did it is looked up a little later. */
const AUDIT_DELAY = 3;

function memberLog(world: World, guild: string, description: string, color: number, user: User, audit?: { change: "left" | "updated"; roles?: string[] }): void {
  const channel = world.settings(guild)?.logs.members;
  if (!channel) return;
  const message = { embeds: [{ author: { name: displayName(user), url: `https://discord.com/users/${user.id}` }, description, color, footer: { text: `User ${user.id}` }, timestamp: new Date(world.now() * 1000).toISOString() }] };
  if (!audit) return world.enqueue({ kind: "post", channel, message });
  world.enqueue({ kind: "memberlog", guild, channel, user, message, at: world.now(), ...audit }, AUDIT_DELAY);
}

// Members.

function welcomeAndRoles(world: World, guild: string, user: User): void {
  const settings = world.settings(guild);
  if (!settings || user.bot) return;
  const state = world.guild(guild);
  const join = settings.welcome.join;
  if (join) {
    world.enqueue({
      kind: "post",
      channel: join.channel,
      message: { content: renderWelcome(join.message, user, state?.name ?? "the server", state?.memberCount), allowed_mentions: { users: [user.id] } },
    });
  }
  for (const role of settings.autoroles) world.enqueue({ kind: "role", guild, user: user.id, role, reason: "Autorole for new members" });
}

function onJoin(world: World, d: Member & { guild_id: string; user: User }): void {
  const state = world.guild(d.guild_id);
  if (state) state.memberCount++;
  world.saveMember(d.guild_id, d.user.id, known(d));
  const age = world.now() - createdAt(d.user.id);
  memberLog(
    world,
    d.guild_id,
    `**${profile(d.user.id, displayName(d.user))} joined** · account made <t:${Math.floor(createdAt(d.user.id))}:R>${age < NEW_ACCOUNT_DAYS * 86400 ? " · ⚠️ new account" : ""}`,
    COLORS.join,
    d.user,
  );
  // Members who still have to accept the rules get their roles once they do (onUpdate).
  if (!d.pending) welcomeAndRoles(world, d.guild_id, d.user);
}

function onLeave(world: World, d: { guild_id: string; user: User }): void {
  const state = world.guild(d.guild_id);
  if (state) state.memberCount = Math.max(0, state.memberCount - 1);
  const before = world.member(d.guild_id, d.user.id);
  world.forgetMember(d.guild_id, d.user.id);
  const roles = before?.roles.filter((r) => r !== d.guild_id) ?? [];
  memberLog(world, d.guild_id, `**${profile(d.user.id, displayName(d.user))} left**${roles.length ? `\nRoles: ${roles.map((r) => `<@&${r}>`).join(" ")}` : ""}`, COLORS.leave, d.user, { change: "left", roles });
  const leave = world.settings(d.guild_id)?.welcome.leave;
  if (leave && !d.user.bot) {
    world.enqueue({ kind: "post", channel: leave.channel, message: { content: renderWelcome(leave.message, d.user, state?.name ?? "the server", state?.memberCount) } });
  }
}

function onUpdate(world: World, d: Member & { guild_id: string; user: User }): void {
  const before = world.member(d.guild_id, d.user.id);
  world.saveMember(d.guild_id, d.user.id, known(d));
  // Accepting the rules: welcomed and given roles now, rather than on joining.
  if (before?.pending && !d.pending) welcomeAndRoles(world, d.guild_id, d.user);
  if (!before) return;
  const changes: string[] = [];
  if ((before.nick ?? null) !== (d.nick ?? null)) changes.push(`Nickname: ${before.nick ? `**${before.nick}**` : "_none_"} → ${d.nick ? `**${d.nick}**` : "_none_"}`);
  const added = d.roles.filter((r) => !before.roles.includes(r));
  const removed = before.roles.filter((r) => !d.roles.includes(r));
  if (added.length) changes.push(`Got ${added.map((r) => `<@&${r}>`).join(" ")}`);
  if (removed.length) changes.push(`Lost ${removed.map((r) => `<@&${r}>`).join(" ")}`);
  const until = d.communication_disabled_until ?? null;
  const timedOut = until !== null && Date.parse(until) > world.now() * 1000;
  // Discord sends no event when a timeout runs out, so only a timeout given or taken off is a change.
  if ("timeout" in before && (before.timeout ?? null) !== until) {
    const was = before.timeout !== null && before.timeout !== undefined && Date.parse(before.timeout) > world.now() * 1000;
    if (timedOut) changes.push(`Timed out until <t:${Math.floor(Date.parse(until!) / 1000)}:f>`);
    else if (was) changes.push("Timeout taken off");
  }
  if (changes.length) memberLog(world, d.guild_id, `**${profile(d.user.id, displayName(d.user))} was updated**\n${changes.join("\n")}`, COLORS.member, d.user, { change: "updated" });
}

interface ReactionEvent {
  user_id: string;
  message_id: string;
  channel_id: string;
  guild_id?: string;
  emoji: { id?: string | null; name?: string | null };
  member?: Member & { user?: User };
}

/** A reaction on a reaction role panel gives its role, and taking it off takes the role back (except add-only panels). */
function onReaction(world: World, d: ReactionEvent, added: boolean): void {
  if (!d.guild_id || d.user_id === world.botId || d.member?.user?.bot) return;
  const panel = world.reactionPanel(d.message_id);
  const choice = panel?.roles[emojiKey(d.emoji)];
  if (!panel || !choice) return;
  const base = { kind: "role" as const, guild: d.guild_id, user: d.user_id, reason: "Role panel" };
  if (!added) {
    if (panel.mode !== "add") world.enqueue({ ...base, role: choice.role, remove: true });
    return;
  }
  world.enqueue({ ...base, role: choice.role });
  if (panel.mode !== "unique") return;
  for (const other of Object.values(panel.roles)) {
    if (other.role === choice.role) continue;
    if (d.member?.roles.includes(other.role)) world.enqueue({ ...base, role: other.role, remove: true });
    world.enqueue({ kind: "unreact", channel: d.channel_id, message: d.message_id, emoji: other.path, user: d.user_id });
  }
}

/** Handles one gateway event. */
export function handle(world: World, type: string, d: any): void {
  switch (type) {
    case "MESSAGE_REACTION_ADD":
    case "MESSAGE_REACTION_REMOVE":
      return onReaction(world, d, type === "MESSAGE_REACTION_ADD");
    case "MESSAGE_CREATE":
      buriesSticky(world, d);
      return onMessage(world, d);
    case "MESSAGE_UPDATE":
      return onEdit(world, d);
    case "MESSAGE_DELETE":
      return onDelete(world, d.guild_id, d.channel_id, [d.id]);
    case "MESSAGE_DELETE_BULK":
      return onDelete(world, d.guild_id, d.channel_id, d.ids);
    case "GUILD_MEMBER_ADD":
      return onJoin(world, d);
    case "GUILD_MEMBER_REMOVE":
      return onLeave(world, d);
    case "GUILD_MEMBER_UPDATE":
      return onUpdate(world, d);
    case "GUILD_MEMBERS_CHUNK":
      for (const m of d.members as (Member & { user: User })[]) world.saveMember(d.guild_id, m.user.id, known(m));
      return;
    case "GUILD_BAN_ADD":
    case "GUILD_BAN_REMOVE":
      if (world.settings(d.guild_id)?.logs.moderation) world.enqueue({ kind: "ban", guild: d.guild_id, user: d.user, banned: type === "GUILD_BAN_ADD" }, 3);
      return;
  }
  updateGuild(world, type, d);
}

/** Keeps the gateway's picture of each server (name, owner, roles, threads) current. */
function updateGuild(world: World, type: string, d: any): void {
  const state = world.guild(d.guild_id ?? d.id);
  if (!state) return;
  switch (type) {
    case "GUILD_UPDATE":
      state.name = d.name;
      state.rulesChannel = d.rules_channel_id ?? null;
      state.owner_id = d.owner_id;
      state.roles = d.roles ?? state.roles;
      return;
    case "GUILD_ROLE_CREATE":
    case "GUILD_ROLE_UPDATE":
      state.roles = [...state.roles.filter((r) => r.id !== d.role.id), d.role];
      return;
    case "GUILD_ROLE_DELETE":
      state.roles = state.roles.filter((r) => r.id !== d.role_id);
      return;
    case "THREAD_CREATE":
    case "THREAD_UPDATE":
      if (d.parent_id) state.parents.set(d.id, d.parent_id);
      return;
  }
}

/** A server's state from its GUILD_CREATE event. */
export function guildState(d: any): GuildState {
  const parents = new Map<string, string>();
  for (const t of d.threads ?? []) if (t.parent_id) parents.set(t.id, t.parent_id);
  return { id: d.id, name: d.name, owner_id: d.owner_id, roles: d.roles ?? [], memberCount: d.member_count ?? 0, rulesChannel: d.rules_channel_id ?? null, parents };
}
