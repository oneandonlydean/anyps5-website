import { ANNOUNCE_FALLBACK, ANNOUNCE_KINDS } from "./announce";
import { indexRules, scan, type Filter } from "./automod-rules";
import { baseUrl, log, type Env } from "./env";
import { links, siteData, type SiteData } from "./site-data";
import {
  actionOf,
  Bot,
  formatDuration,
  getSetting,
  HONEYPOT_REASON,
  modal,
  P,
  privately,
  setSetting,
  subcommand,
  submitted,
  text,
  value,
  type AnnounceKind,
  type Automod,
  type AutomodAction,
  type HoneypotAction,
  type Interaction,
  type Settings,
} from "./guild";

/**
 * The commands that set up what the gateway does (gateway.ts, events.ts): /logs, /welcome, /autorole and /automod.
 * Each saves a per-server setting and tells the gateway to read it again. /announce is here too: it picks the channels
 * the cron posts announcements in (announce.ts).
 */

export const SETTINGS = new Set(["logs", "announce", "welcome", "autorole", "automod"]);

const MAX_AUTOROLES = 10;
const MAX_WORDS = 200;
const POWERS = P.ADMINISTRATOR | P.MANAGE_GUILD | P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.BAN_MEMBERS | P.KICK_MEMBERS | P.MANAGE_MESSAGES | P.MODERATE_MEMBERS;

/** What each automod filter catches, what its limit means and its default. */
export const FILTERS: Record<keyof Automod["filters"], { name: string; what: string; limit?: [string, number] }> = {
  scam: { name: "Scams", what: "crypto promotion, fake giveaways and phishing links" },
  piracy: { name: "Piracy", what: "asking for or sharing games, PKGs, dumps, keys and firmware" },
  hidden: { name: "Hidden links", what: "link shorteners, ad-lockers and links hidden in base64" },
  eta: { name: "ETA questions", what: "\"when will it work?\" questions about PS5 games and GTA 6" },
  crosspost: { name: "Cross-posts", what: "the same message in several channels at once, as hacked accounts post", limit: ["channels within a minute", 3] },
  invites: { name: "Invites", what: "Discord invite links to other servers" },
  links: { name: "Links", what: "links, except to allowed sites" },
  mentions: { name: "Mass mentions", what: "messages that mention many members or roles", limit: ["mentions in one message", 5] },
  caps: { name: "Capitals", what: "messages mostly in capitals", limit: ["percent capitals", 70] },
  spam: { name: "Fast spam", what: "many messages in a few seconds", limit: ["messages in 5 seconds", 5] },
  duplicates: { name: "Repeats", what: "the same message again and again", limit: ["repeats in a row", 3] },
  words: { name: "Blocked words", what: "blocked words" },
};

const ACTIONS: Record<AutomodAction, string> = {
  delete: "deletes the message, with a short notice",
  strike: "deletes the message and takes a step on the ladder: a public warning (only ever one), then a timeout, then a ban",
  answer: "deletes the question and answers it from the FAQ, at most every 3 minutes per channel",
};

/** What /automod setup turns on: the filters that replace Discord's keyword rules. */
const RECOMMENDED: Automod["filters"] = {
  scam: { action: "strike" },
  piracy: { action: "strike" },
  hidden: { action: "strike" },
  crosspost: { action: "strike", limit: 3 },
  mentions: { action: "strike", limit: 6 },
  invites: { action: "delete" },
  eta: { action: "answer" },
};

/** A welcome or goodbye message with its placeholders filled in. */
export function renderWelcome(template: string, user: { id: string; username: string }, server: string, count?: number): string {
  return template
    .replaceAll("{user}", `<@${user.id}>`)
    .replaceAll("{username}", user.username)
    .replaceAll("{server}", server)
    .replaceAll("{count}", count ? count.toLocaleString("en") : "");
}

/**
 * The server rules as text, so automod never catches someone quoting them: the rules in data/bot.yaml, and what's
 * posted in the given rules channels (embeds included, as rules are often posted). Also the FAQ's ETA answer.
 */
export async function serverRules(env: Env, bot: Bot, channels: string[]): Promise<{ text: string; eta?: string; games: string[] }> {
  let data: SiteData | null = await siteData(env);
  if (!data) {
    // A Durable Object may not have the site's assets bound; the published file is the same.
    data = await fetch(`${baseUrl(env)}/bot/data.json`)
      .then((r) => (r.ok ? r.json<SiteData>() : null))
      .catch(() => null);
  }
  const texts: string[] = [data?.rules ?? ""];
  for (const channel of channels) {
    const res = await bot.call("discord rules channel", "GET", `/channels/${channel}/messages?limit=50`);
    if (!res.ok) {
      await res.body?.cancel();
      continue;
    }
    type Embed = { title?: string; description?: string; fields?: { name: string; value: string }[] };
    for (const m of await res.json<{ content: string; embeds?: Embed[] }[]>()) {
      texts.push(m.content, ...(m.embeds ?? []).flatMap((e) => [e.title ?? "", e.description ?? "", ...(e.fields ?? []).flatMap((f) => [f.name, f.value])]));
    }
  }
  const eta = data?.answers?.find((a) => a.topic === "eta")?.text;
  // The compatibility list's store games, so automod knows one's name when someone asks where to download it. Free
  // homebrew and apps (VLC, SuperTuxKart) are fine to ask about.
  // Store games, the hidden ones included: asking where to download one is still caught.
  const games = [...(data?.games.filter((g) => g.kind === "retail").map((g) => g.name) ?? []), ...(data?.hiddenGames ?? [])];
  return { text: texts.filter(Boolean).join("\n"), ...(eta ? { eta: links(env, eta) } : {}), games };
}

/** Has the gateway read the settings again now, rather than within the minute. */
export async function reloadGateway(env: Env, rules = false): Promise<void> {
  try {
    await env.GATEWAY?.getByName("gateway").reload(rules);
  } catch (err) {
    log("gateway_reload_failed", { error: String(err) });
  }
}

async function save<K extends keyof Settings>(env: Env, guild: string, key: K, value: Settings[K]): Promise<void> {
  await setSetting(env, guild, key, value);
  // Automod's rules channel may have changed, and with it what counts as quoting the rules.
  await reloadGateway(env, key === "automod");
}

const handsOutPowers = (i: Interaction, roleId: string) => {
  const role = i.data?.resolved?.roles?.[roleId];
  return !role || role.managed || role.id === i.guild_id || Boolean(BigInt(role.permissions) & POWERS);
};

export async function settingsCommand(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  if (!guild) return privately("Use this in a server.");
  const { group, name, options } = subcommand(i);
  const command = i.data?.name;

  if (command === "logs") {
    const logs = await getSetting(env, guild, "logs");
    const type = text(options, "type") as keyof typeof logs;
    if (name === "set") {
      const channel = String(value(options, "channel"));
      await save(env, guild, "logs", { ...logs, [type]: channel });
      return privately(`${LOG_NAMES[type]} now go to <#${channel}>. The bot needs **View Channel**, **Send Messages** and **Embed Links** there.`);
    }
    if (name === "off") {
      delete logs[type];
      await save(env, guild, "logs", logs);
      return privately(`Stopped logging ${LOG_NAMES[type].toLowerCase()}.`);
    }
    return privately(
      (Object.keys(LOG_NAMES) as (keyof typeof logs)[]).map((k) => `**${LOG_NAMES[k]}:** ${logs[k] ? `<#${logs[k]}>` : "off"}`).join("\n"),
    );
  }

  if (command === "announce") {
    const channels = await getSetting(env, guild, "announce");
    const kind = text(options, "type") as AnnounceKind;
    if (name === "set") {
      const channel = String(value(options, "channel"));
      await setSetting(env, guild, "announce", { ...channels, [kind]: channel });
      return privately(`**${ANNOUNCE_KINDS[kind]}** now go to <#${channel}>, posted by the bot. It needs **View Channel**, **Send Messages** and **Embed Links** there.`);
    }
    if (name === "off") {
      delete channels[kind];
      await setSetting(env, guild, "announce", channels);
      return privately(`Stopped posting ${ANNOUNCE_KINDS[kind].toLowerCase()}.`);
    }
    const pings = await getSetting(env, guild, "pings");
    if (name === "ping") {
      const role = value(options, "role");
      if (!role) {
        delete pings[kind];
        await setSetting(env, guild, "pings", pings);
        return privately(`**${ANNOUNCE_KINDS[kind]}** no longer ping anyone.`);
      }
      if (String(role) === guild) return privately("Pick a role, not @everyone.");
      await setSetting(env, guild, "pings", { ...pings, [kind]: String(role) });
      const where = channels[kind] ?? (ANNOUNCE_FALLBACK[kind] ? channels[ANNOUNCE_FALLBACK[kind]!] : undefined);
      return privately(
        `**${ANNOUNCE_KINDS[kind]}** now ping <@&${role}>.${where ? "" : " They have no channel yet: pick one with `/announce set`."} The bot needs **Mention @everyone, @here and All Roles**, or the role set to be mentionable.`,
      );
    }
    return privately(
      (Object.keys(ANNOUNCE_KINDS) as AnnounceKind[])
        .map((k) => {
          const fallback = ANNOUNCE_FALLBACK[k];
          const where = channels[k]
            ? `<#${channels[k]}>`
            : fallback && channels[fallback]
              ? `with the ${ANNOUNCE_KINDS[fallback].toLowerCase()} in <#${channels[fallback]}>`
              : k === "libraries" && channels.digest
                ? "in the daily summary"
                : "off";
          return `**${ANNOUNCE_KINDS[k]}:** ${where}${pings[k] && where !== "off" && where !== "in the daily summary" ? `, pinging <@&${pings[k]}>` : ""}`;
        })
        .join("\n"),
    );
  }

  if (command === "welcome") {
    const welcome = await getSetting(env, guild, "welcome");
    if (name === "join" || name === "leave") {
      const channel = String(value(options, "channel"));
      const current = welcome[name]?.message;
      return modal(`settings:welcome:${name}:${channel}`, name === "join" ? "Welcome message" : "Goodbye message", [
        {
          id: "message",
          label: "Message",
          description: "{user} mentions them, {username} is their name, {server} the server's, {count} the member count.",
          long: true,
          max: 2000,
          value: current ?? (name === "join" ? "Welcome to {server}, {user}! You're member #{count}." : "{username} left the server."),
        },
      ]);
    }
    if (name === "off") {
      const which = text(options, "which") as "join" | "leave";
      delete welcome[which];
      await save(env, guild, "welcome", welcome);
      return privately(`Turned off the ${which === "join" ? "welcome" : "goodbye"} message.`);
    }
    const me = i.member?.user ?? { id: "0", username: "you" };
    const show = (which: "join" | "leave") => {
      const w = welcome[which];
      return w ? `**${which === "join" ? "Welcome" : "Goodbye"}** in <#${w.channel}>:\n>>> ${renderWelcome(w.message, me, "this server", 123)}` : `**${which === "join" ? "Welcome" : "Goodbye"}:** off`;
    };
    return privately(`${show("join")}\n\n${show("leave")}`);
  }

  if (command === "autorole") {
    const roles = await getSetting(env, guild, "autoroles");
    const role = String(value(options, "role") ?? "");
    if (name === "add") {
      if (handsOutPowers(i, role)) return privately(`<@&${role}> can't be given automatically: it's @everyone, a bot's role, or has moderation permissions.`);
      if (roles.includes(role)) return privately(`<@&${role}> is already given to new members.`);
      if (roles.length >= MAX_AUTOROLES) return privately(`New members can get up to ${MAX_AUTOROLES} roles.`);
      await save(env, guild, "autoroles", [...roles, role]);
      return privately(
        `New members now get <@&${role}>. The bot's role must be above it in Server Settings → Roles. If the server has rules to accept, they get it once they accept.`,
      );
    }
    if (name === "remove") {
      await save(env, guild, "autoroles", roles.filter((r) => r !== role));
      return privately(`New members no longer get <@&${role}>.`);
    }
    return privately(roles.length ? `New members get ${roles.map((r) => `<@&${r}>`).join(", ")}.` : "New members get no roles. Add one with `/autorole add`.");
  }

  if (command === "automod") return automod(env, i, guild, group, name, options);
  return privately("Unknown command.");
}

const LOG_NAMES = { messages: "Edited and deleted messages", members: "Joins, leaves, nicknames and roles", moderation: "Moderation cases and bans" } as const;

async function automod(env: Env, i: Interaction, guild: string, group: string | undefined, name: string, options: ReturnType<typeof subcommand>["options"]): Promise<Response> {
  const config = await getSetting(env, guild, "automod");
  const list = (input: string) =>
    input
      .toLowerCase()
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean);

  if (!group && name === "filter") {
    const filter = text(options, "filter") as keyof Automod["filters"];
    const action = text(options, "action");
    const info = FILTERS[filter];
    if (!FILTERS[filter] || (action !== "off" && !(action in ACTIONS))) return privately("Unknown action.");
    if (action === "answer" && filter !== "eta") return privately("Only the ETA filter can answer; pick Delete or Strike for this one.");
    if (action === "off") {
      delete config.filters[filter];
      await save(env, guild, "automod", config);
      return privately(`Turned off the ${filter} filter.`);
    }
    const limit = Number(value(options, "limit") ?? config.filters[filter]?.limit ?? info.limit?.[1] ?? 0) || undefined;
    config.filters[filter] = { action: action as AutomodAction, ...(info.limit ? { limit } : {}) };
    await save(env, guild, "automod", config);
    const extra =
      filter === "words" && !config.words.length
        ? " Add words with `/automod words add`."
        : filter === "links" && !config.allowedLinks.length
          ? " Allow sites with `/automod links allow`."
          : "";
    return privately(
      `The ${filter} filter now catches ${info.what}${info.limit ? ` (${limit} ${info.limit[0]})` : ""} and ${ACTIONS[action as AutomodAction]}.${extra} Moderators and the channels and roles set with \`/automod ignore\` are left alone.`,
    );
  }

  if (!group && name === "setup") {
    config.filters = { ...config.filters, ...RECOMMENDED };
    await save(env, guild, "automod", config);
    return privately(
      [
        "Turned on the recommended filters:",
        ...Object.entries(RECOMMENDED).map(([f, v]) => `- **${f}**: ${FILTERS[f as keyof typeof FILTERS].what}; ${ACTIONS[v.action as AutomodAction].replace(/^deletes the message and /, "")}`),
        "",
        `Timeouts last ${formatDuration(config.timeoutMinutes * 60)}. Warnings point to ${config.rulesChannel ? `<#${config.rulesChannel}>` : "the server's rules channel"}; change it with \`/automod rules\`.`,
        "Now turn off the keyword and regex rules in Server Settings → AutoMod, or both will act on the same messages. Keep Discord's **mention spam** and **suspected spam** rules: they stop messages before anyone sees them.",
        "Try a message with `/automod test` to see what would happen.",
      ].join("\n"),
    );
  }

  if (!group && name === "rules") {
    const channel = String(value(options, "channel"));
    config.rulesChannel = channel;
    await save(env, guild, "automod", config);
    return privately(`Warnings now point to <#${channel}>, and quoting what's posted there is never caught.`);
  }

  if (!group && name === "test") {
    return privately(await tryMessage(env, guild, config, text(options, "message")));
  }

  if (group === "words") {
    const words = list(text(options, "words"));
    config.words = name === "add" ? [...new Set([...config.words, ...words])].slice(0, MAX_WORDS) : config.words.filter((w) => !words.includes(w));
    await save(env, guild, "automod", config);
    return privately(`${config.words.length} blocked word${config.words.length === 1 ? "" : "s"}.${config.filters.words ? "" : " Turn the filter on with `/automod filter words`."}`);
  }

  if (group === "allow") {
    const words = list(text(options, "words"));
    config.allowed = name === "add" ? [...new Set([...config.allowed, ...words])].slice(0, MAX_WORDS) : config.allowed.filter((w) => !words.includes(w));
    await save(env, guild, "automod", config);
    return privately(
      config.allowed.length
        ? `Automod never counts: ${config.allowed.map((w) => `\`${w}\``).join(", ")}. The rest of a message is still checked, but a request that only these words gave away now gets through, so allow the narrowest phrase that fixes the mistake. Try a message with \`/automod test\`.`
        : "No allowed phrases.",
    );
  }

  if (group === "links") {
    const domains = list(text(options, "domains")).map((d) => d.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""));
    config.allowedLinks = name === "allow" ? [...new Set([...config.allowedLinks, ...domains])] : config.allowedLinks.filter((d) => !domains.includes(d));
    await save(env, guild, "automod", config);
    return privately(config.allowedLinks.length ? `Links allowed to: ${config.allowedLinks.join(", ")} (and their subdomains).` : "No sites are allowed: every link is caught when the links filter is on.");
  }

  if (group === "ignore") {
    const key = name === "channel" ? "ignoredChannels" : "ignoredRoles";
    const id = String(value(options, name));
    const ignored = config[key].includes(id);
    config[key] = ignored ? config[key].filter((x) => x !== id) : [...config[key], id];
    await save(env, guild, "automod", config);
    const mention = name === "channel" ? `<#${id}>` : `<@&${id}>`;
    return privately(ignored ? `Automod checks ${mention} again.` : `Automod now leaves ${mention} alone.`);
  }

  if (!group && name === "honeypot") {
    const action = text(options, "action");
    const channel = value(options, "channel");
    if (action === "off") {
      if (!config.honeypot) return privately("There's no honeypot channel.");
      const was = config.honeypot.channel;
      delete config.honeypot;
      await save(env, guild, "automod", config);
      return privately(`<#${was}> is no longer a honeypot. Delete the channel, or its warning, if you don't need them.`);
    }
    if (!channel) {
      return privately(
        config.honeypot
          ? `<#${config.honeypot.channel}> is the honeypot: whoever posts there is ${config.honeypot.action === "ban" ? "banned" : "softbanned"}. Turn it off with \`/automod honeypot action:Off\`.`
          : "There's no honeypot channel. Make a new channel, then pick it with `/automod honeypot channel:`.",
      );
    }
    const trap = { channel: String(channel), action: (action === "ban" ? "ban" : "softban") as HoneypotAction };
    const what = trap.action === "ban" ? "is banned" : "is removed from the server and their messages from the last hour are deleted";
    const posted = await new Bot(env).post(trap.channel, {
      embeds: [
        {
          title: "⚠️ Don't post here",
          description: `This channel is a trap for spam bots and hacked accounts. Whoever posts here ${what}.`,
          color: 0xda373c,
        },
      ],
    });
    if ("status" in posted) return privately("I can't post in that channel. Give the bot **View Channel**, **Send Messages** and **Embed Links** there.");
    config.honeypot = trap;
    await save(env, guild, "automod", config);
    return privately(
      [
        `<#${trap.channel}> is now a honeypot: whoever posts there ${what}. Moderators are left alone. I posted a warning there.`,
        "Spam bots post in every channel they can see, so keep it visible to everyone and near the top of the channel list. With the moderation log set (`/logs set`), each one is logged.",
      ].join("\n"),
    );
  }

  if (!group && name === "timeout") {
    const minutes = Number(value(options, "minutes"));
    config.timeoutMinutes = minutes;
    await save(env, guild, "automod", config);
    return privately(`The ladder's timeout now lasts ${formatDuration(minutes * 60)}.`);
  }

  const panel = await automodPanel(env, guild, config);
  return privately(panel.content, { components: panel.components });
}

// The /automod show panel: every setting, with a menu to pick a filter and buttons to choose what it does.

type FilterKey = keyof Automod["filters"];
const UPDATE_MESSAGE = 7;
const ACTION_LABELS: Record<AutomodAction | "off", string> = { off: "Off", delete: "Delete", strike: "Strike", answer: "Answer" };
const state = (config: Automod, f: FilterKey) => {
  const on = config.filters[f];
  return on ? `${actionOf(on)}${on.limit ? ` at ${on.limit} ${FILTERS[f].limit![0]}` : ""}` : "off";
};

/** How often the honeypot caught someone: all told, in the last week, and when last. */
export async function honeypotCatches(env: Env, guild: string): Promise<{ total: number; week: number; last: number | null }> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total, SUM(created_at >= ?) AS week, MAX(created_at) AS last FROM cases WHERE guild_id = ? AND moderator_id = ? AND reason = ?",
  )
    .bind(Math.floor(Date.now() / 1000) - 7 * 86400, guild, env.DISCORD_CLIENT_ID, HONEYPOT_REASON)
    .first<{ total: number; week: number | null; last: number | null }>();
  return { total: row?.total ?? 0, week: row?.week ?? 0, last: row?.last ?? null };
}

async function automodPanel(env: Env, guild: string, config: Automod, note = ""): Promise<{ content: string; components: unknown[] }> {
  const caught = config.honeypot ? await honeypotCatches(env, guild) : undefined;
  const filters = (Object.keys(FILTERS) as FilterKey[]).map((f) => `- **${FILTERS[f].name}**: ${state(config, f)}`);
  const content = [
    ...(note ? [note, ""] : []),
    "**Automod**",
    ...filters,
    `Blocked words: ${config.words.length ? config.words.map((w) => `||${w}||`).join(", ") : "none"}`,
    `Allowed phrases (never count): ${config.allowed.length ? config.allowed.map((w) => `\`${w}\``).join(", ") : "none"}`,
    `Allowed sites: ${config.allowedLinks.join(", ") || "none"}`,
    `Honeypot: ${config.honeypot ? `<#${config.honeypot.channel}> (${config.honeypot.action}), caught ${caught!.total}` : "none"}`,
    `Ignored: ${[...config.ignoredChannels.map((c) => `<#${c}>`), ...config.ignoredRoles.map((r) => `<@&${r}>`)].join(", ") || "nothing"}`,
    `Warnings point to ${config.rulesChannel ? `<#${config.rulesChannel}>` : "the server's rules channel"}. The ladder's timeout lasts ${formatDuration(config.timeoutMinutes * 60)}. Members who can manage messages are never checked.`,
    "",
    "Pick a filter below to change what it does. Something caught by mistake? `/automod test` shows what matched, and `/automod allow add` stops a phrase counting.",
  ].join("\n");
  const options = (Object.keys(FILTERS) as FilterKey[]).map((f) => ({
    label: FILTERS[f].name,
    value: f,
    description: `${state(config, f)}: ${FILTERS[f].what}`.slice(0, 100),
  }));
  return { content: content.slice(0, 2000), components: [{ type: 1, components: [{ type: 3, custom_id: "automod:pick", placeholder: "Change a filter…", options }] }] };
}

function filterPanel(config: Automod, f: FilterKey, note = ""): { content: string; components: unknown[] } {
  const info = FILTERS[f];
  const current = config.filters[f] ? actionOf(config.filters[f]!) : "off";
  const choices: (AutomodAction | "off")[] = f === "eta" ? ["off", "delete", "strike", "answer"] : ["off", "delete", "strike"];
  const content = [
    ...(note ? [note, ""] : []),
    `**${info.name}** catches ${info.what}. Now: **${state(config, f)}**.`,
    ...choices.filter((c) => c !== "off").map((c) => `- **${ACTION_LABELS[c]}** ${ACTIONS[c as AutomodAction]}`),
    ...(info.limit ? [`Its limit (${info.limit[0]}) is set with \`/automod filter\`.`] : []),
    ...(f === "words" ? ["Blocked words are set with `/automod words add`."] : f === "links" ? ["Allowed sites are set with `/automod links allow`."] : []),
  ].join("\n");
  const buttons = choices.map((c) => ({
    type: 2,
    style: c === current ? 1 : c === "off" ? 4 : 2,
    label: ACTION_LABELS[c],
    custom_id: `automod:set:${f}:${c}`,
    disabled: c === current,
  }));
  return { content, components: [{ type: 1, components: buttons }, { type: 1, components: [{ type: 2, style: 2, label: "Back", emoji: { name: "◀️" }, custom_id: "automod:back" }] }] };
}

/** The panel's menu and buttons. Only members who can manage the server may change automod, whoever sees the panel. */
export async function automodClick(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  if (!guild || !i.member) return privately("Use this in a server.");
  const perms = BigInt(i.member.permissions ?? "0");
  if (!(perms & (P.ADMINISTRATOR | P.MANAGE_GUILD))) return privately("Only members who can manage the server can change automod.");
  const update = (view: { content: string; components: unknown[] }) => Response.json({ type: UPDATE_MESSAGE, data: { allowed_mentions: { parse: [] }, ...view } });
  const config = await getSetting(env, guild, "automod");
  const [, verb, filter, action] = (i.data?.custom_id ?? "").split(":");

  if (verb === "pick") {
    const f = i.data?.values?.[0] as FilterKey;
    return FILTERS[f] ? update(filterPanel(config, f)) : update(await automodPanel(env, guild, config));
  }
  if (verb === "set" && filter && filter in FILTERS && action) {
    const f = filter as FilterKey;
    if (action === "off") delete config.filters[f];
    else if (action in ACTIONS && (action !== "answer" || f === "eta")) {
      const limit = config.filters[f]?.limit ?? FILTERS[f].limit?.[1];
      config.filters[f] = { action: action as AutomodAction, ...(FILTERS[f].limit ? { limit } : {}) };
    } else return privately("Unknown action.");
    await save(env, guild, "automod", config);
    return update(filterPanel(config, f, `✅ ${FILTERS[f].name} is now **${state(config, f)}**.`));
  }
  return update(await automodPanel(env, guild, config));
}

/** /honeypot, for anyone: how many spam bots and hacked accounts the honeypot channel has caught. */
export async function honeypotCommand(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  if (!guild) return privately("Use this in a server.");
  const { honeypot } = await getSetting(env, guild, "automod");
  const { total, week, last } = await honeypotCatches(env, guild);
  if (!honeypot && !total) return privately("This server has no honeypot channel.");
  const where = honeypot ? `The honeypot <#${honeypot.channel}>` : "The honeypot";
  if (!total) return privately(`🍯 ${where} hasn't caught anyone yet.`);
  const caught = `${total.toLocaleString("en")} spam bot${total === 1 ? "" : "s"} and hacked account${total === 1 ? "" : "s"}`;
  return privately(
    `🍯 ${where} has caught **${caught}**${honeypot ? "" : " (it's off now)"}, ${week} in the last 7 days. The last one <t:${last}:R>.`,
  );
}

/** The forms from /welcome join and /welcome leave. */
export async function settingsSubmit(env: Env, i: Interaction): Promise<Response> {
  const guild = i.guild_id;
  if (!guild) return privately("Use this in a server.");
  const [, kind, which, channel] = (i.data?.custom_id ?? "").split(":");
  const message = submitted(i.data?.components, "message")?.trim() ?? "";
  if (kind !== "welcome" || (which !== "join" && which !== "leave") || !channel) return privately("Unknown form.");
  if (!message) return privately("The message can't be empty.");
  const welcome = await getSetting(env, guild, "welcome");
  welcome[which] = { channel, message };
  await save(env, guild, "welcome", welcome);
  return privately(
    `${which === "join" ? "New members are welcomed" : "Goodbyes are posted"} in <#${channel}>. The bot needs **Send Messages** there. \`/welcome show\` previews it.`,
  );
}


/** /automod test: what automod would make of a message, and why, without anyone being caught. */
async function tryMessage(env: Env, guild: string, config: Automod, message: string): Promise<string> {
  const bot = new Bot(env);
  const { text: rules, games } = await serverRules(env, bot, config.rulesChannel ? [config.rulesChannel] : []);
  const read = (enabled: Partial<Record<Filter, { limit?: number }>>) =>
    scan(
      { content: message, mentions: 0, everyone: /@(?:everyone|here)\b/.test(message), newcomer: false },
      { enabled, words: config.words, allowed: config.allowed, allowedLinks: config.allowedLinks, rules: indexRules(rules, games) },
    );
  const on = Object.fromEntries(Object.entries(config.filters).map(([k, v]) => [k, { limit: v.limit }]));
  const verdict = read(on);
  if (verdict) {
    const action = actionOf(config.filters[verdict.filter]!);
    const outcome = action === "strike" ? (verdict.severe ? "a strike that skips the warning (straight to a timeout)" : "a strike") : action === "answer" ? "the ETA answer" : "a short notice";
    return [
      `Caught by **${verdict.filter}**: ${verdict.why}.`,
      `Matched: ${verdict.evidence.join(", ")}.`,
      `The message would be deleted, with ${outcome}.`,
      "If that's a mistake, `/automod allow add` stops a word or phrase counting.",
    ].join("\n");
  }
  const all = Object.fromEntries((Object.keys(FILTERS) as Filter[]).filter((f) => !["links", "caps", "words"].includes(f)).map((f) => [f, {}]));
  const off = read(all);
  if (off) return `Not caught with the filters that are on. The **${off.filter}** filter would catch it (${off.evidence.join(", ")}), but it's off.`;
  return "Not caught. Quotes of the server rules never are, and a single word like \"bitcoin\" or \"torrent\" alone isn't enough.";
}
