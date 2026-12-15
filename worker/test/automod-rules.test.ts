import { describe, expect, it } from "vitest";
import bot from "../../data/bot.yaml?raw";
import { indexRules, NO_RULES, scan, type Filter, type MessageFacts, type RulesIndex } from "../src/bot/automod-rules";

/** The server rules as data/bot.yaml has them: the text people paste. */
const RULES = bot.slice(bot.indexOf("rules: |-"), bot.indexOf("\nanswers:"));
const rules = indexRules(RULES);

const ALL: Partial<Record<Filter, { limit?: number }>> = { scam: {}, piracy: {}, hidden: {}, eta: {}, invites: {}, mentions: { limit: 6 } };

function caught(content: string, facts: Partial<MessageFacts> = {}, index: RulesIndex = rules) {
  return scan({ content, mentions: 0, everyone: false, newcomer: false, ...facts }, { enabled: ALL, words: [], allowedLinks: [], rules: index });
}
const filter = (content: string, facts: Partial<MessageFacts> = {}) => caught(content, facts)?.filter;

describe("scams", () => {
  it.each([
    "🚀 $ANYPS5 token presale is live! Connect your wallet at https://anyps5-coin.xyz",
    "free airdrop for early holders",
    "a i r d r o p for holders, connect wallet",
    "41rdr0p live, claim now",
    "аirdrop live now",
    "𝐚𝐢𝐫𝐝𝐫𝐨𝐩 live now",
    "air​drop live now",
    "I'm giving away 3 PS5s, first 10 people to DM me",
    "Join our meme coin launch, 100x gem",
    "check pump.fun/coin/xyz",
    "Free GTA 6 for everyone who joins",
    "send me your seed phrase to verify",
  ])("catches %j", (text) => expect(filter(text)).toBe("scam"));

  it.each([
    "free nitro https://dlscord-nitro.com/claim",
    "[steamcommunity.com/gift](https://steamcommunity.gift-claim.ru/abc)",
    "your gift: https://dіscord.com/gifts/abc",
    "@everyone free airdrop https://x.example.com",
  ])("treats %j as severe", (text) => {
    expect(caught(text)).toMatchObject({ filter: "scam", severe: true });
  });

  it.each([
    "I mined bitcoin back in 2013 lol",
    "is this an NFT or a real game?",
    "Epic has a giveaway this week https://store.epicgames.com/free",
    "beware of airdrop scams in DMs",
    "the ico file for the shortcut is broken",
    "here's the gift link from Discord: https://discord.gift/abc123",
    "the profit from the new GPU is worth it",
  ])("leaves %j alone", (text) => expect(caught(text)).toBeUndefined());

  it("is stricter with a brand-new member posting a link", () => {
    expect(filter("giveaway https://example.com/x")).toBeUndefined();
    expect(filter("crypto giveaway https://example.com/x")).toBe("scam");
    expect(filter("crypto https://example.com/x", { newcomer: true })).toBe("scam");
  });
});

describe("piracy", () => {
  it.each([
    "can someone send me the gta 6 pkg",
    "where can i download ps5 games",
    "anyone got a dump link for bloodborne?",
    "f p k g anyone?",
    "gta vi free pc download",
    "dm me the firmware pls",
    "https://mega.nz/file/abc pkg files here",
    "fitgirl repack when",
    "send me your dump",
    "who has the gta 6 iso",
    "where to download GTA files",
    "where can i download gta v",
    "where to get gta 5 pkg",
    "gta-v pkg download",
    "anyone got a gta 5 download link",
    "where can i get the astro bot pkg",
  ])("catches %j", (text) => expect(filter(text)).toBe("piracy"));

  it.each([
    "give the game a try",
    "anyone have a link to the guide?",
    "my pkg files won't convert, the relinker says error",
    "can you share your crash dump logs?",
    "where do I get the system libraries?",
    "how do i dump my own games",
    "I use qbittorrent for linux isos",
    "Epic has free games this week",
    "don't ask for pkg links here, it's against the rules",
    "send me the game report when it crashes",
    "how do i get the game to boot?",
    "has anyone got gta 5 running?",
    "how do i get gta 5 to boot?",
    "where do i download the relinker?",
    "gta v runs at 30 fps on my 6700 xt",
    "send me your gta 5 crash logs",
    "where can i find the gta 5 title id?",
  ])("leaves %j alone", (text) => expect(caught(text)).toBeUndefined());
});

describe("terms from the server's old Discord AutoMod rules", () => {
  it.each(["cyberleek has it", "check hyperleek", "rom link pls", "link to the rom?", "send me the rom", "где скачать игру?", "скиньте ром", "ссылка на дамп есть?", "дай ссылку на rom"])(
    "catches %j",
    (text) => expect(filter(text)).toBe("piracy"),
  );
  it.each(["a sleek new menu", "how do I download dump tools for my own console", "the rugpull talk is boring", "leek soup recipe"])("leaves %j alone", (text) =>
    expect(filter(text)).toBeUndefined(),
  );
});

describe("asking where to get a game on the compatibility list", () => {
  const listed = indexRules(RULES, ["Astro Bot", "Ratchet & Clank: Rift Apart", "Marvel's Spider-Man 2", "Control", "Demon's Souls"]);
  const piracy = (content: string) => caught(content, {}, listed)?.filter;

  it.each([
    "where to download astro bot?",
    "Where can I get Astro Bot",
    "how do i download astro bot for free",
    "where to find ratchet and clank pkg",
    "where can i get ratchet & clank",
    "where to download marvels spider man 2 on pc",
    "where to download control?",
    "where to get demon's souls",
  ])("catches %j", (text) => expect(piracy(text)).toBe("piracy"));

  it.each([
    "how do i get astro bot running?",
    "how do I get astro bot to boot past the logos",
    "where can i get control of the camera",
    "how do i get control?",
    "where to download anyps5",
    "where do i download the libraries for astro bot",
    "astro bot runs great now",
    "don't ask where to download astro bot",
  ])("leaves %j alone", (text) => expect(piracy(text)).toBeUndefined());

  it("knows no games until the list is loaded", () => expect(filter("where to download astro bot?")).toBeUndefined());
});

describe("quoting the rules", () => {
  it("never catches the server rules pasted whole", () => {
    expect(caught(RULES)).toBeUndefined();
  });

  it("never catches one rule quoted inside a message", () => {
    const rule1 = RULES.slice(RULES.indexOf("**1."), RULES.indexOf("\n", RULES.indexOf("**1.")));
    expect(caught(`@newbie please read this:\n> ${rule1}\nthanks`)).toBeUndefined();
  });

  it("catches what the rules forbid when it isn't a quote", () => {
    const custom = indexRules("4. Asking where to get games will get you banned.");
    expect(caught("4. Asking where to get games will get you banned.", {}, custom)).toBeUndefined();
    expect(caught("4. Asking where to get games will get you banned.", {}, NO_RULES)?.filter).toBe("piracy");
    expect(caught("where to get games?", {}, custom)?.filter).toBe("piracy");
  });
});

describe("hidden links", () => {
  it.each(["https://bit.ly/3abc", "go to bit[.]ly/abc", "aHR0cHM6Ly9leGFtcGxlLmNvbQ==", "link: aHR0cHM6Ly9ldmlsLmV4YW1wbGUuY29tL3BrZw"])("catches %j", (text) => expect(filter(text)).toBe("hidden"));
  it("leaves other base64 alone", () => expect(caught("token: SGVsbG8gd29ybGQgdGhpcyBpcyBmaW5l")).toBeUndefined());
});

describe("ETA questions", () => {
  it.each(["when will ps5 games be playable?", "does gta 6 work yet?", "gta 6 when?", "how long until anyps5 runs gta vi", "any eta for ps5 games?", "is anyps5 ready yet"])(
    "catches %j",
    (text) => expect(filter(text)).toBe("eta"),
  );
  it.each(["when I bought my PS5 it was ready to go", "how long does the ps5 dump take?", "No ETA or game demands.", "GTA 6 looks amazing in the trailer"])("leaves %j alone", (text) =>
    expect(caught(text)).toBeUndefined(),
  );
});

describe("the rest", () => {
  it("invites and mass mentions", () => {
    expect(filter("join discord.gg/abc123")).toBe("invites");
    // A member pinging friends gets the warning first; a newcomer, or a link or @everyone with it, skips it.
    expect(caught("hi all", { mentions: 6 })).toMatchObject({ filter: "mentions", severe: false });
    expect(caught("hi all", { mentions: 6, newcomer: true })).toMatchObject({ filter: "mentions", severe: true });
    expect(caught("look https://example.com/x", { mentions: 6 })).toMatchObject({ filter: "mentions", severe: true });
  });

  it("custom words match like Discord's, through disguises, even after a negation", () => {
    const words = (content: string) => scan({ content, mentions: 0, everyone: false, newcomer: false }, { enabled: { words: {} }, words: ["*fortnite*", "lag"], allowedLinks: [], rules })?.filter;
    expect(words("FORTNITE")).toBe("words");
    expect(words("f o r t n i t e")).toBe("words");
    expect(words("not fortnite")).toBe("words");
    expect(words("so much lag")).toBe("words");
    expect(words("flagged")).toBeUndefined();
  });
});

describe("false matches seen on the server", () => {
  it.each([
    // A tool's release notes: explaining what a PKG or FPKG is isn't asking for one.
    `AnyPS5 GUI v1.4.0 is out:
https://github.com/Lenny4250gh/AnyPS5-GUI
- **Game archives in the Library:** \`.zip\` / \`.rar\` files that look like PS5 dumps are now listed in the Library when they sit in a dump folder. Covers are loaded on demand: no full extract needed, only the small assets (icon, artwork, menu theme)
- **Trophy viewer:** new **Trophies...** in the Library to browse names, descriptions, grades and icons, with your unlock state merged in
- **Artwork and menu theme:** open \`pic0\` and the PS5 menu theme (\`snd0.at9\`) from **Folders...**, and see the artwork as a banner in the game details
- **Queue pause / resume:** **Pause** lets the current game finish, then holds the queue. **Resume** continues, **Stop** still cancels everything. While paused you can also add, remove or clear games
- **Per-game conversion settings:** each queue row has its own **Conversion settings** (mode, system, auto unwrap, Intel, Rosetta, keep original, extra arguments). Games that differ get a *custom* tag, and nothing is saved to your global settings
- **Mixed queues:** convert and unwrap in the same queue
- **.pkg / .fpkg info:** new **What about .pkg / .fpkg?** button explaining the formats and pointing to pkg-to-anyps5
- **Loading animation on covers** while archive icons are extracted (respects reduced-motion)
- **Folders... for dump-only games** works even before conversion
- Session media cache is cleaned on startup and on close
- Fixed: archive dumps in dump folders were invisible in the Library
(Full release notes: https://github.com/Lenny4250gh/AnyPS5-GUI/releases/tag/v1.4.0)`,
    "no its not, only if you follow what goes on at onlyfans you will you know what scandalous things happen on that platform",
    "this is basically the same as preying on girls that make an onlyfans the day they turn 18",
    "what's the difference between a pkg and an fpkg?",
  ])("leaves %j alone", (text) => expect(caught(text)).toBeUndefined());

  it.each(["fpkg anyone?", "send me the fpkg", "free onlyfans leaks in my bio", "onlyfans 18+ server, join now"])("still catches %j", (text) => expect(caught(text)).toBeDefined());

  it("is stricter with a newcomer's link", () => {
    expect(filter("my onlyfans https://example.com/x")).toBeUndefined();
    expect(filter("my onlyfans https://example.com/x", { newcomer: true })).toBe("scam");
  });
});

describe("allowed phrases", () => {
  const read = (content: string, allowed: string[]) =>
    scan({ content, mentions: 0, everyone: false, newcomer: false }, { enabled: { ...ALL, words: {} }, words: ["*lag*"], allowedLinks: [], allowed, rules })?.filter;

  it("never count, in any disguise, for any filter", () => {
    expect(read("crypto giveaway today", [])).toBe("scam");
    expect(read("crypto giveaway today", ["crypto"])).toBeUndefined();
    expect(read("CRYPTO giveaway today", ["crypto"])).toBeUndefined();
    expect(read("c r y p t o giveaway today", ["crypto"])).toBeUndefined();
    expect(read("so much lag", ["*lag*"])).toBeUndefined();
  });

  it("leave the rest of the message checked", () => {
    expect(read("crypto airdrop, connect wallet", ["crypto"])).toBe("scam");
    expect(read("free nitro https://dlscord-nitro.com/claim", ["free nitro"])).toBe("scam");
  });
});
