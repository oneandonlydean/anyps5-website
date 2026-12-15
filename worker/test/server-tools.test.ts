import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Gateway } from "../src/bot/gateway";
import { addCase, getSetting, HONEYPOT_REASON, logCase, Bot, setSetting } from "../src/bot/guild";
import { reactionPanels } from "../src/bot/roles";
import { interact, json, mockFetch } from "./helpers";

const API = "https://discord.com/api/v10";
const MODERATE = String(1n << 40n);
const GUILD = {
  id: "g1",
  name: "AnyPS5",
  owner_id: "owner",
  roles: [
    { id: "g1", name: "@everyone", position: 0, permissions: "0" },
    { id: "low", name: "Member", position: 1, permissions: "0" },
    { id: "modrole", name: "Mod", position: 5, permissions: MODERATE },
    { id: "high", name: "Admin", position: 9, permissions: "8" },
  ],
};
const mod = { user: { id: "mod", username: "moddy" }, roles: ["modrole"] };
const target = (roles: string[]) => ({ users: { u1: { id: "u1", username: "target" } }, members: { u1: { roles } } });
const cmd = (name: string, options: unknown[] = [], resolved: unknown = {}, member: unknown = mod) => ({ type: 2, guild_id: "g1", channel_id: "c1", member, data: { name, options, resolved } });
const sub = (name: string, sub: string, options: unknown[] = [], resolved: unknown = {}, member: unknown = mod) => cmd(name, [{ type: 1, name: sub, options }], resolved, member);
const o = (name: string, value: unknown, type = 3) => ({ name, type, value });
const form = (custom_id: string, fields: Record<string, string>, member: unknown = mod) => ({
  type: 5,
  guild_id: "g1",
  channel_id: "c1",
  member,
  data: { custom_id, components: Object.entries(fields).map(([id, value]) => ({ type: 18, component: { type: 4, custom_id: id, value } })) },
});
const ok = () => new Response(null, { status: 204 });
const cases = () => env.DB.prepare("SELECT * FROM cases ORDER BY number").all<any>().then((r) => r.results);

// Moderation.

it("won't let a moderator act on someone whose highest role is the same or above theirs", async () => {
  mockFetch({ [`GET ${API}/guilds/g1`]: () => json(GUILD) });
  const { data } = await interact(cmd("ban", [o("user", "u1", 6)], target(["high"])));
  expect(data.flags).toBe(64);
  expect(data.content).toContain("their highest role is the same as or above yours");
  expect(await cases()).toEqual([]);
});

it("/ban tells the member first, bans, records a case and logs it", async () => {
  await setSetting(env, "g1", "logs", { moderation: "modlog" });
  const calls = mockFetch({
    [`POST ${API}/users/@me/channels`]: () => json({ id: "dm1" }),
    [`POST ${API}/channels/dm1/messages`]: () => json({ id: "m" }),
    [`PUT ${API}/guilds/g1/bans/u1`]: ok,
    [`POST ${API}/channels/modlog/messages`]: () => json({ id: "log" }),
    [`GET ${API}/guilds/g1`]: () => json(GUILD),
  });
  const { data } = await interact(cmd("ban", [o("user", "u1", 6), o("reason", "spamming"), o("delete_messages", 86400, 4)], target(["low"])));
  expect(data.content).toBe("Banned **target** (case 1). They were told by direct message.");
  expect(calls.map((c) => `${c.method} ${c.url.slice(API.length)}`)).toEqual([
    "GET /guilds/g1",
    "POST /users/@me/channels",
    "POST /channels/dm1/messages",
    "PUT /guilds/g1/bans/u1",
    "POST /channels/modlog/messages",
  ]);
  expect(JSON.parse(calls[2]!.body).content).toBe("You were banned from **AnyPS5**.\nReason: spamming");
  expect(JSON.parse(calls[3]!.body)).toEqual({ delete_message_seconds: 86400 });
  expect(JSON.parse(calls[4]!.body).embeds[0]).toMatchObject({ title: "Banned · case 1" });
  expect(await cases()).toMatchObject([{ number: 1, action: "ban", user_id: "u1", moderator_id: "mod", reason: "spamming" }]);
});

it("/warn, /warnings and /unwarn", async () => {
  mockFetch({
    [`GET ${API}/guilds/g1`]: () => json(GUILD),
    [`POST ${API}/users/@me/channels`]: () => json({ message: "Cannot send messages to this user" }, 403),
  });
  expect((await interact(cmd("warn", [o("user", "u1", 6), o("reason", "be nice")], target([])))).data.content).toBe(
    "Warned **target** (case 1). They don't accept direct messages, so they weren't told.",
  );
  await interact(cmd("warn", [o("user", "u1", 6), o("reason", "again")], target([])));

  const listed = (await interact(cmd("warnings", [o("user", "u1", 6)]))).data;
  // The name they had when warned, not a mention Discord may show as a bare id.
  expect(listed.content).toContain("[target](https://discord.com/users/u1): 2 cases, **2** still counting toward automod's ladder.");
  expect(listed.embeds[0].description).toContain("**#2** · Warned by <@mod>");
  expect(listed.embeds[0].description).toContain("again");
  expect(listed.components[0].components.map((b: any) => b.custom_id)).toEqual(["warnings:remove:2:u1:0", "warnings:remove:1:u1:0"]);

  expect((await interact(cmd("unwarn", [o("case", 1, 4)]))).data.content).toBe("Took back warning 1 for <@u1>: it no longer counts toward automod's warning, timeout, ban ladder.");
  expect((await interact(cmd("warnings", [o("user", "u1", 6)]))).data.content).toContain("2 cases, **1** still counting");
  expect((await interact(cmd("unwarn", [o("case", 1, 4)]))).data.content).toContain("already taken back");
});

const click = (custom_id: string, permissions = MODERATE, extra: Record<string, unknown> = {}) =>
  interact({ type: 3, guild_id: "g1", channel_id: "c1", member: { ...mod, permissions }, data: { custom_id, component_type: 2 }, ...extra });

it("/warnings with no member lists every warning that counts, in pages, with buttons to remove them", async () => {
  // Cases from before names were kept get theirs from Discord; newer ones have the name and the removed message.
  const lookups = mockFetch({ [`GET ${API}/users/`]: (c) => json({ id: c.url.split("/").pop(), username: `name-${c.url.split("/").pop()}` }) });
  for (let n = 0; n < 9; n++) {
    await addCase(env, {
      guild_id: "g1",
      action: n === 4 ? "kick" : n === 5 ? "timeout" : "warn",
      user_id: `u${n}`,
      moderator_id: "app123",
      reason: `reason ${n}`,
      duration: n === 5 ? 3600 : null,
      ...(n === 8 ? { user_name: "lenny", message: "AnyPS5 GUI v1.4.0 is out:\n- **.pkg / .fpkg info**" } : {}),
    });
  }
  const first = (await interact(cmd("warnings"))).data;
  expect(first.flags).toBe(64);
  expect(first.content).toContain("**8** warnings and timeouts still count toward automod's ladder, newest first.");
  const list = first.embeds[0].description as string;
  expect(list).toContain("**#9** · [lenny](https://discord.com/users/u8) · Warned by automod <t:");
  expect(list).toContain("reason 8\n> AnyPS5 GUI v1.4.0 is out: - **.pkg / .fpkg info**");
  expect(list).toContain("**#6** · [name-u5](https://discord.com/users/u5) · Timed out for 1 hour by automod");
  expect(list).not.toContain("u4");
  expect(lookups.map((c) => c.url.split("/").pop()).sort()).toEqual(["u0", "u1", "u2", "u3", "u5", "u6", "u7"]);
  // Eight to a page: two rows of Remove buttons, then the arrows.
  expect(first.components.map((r: any) => r.components.length)).toEqual([5, 3]);
  expect(first.content).not.toContain("Page");

  // A ninth makes two pages.
  await addCase(env, { guild_id: "g1", action: "warn", user_id: "u9", moderator_id: "mod", reason: null, duration: null });
  const paged = (await interact(cmd("warnings"))).data;
  expect(paged.content).toContain("Page 1 of 2.");
  const arrows = paged.components.at(-1).components;
  expect(arrows.map((b: any) => [b.custom_id, Boolean(b.disabled)])).toEqual([["warnings:page:all:-1", true], ["warnings:page:all:1", false]]);
  const second = await click("warnings:page:all:1");
  expect(second.type).toBe(7);
  expect(second.data.embeds[0].description).toContain("**#1** · [name-u0]");

  // Remove takes one back and shows the page again; members who can't moderate can't.
  expect((await click("warnings:remove:1:all:1", "0")).data.content).toContain("Only moderators");
  const removed = await click("warnings:remove:1:all:1");
  expect(removed.data.content).toContain("✅ Took back warning 1 for <@u0>");
  expect(removed.data.content).toContain("**8** warnings and timeouts still count");
  expect(removed.data.embeds[0].description).not.toContain("**#1**");
  expect((await click("warnings:remove:1:all:0")).data.content).toContain("⚠️ Case 1 was already taken back.");
  expect((await cases()).find((c: any) => c.number === 1).active).toBe(0);
});

it("a warning in the moderation log has a Take back button", async () => {
  await setSetting(env, "g1", "logs", { moderation: "modlog" });
  const calls = mockFetch({ [`POST ${API}/channels/modlog/messages`]: () => json({ id: "logged" }) });
  const bot = new Bot(env);
  const warned = await addCase(env, { guild_id: "g1", action: "warn", user_id: "u1", moderator_id: "app123", reason: "Automod (piracy): oops", duration: null });
  await logCase(bot, warned, { id: "u1", username: "target" });
  const posted = JSON.parse(calls[0]!.body);
  expect(posted.components[0].components[0]).toMatchObject({ label: "Take back", custom_id: `case:undo:${warned.number}` });
  // Kicks and bans can't be taken back, so they get no button.
  await logCase(bot, await addCase(env, { guild_id: "g1", action: "kick", user_id: "u1", moderator_id: "mod", reason: null, duration: null }), { id: "u1", username: "target" });
  expect(JSON.parse(calls[1]!.body).components).toBeUndefined();

  const undone = await click(`case:undo:${warned.number}`, MODERATE, { message: { id: "logged", embeds: posted.embeds } });
  expect(undone.type).toBe(7);
  expect(undone.data.components).toEqual([]);
  expect(undone.data.embeds[0].fields.at(-1)).toMatchObject({ name: "Taken back" });
  expect(undone.data.embeds[0].fields.at(-1).value).toContain("By <@mod>");
  expect((await cases())[0].active).toBe(0);
  expect((await click(`case:undo:${warned.number}`)).data.content).toContain("already taken back");
});

it("/honeypot tells anyone how many it has caught", async () => {
  const member = { user: { id: "u2", username: "someone" }, roles: [], permissions: "0" };
  expect((await interact(cmd("honeypot", [], {}, member))).data.content).toBe("This server has no honeypot channel.");
  await setSetting(env, "g1", "automod", { ...(await getSetting(env, "g1", "automod")), honeypot: { channel: "trap", action: "softban" } });
  expect((await interact(cmd("honeypot", [], {}, member))).data.content).toBe("🍯 The honeypot <#trap> hasn't caught anyone yet.");
  for (const user of ["s1", "s2", "s3"]) await addCase(env, { guild_id: "g1", action: "kick", user_id: user, moderator_id: "app123", reason: HONEYPOT_REASON, duration: null });
  await addCase(env, { guild_id: "g1", action: "kick", user_id: "s4", moderator_id: "mod", reason: "something else", duration: null });
  const { data } = await interact(cmd("honeypot", [], {}, member));
  expect(data.content).toMatch(/^🍯 The honeypot <#trap> has caught \*\*3 spam bots and hacked accounts\*\*, 3 in the last 7 days\. The last one <t:\d+:R>\.$/);
  expect((await interact(sub("automod", "show"))).data.content).toContain("Honeypot: <#trap> (softban), caught 3");
});

it("/automod show is a panel: pick a filter, then a button sets what it does", async () => {
  const admin = String(1n << 5n);
  const shown = (await interact(sub("automod", "show"))).data;
  const menu = shown.components[0].components[0];
  expect(menu).toMatchObject({ type: 3, custom_id: "automod:pick" });
  expect(menu.options.find((x: any) => x.value === "piracy")).toMatchObject({ label: "Piracy", description: expect.stringMatching(/^off: asking for/) });

  const picked = await interact({ type: 3, guild_id: "g1", channel_id: "c1", member: { ...mod, permissions: admin }, data: { custom_id: "automod:pick", component_type: 3, values: ["eta"] } });
  expect(picked.type).toBe(7);
  expect(picked.data.content).toContain("**ETA questions** catches");
  expect(picked.data.components[0].components.map((b: any) => b.label)).toEqual(["Off", "Delete", "Strike", "Answer"]);

  // Moderators who can't manage the server can look but not change it.
  expect((await click("automod:set:piracy:strike")).data.content).toContain("Only members who can manage the server");
  const set = await click("automod:set:mentions:strike", admin);
  expect(set.data.content).toContain("✅ Mass mentions is now **strike at 5 mentions in one message**.");
  expect(set.data.components[0].components.find((b: any) => b.label === "Strike")).toMatchObject({ disabled: true, style: 1 });
  expect((await getSetting(env, "g1", "automod")).filters.mentions).toEqual({ action: "strike", limit: 5 });
  expect((await click("automod:set:piracy:answer", admin)).data.content).toBe("Unknown action.");
  await click("automod:set:mentions:off", admin);
  expect((await getSetting(env, "g1", "automod")).filters.mentions).toBeUndefined();
  expect((await click("automod:back", admin)).data.content).toContain("**Automod**");
});

it("/automod allow stops words counting", async () => {
  mockFetch({ [`GET ${API}/channels/`]: () => json([]), "GET https://": () => json({}, 404) });
  await interact(sub("automod", "filter", [o("filter", "scam"), o("action", "strike")]));
  const allow = (verb: string, words: string) => interact(cmd("automod", [{ type: 2, name: "allow", options: [{ type: 1, name: verb, options: [o("words", words)] }] }]));
  expect((await interact(sub("automod", "test", [o("message", "crypto giveaway tonight")]))).data.content).toContain("`/automod allow add`");
  expect((await allow("add", "Crypto, onlyfans")).data.content).toContain("Automod never counts: `crypto`, `onlyfans`.");
  expect((await interact(sub("automod", "test", [o("message", "crypto giveaway tonight")]))).data.content).toMatch(/^Not caught/);
  expect((await allow("remove", "onlyfans")).data.content).toContain("`crypto`.");
  expect((await getSetting(env, "g1", "automod")).allowed).toEqual(["crypto"]);
});

it("/timeout needs a duration it can read, up to 28 days", async () => {
  const calls = mockFetch({
    [`GET ${API}/guilds/g1`]: () => json(GUILD),
    [`PATCH ${API}/guilds/g1/members/u1`]: ok,
    [`POST ${API}/users/@me/channels`]: () => json({}, 403),
  });
  expect((await interact(cmd("timeout", [o("user", "u1", 6), o("duration", "soon")], target([])))).data.content).toContain("like `10m`");
  expect((await interact(cmd("timeout", [o("user", "u1", 6), o("duration", "5w")], target([])))).data.content).toContain("28 days");
  const { data } = await interact(cmd("timeout", [o("user", "u1", 6), o("duration", "1h30m")], target([])));
  expect(data.content).toContain("Timed out **target** for 1 hour 30 minutes (case 1)");
  const until = Date.parse(JSON.parse(calls.find((c) => c.method === "PATCH")!.body).communication_disabled_until);
  expect(until - Date.now()).toBeGreaterThan(5390_000);
  expect(until - Date.now()).toBeLessThan(5410_000);
});

it("/purge bulk deletes recent messages, but not pinned or old ones", async () => {
  const snowflake = (msAgo: number) => ((BigInt(Date.now() - msAgo - 1420070400000) << 22n) + 1n).toString();
  const young = [snowflake(1000), snowflake(2000), snowflake(3000)];
  const calls = mockFetch({
    [`GET ${API}/channels/c1/messages`]: () =>
      json([
        { id: young[0], author: { id: "u1" } },
        { id: young[1], author: { id: "u2" } },
        { id: young[2], author: { id: "u1" }, pinned: true },
        { id: snowflake(20 * 86400_000), author: { id: "u1" } },
      ]),
    [`POST ${API}/channels/c1/messages/bulk-delete`]: ok,
    [`DELETE ${API}/channels/c1/messages/`]: ok,
  });
  expect((await interact(cmd("purge", [o("count", 10, 4)]))).data.content).toContain("Deleted 2 messages. 1 older than 14 days were left");
  expect(JSON.parse(calls[1]!.body)).toEqual({ messages: [young[0], young[1]] });
  expect((await interact(cmd("purge", [o("count", 10, 4), o("user", "u2", 6)]))).data.content).toContain("Deleted 1 message from <@u2>");
  expect(calls.at(-1)!.method).toBe("DELETE");
});

it("/purge with only a member deletes theirs in every channel, from the messages the gateway saw", async () => {
  expect((await interact(cmd("purge"))).data.content).toBe("Give a count to clear this channel, or a member to clear their messages across the server.");
  expect((await interact(cmd("purge", [o("user", "u1", 6)]))).data.content).toContain("I haven't seen any messages from <@u1> in the last 1 day.");

  const now = Math.floor(Date.now() / 1000);
  const saw = (id: string, channel: string, author: string, hoursAgo: number, guild = "g1") => ({
    id,
    guild_id: guild,
    channel_id: channel,
    author_id: author,
    author_name: author,
    content: "spam",
    attachments: [],
    created_at: now - hoursAgo * 3600,
  });
  const gateway = env.GATEWAY!.getByName("gateway");
  await runInDurableObject(gateway, (g: Gateway) => {
    for (const m of [saw("a1", "c1", "u1", 1), saw("a2", "c1", "u1", 2), saw("b1", "c2", "u1", 3), saw("old", "c1", "u1", 30), saw("other", "c1", "u2", 1), saw("away", "c1", "u1", 1, "g2")]) {
      g.saveMessage(m);
    }
  });

  const calls = mockFetch({ [`POST ${API}/channels/c1/messages/bulk-delete`]: ok, [`DELETE ${API}/channels/`]: ok });
  expect((await interact(cmd("purge", [o("user", "u1", 6), o("within", 168, 4)]))).data.content).toBe(
    "Deleting 4 messages from <@u1> in 2 channels, from the last 1 week. A big clean-up takes a minute or so.",
  );
  await runInDurableObject(gateway, async (g: Gateway, state) => {
    await g.alarm();
    expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n).toBe(0);
  });
  const bulk = calls.find((c) => c.url.endsWith("/bulk-delete"))!;
  expect(JSON.parse(bulk.body).messages.sort()).toEqual(["a1", "a2", "old"]);
  // The test's own alarm call can overlap the one the runtime schedules, so a delete may be sent twice; once is what counts.
  expect([...new Set(calls.filter((c) => c.method === "DELETE").map((c) => c.url))]).toEqual([`${API}/channels/c2/messages/b1`]);

  // The default looks back a day, so the 30-hour-old message is left out.
  expect((await interact(cmd("purge", [o("user", "u1", 6)]))).data.content).toBe(
    "Deleting 3 messages from <@u1> in 2 channels, from the last 1 day. A big clean-up takes a minute or so.",
  );
});

it("/lock denies sending for @everyone, keeping the channel's other overrides, and /unlock undoes it", async () => {
  const SEND = 1n << 11n;
  let overwrites = [{ id: "g1", type: 0, allow: String(SEND | 1024n), deny: "64" }];
  const calls = mockFetch({
    [`GET ${API}/channels/c1`]: () => json({ id: "c1", permission_overwrites: overwrites }),
    [`POST ${API}/channels/c1/messages`]: () => json({ id: "n" }),
    [`PUT ${API}/channels/c1/permissions/g1`]: (c) => {
      overwrites = [{ id: "g1", ...JSON.parse(c.body) }];
      return ok();
    },
  });
  expect((await interact(cmd("lock", [o("reason", "Cooling off")]))).data.content).toContain("Locked <#c1>");
  expect(BigInt(overwrites[0]!.deny) & SEND).toBe(SEND);
  expect(BigInt(overwrites[0]!.deny) & 64n).toBe(64n);
  expect(BigInt(overwrites[0]!.allow)).toBe(1024n);
  expect(JSON.parse(calls[1]!.body).content).toBe("🔒 This channel is locked. Cooling off");
  expect((await interact(cmd("lock"))).data.content).toContain("already locked");

  expect((await interact(cmd("unlock"))).data.content).toBe("Unlocked <#c1>.");
  expect(BigInt(overwrites[0]!.deny)).toBe(64n);
});

// Role panels.

const panelRole = (id: string, permissions = "0", extra = {}) => ({ roles: { [id]: { id, name: `Role ${id}`, position: 1, permissions, ...extra } } });

it("a role panel: created from a form, roles added, and members picking roles", async () => {
  const modalReply = await interact(sub("roles", "create", [o("mode", "unique")]));
  expect(modalReply.type).toBe(9);
  expect(modalReply.data.custom_id).toBe("roles:create:buttons:unique:c1");

  const calls = mockFetch({
    [`POST ${API}/channels/c1/messages`]: () => json({ id: "panelmsg" }),
    [`PATCH ${API}/channels/c1/messages/panelmsg`]: ok,
    [`PUT ${API}/guilds/g1/members/u1/roles/`]: ok,
    [`DELETE ${API}/guilds/g1/members/u1/roles/`]: ok,
  });
  expect((await interact(form("roles:create:buttons:unique:c1", { title: "Platforms", description: "Where you play" }))).data.content).toContain("Posted panel **1**");

  const add = (role: string, permissions = "0", extra: unknown[] = []) =>
    interact(sub("roles", "add", [o("panel", 1, 4), o("role", role, 8), ...extra], panelRole(role, permissions)));
  expect((await add("mods", String(1n << 13n))).data.content).toContain("has moderation or admin permissions");
  expect((await add("linux", "0", [o("emoji", "🐧")])).data.content).toContain("Added <@&linux> on **Platforms**");
  await add("windows");
  const panel = JSON.parse(calls.at(-1)!.body);
  expect(panel.embeds[0].description).toBe("Where you play\n\n🐧 <@&linux>\n• <@&windows>");
  expect(panel.components[0].components.map((b: any) => b.custom_id)).toEqual(["role:1:linux", "role:1:windows"]);
  expect(panel.components[0].components[0].emoji).toEqual({ name: "🐧" });

  const click = (role: string, roles: string[]) =>
    interact({ type: 3, guild_id: "g1", channel_id: "c1", member: { user: { id: "u1", username: "u" }, roles }, data: { custom_id: `role:1:${role}`, component_type: 2 } });
  expect((await click("linux", [])).data.content).toBe("Gave you <@&linux>.");
  // Unique: picking another drops the first.
  expect((await click("windows", ["linux"])).data.content).toBe("Gave you <@&windows>.\nTook away <@&linux>.");
  expect(calls.slice(-2).map((c) => `${c.method} ${c.url.slice(API.length)}`)).toEqual(["PUT /guilds/g1/members/u1/roles/windows", "DELETE /guilds/g1/members/u1/roles/linux"]);
  expect((await click("windows", ["windows"])).data.content).toBe("Took away <@&windows>.");

  const suggestions = await interact({ type: 4, guild_id: "g1", data: { name: "roles", options: [{ type: 1, name: "add", options: [{ name: "panel", type: 4, value: "plat", focused: true }] }] } });
  expect(suggestions.data.choices).toEqual([{ name: "1. Platforms", value: 1 }]);
});

it("/roles linked posts how to claim a linked role, from a form filled in for you", async () => {
  const modalReply = await interact(sub("roles", "linked", [o("channel", "verify", 7)]));
  expect(modalReply.data.custom_id).toBe("roles:linked:verify");
  expect(modalReply.data.components[1].component.value).toContain("**Linked Roles**");

  const calls = mockFetch({ [`POST ${API}/channels/verify/messages`]: () => json({ id: "card" }) });
  expect((await interact(form("roles:linked:verify", { title: "Contributor role", description: "Claim it" }))).data.content).toContain("Posted it in <#verify>");
  const { embeds } = JSON.parse(calls[0]!.body);
  expect(embeds[0]).toMatchObject({ title: "Contributor role", description: "Claim it" });
  // The three screenshots, as one gallery: every embed shares the url.
  expect(embeds.map((e: any) => e.image.url.split("/").pop())).toEqual(["linked-roles-1-menu.png", "linked-roles-2-pick.png", "linked-roles-3-connect.png"]);
  expect(new Set(embeds.map((e: any) => e.url)).size).toBe(1);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM role_panels").first("n")).toBe(0);
});

it("/automod honeypot posts a warning in the channel, then shows and turns off", async () => {
  const calls = mockFetch({ [`POST ${API}/channels/trap/messages`]: () => json({ id: "warning" }) });
  expect((await interact(sub("automod", "honeypot", [o("channel", "trap", 7)]))).data.content).toContain("<#trap> is now a honeypot: whoever posts there is removed from the server");
  expect(JSON.parse(calls[0]!.body).embeds[0].title).toBe("⚠️ Don't post here");
  expect(await getSetting(env, "g1", "automod")).toMatchObject({ honeypot: { channel: "trap", action: "softban" } });
  expect((await interact(sub("automod", "honeypot"))).data.content).toContain("<#trap> is the honeypot: whoever posts there is softbanned");
  expect((await interact(sub("automod", "show"))).data.content).toContain("Honeypot: <#trap> (softban)");
  expect((await interact(sub("automod", "honeypot", [o("action", "off")]))).data.content).toContain("no longer a honeypot");
  expect((await getSetting(env, "g1", "automod")).honeypot).toBeUndefined();
});

it("a reaction role panel: the bot reacts with each role's emoji, and the gateway learns them", async () => {
  const calls = mockFetch({
    [`POST ${API}/channels/c1/messages`]: () => json({ id: "rmsg" }),
    [`PATCH ${API}/channels/c1/messages/rmsg`]: ok,
    [`PUT ${API}/channels/c1/messages/rmsg/reactions/`]: ok,
    [`DELETE ${API}/channels/c1/messages/rmsg/reactions/`]: ok,
  });
  const created = (await interact(form("roles:create:reactions:add:c1", { title: "Verify", description: "" }))).data.content;
  const id = Number(created.match(/panel \*\*(\d+)\*\*/)![1]);
  const add = (role: string, extra: unknown[] = []) => interact(sub("roles", "add", [o("panel", id, 4), o("role", role, 8), ...extra], panelRole(role)));
  expect((await add("community")).data.content).toContain("needs an emoji for each role");
  await add("community", [o("emoji", "👤")]);
  expect((await add("pings", [o("emoji", "👤")])).data.content).toContain("already uses that emoji");
  await add("pings", [o("emoji", "📚")]);

  const panel = JSON.parse(calls.filter((c) => c.method === "PATCH").at(-1)!.body);
  expect(panel.components).toEqual([]);
  expect(panel.embeds[0].footer.text).toBe("React to get a role. Roles from this panel stay once you have them.");
  expect(calls.filter((c) => c.method === "PUT").map((c) => decodeURIComponent(c.url.split("/reactions/")[1]!))).toContain("📚/@me");
  const panels = await reactionPanels(env);
  expect(panels.get("rmsg")).toMatchObject({ mode: "add", roles: { "👤": { role: "community" }, "📚": { role: "pings" } } });

  // Renaming the role's button keeps its emoji; taking a role off clears its reactions.
  await add("community", [o("label", "Join")]);
  expect((await reactionPanels(env)).get("rmsg")!.roles["👤"]!.role).toBe("community");
  await interact(sub("roles", "remove", [o("panel", id, 4), o("role", "pings", 8)]));
  // Only the reaction removals: other background requests can land in the same list.
  expect(calls.filter((c) => c.method === "DELETE" && c.url.includes("/reactions/")).map((c) => decodeURIComponent(c.url.split("/reactions/")[1]!))).toEqual(["📚"]);
});

// Tags.

it("tags: saved from a form, posted for everyone, suggested as you type", async () => {
  expect((await interact(sub("tags", "add"))).type).toBe(9);
  expect((await interact(form("tags:add", { name: "Read Me!", content: "Read the **guide** @everyone" }))).data.content).toContain("Saved `read-me`");
  expect((await interact(form("tags:add", { name: "read me", content: "x" }))).data.content).toContain("already a tag called `read-me`");

  const posted = await interact(cmd("tag", [o("name", "read-me")], {}, { user: { id: "anyone", username: "a" }, roles: [] }));
  expect(posted.data).toEqual({ allowed_mentions: { parse: [] }, content: "Read the **guide** @everyone" });
  expect(await env.DB.prepare("SELECT uses FROM tags WHERE name = 'read-me'").first("uses")).toBe(1);

  const suggestions = await interact({ type: 4, guild_id: "g1", data: { name: "tag", options: [{ name: "name", type: 3, value: "rea", focused: true }] } });
  expect(suggestions.data.choices).toEqual([{ name: "read-me", value: "read-me" }]);

  expect((await interact(form("tags:edit:read-me", { content: "New text" }))).data.content).toBe("Updated `read-me`.");
  expect((await interact(sub("tags", "delete", [o("name", "read-me")]))).data.content).toBe("Deleted the tag `read-me`.");
});

// Settings.

it("/announce picks the channel for each kind of announcement", async () => {
  expect((await interact(sub("announce", "set", [o("type", "releases"), o("channel", "news", 7)]))).data.content).toContain("**New releases** now go to <#news>");
  await interact(sub("announce", "set", [o("type", "digest"), o("channel", "daily", 7)]));
  const shown = (await interact(sub("announce", "show"))).data.content;
  expect(shown).toContain("**New releases:** <#news>");
  expect(shown).toContain("**Weekly summary:** with the daily summary in <#daily>");
  expect(shown).toContain("**Library milestones:** in the daily summary");
  await interact(sub("announce", "off", [o("type", "releases")]));
  expect(await getSetting(env, "g1", "announce")).toEqual({ digest: "daily" });

  expect((await interact(sub("announce", "ping", [o("type", "digest"), o("role", "fans", 8)]))).data.content).toContain("**Daily summary** now ping <@&fans>.");
  expect((await interact(sub("announce", "show"))).data.content).toContain("**Daily summary:** <#daily>, pinging <@&fans>");
  expect((await interact(sub("announce", "ping", [o("type", "digest")]))).data.content).toContain("no longer ping anyone");
  expect(await getSetting(env, "g1", "pings")).toEqual({});
});

it("/logs, /autorole, /automod and /welcome save the server's settings", async () => {
  await interact(sub("logs", "set", [o("type", "messages"), o("channel", "logchan", 7)]));
  expect((await interact(sub("logs", "show"))).data.content).toContain("**Edited and deleted messages:** <#logchan>");

  const role = (id: string, permissions = "0") => ({ roles: { [id]: { id, name: id, position: 1, permissions } } });
  expect((await interact(sub("autorole", "add", [o("role", "admin", 8)], role("admin", "8")))).data.content).toContain("can't be given automatically");
  await interact(sub("autorole", "add", [o("role", "newbie", 8)], role("newbie")));
  expect(await getSetting(env, "g1", "autoroles")).toEqual(["newbie"]);

  expect((await interact(sub("automod", "filter", [o("filter", "caps"), o("action", "warn")]))).data.content).toBe("Unknown action.");
  expect((await interact(sub("automod", "filter", [o("filter", "piracy"), o("action", "answer")]))).data.content).toContain("Only the ETA filter can answer");
  expect((await interact(sub("automod", "filter", [o("filter", "caps"), o("action", "strike"), o("limit", 80, 4)]))).data.content).toContain(
    "(80 percent capitals) and deletes the message and takes a step on the ladder",
  );
  await interact(cmd("automod", [{ type: 2, name: "words", options: [{ type: 1, name: "add", options: [o("words", "Foo, bar ,foo")] }] }]));
  const automod = await getSetting(env, "g1", "automod");
  expect(automod.filters.caps).toEqual({ action: "strike", limit: 80 });
  expect(automod.words).toEqual(["foo", "bar"]);

  const setup = (await interact(sub("automod", "setup"))).data.content;
  expect(setup).toContain("**piracy**");
  expect(setup).toContain("turn off the keyword and regex rules");
  expect((await getSetting(env, "g1", "automod")).filters).toMatchObject({ scam: { action: "strike" }, eta: { action: "answer" }, caps: { action: "strike", limit: 80 } });
  expect((await interact(sub("automod", "test", [o("message", "anyone got the gta 6 pkg?")]))).data.content).toContain("Caught by **piracy**");
  expect((await interact(sub("automod", "test", [o("message", "i mined bitcoin once")]))).data.content).toContain("Not caught.");

  const modal = await interact(sub("welcome", "join", [o("channel", "lobby", 7)]));
  expect(modal.data.custom_id).toBe("settings:welcome:join:lobby");
  await interact(form("settings:welcome:join:lobby", { message: "Hi {user}, welcome to {server}!" }));
  expect(await getSetting(env, "g1", "welcome")).toEqual({ join: { channel: "lobby", message: "Hi {user}, welcome to {server}!" } });
  expect((await interact(sub("welcome", "show"))).data.content).toContain("Hi <@mod>, welcome to this server!");
});
