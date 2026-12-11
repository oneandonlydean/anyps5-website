import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import sample from "../../tests/fixtures/run-reports/stop-unsupported-shader.json";
import noTitle from "../../tests/fixtures/run-reports/missing-metadata-gpu.json";
import { uploadCommand } from "../src/bot/upload";
import { addUser, mockFetch } from "./helpers";

const API = "https://discord.com/api/v10";
const CDN = "https://cdn.discordapp.com/attachments/1/2/";
const runId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const fresh = (report: object) => {
  const r = structuredClone(report) as { generated: string; run: { id: string } };
  r.generated = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  r.run.id = runId();
  return r;
};

/** Runs /upload as Discord sends it, waits for the deferred work, and returns the immediate reply and the final one. */
async function upload(user: string, files: Record<string, { body: unknown; size?: number; url?: string }>, options: { name: string; value: string }[] = []) {
  const attachments = Object.fromEntries(
    Object.entries(files).map(([name, f], n) => {
      const text = JSON.stringify(f.body);
      return [`a${n}`, { id: `a${n}`, filename: `${name}.json`, size: f.size ?? text.length, url: f.url ?? `${CDN}${name}.json` }];
    }),
  );
  const calls = mockFetch({
    [`GET ${CDN}`]: (c) => new Response(JSON.stringify(files[c.url.slice(CDN.length).replace(/\.json$/, "")]!.body)),
    [`PATCH ${API}/webhooks/app123/tok/messages/@original`]: () => new Response(null, { status: 204 }),
    "POST https://api.github.com/": () => new Response(null, { status: 204 }),
  });
  const waiting: Promise<unknown>[] = [];
  const res = uploadCommand(
    env,
    {
      type: 2,
      token: "tok",
      guild_id: "g1",
      member: { user: { id: user, username: user }, roles: [] },
      data: {
        name: "upload",
        options: [...Object.keys(files).map((name, n) => ({ name, type: 11, value: `a${n}` })), ...options.map((o) => ({ ...o, type: 3 }))],
        resolved: { attachments } as never,
      },
    },
    (p) => waiting.push(p),
  );
  const first = await res.json<{ type: number; data: { content?: string } }>();
  // The upload's own rebuild request joins the queue while the reply is worked out.
  for (let done = 0; done < waiting.length; done = waiting.length) await Promise.allSettled(waiting.slice(done));
  const reply = calls.find((c) => c.method === "PATCH");
  return { first, final: reply ? (JSON.parse(reply.body).content as string) : undefined };
}

it("/upload takes a report under the member's linked GitHub account, by the site's rules", async () => {
  expect((await upload("nobody", { report: { body: fresh(sample) } })).final).toContain("isn't linked yet");

  await addUser({ discord_id: "tester", github_id: 4242, github_login: "tester-gh" });
  const report = fresh(sample);
  const { first, final } = await upload("tester", { report: { body: report } });
  expect(first.type).toBe(5);
  expect(final).toContain("Thanks! Uploaded as **tester-gh**");
  expect(final).toContain(`/compatibility?q=${sample.game.titleId}`);
  expect(await env.SITE_DB!.prepare("SELECT github_id FROM uploads WHERE run_id = ?").bind(report.run.id).first("github_id")).toBe(4242);
  expect(await env.SITE_DB!.prepare("SELECT login FROM accounts WHERE github_id = 4242").first("login")).toBe("tester-gh");

  // The same run twice is refused, as on the site.
  expect((await upload("tester", { report: { body: report } })).final).toBe("Not uploaded: This run was already uploaded.");
  // A report without a title ID asks for the game.
  expect((await upload("tester", { report: { body: fresh(noTitle) } })).final).toContain("with **game** set to its title ID");

  // A blocked account can't upload from Discord either.
  await env.SITE_DB!.prepare("UPDATE accounts SET blocked = 1 WHERE github_id = 4242").run();
  expect((await upload("tester", { report: { body: fresh(sample) } })).final).toBe("Not uploaded: This account can't upload reports.");
});

it("/upload refuses oversized files at once, and only reads files from Discord's own servers", async () => {
  await addUser({ discord_id: "sizes", github_id: 5151, github_login: "sizes-gh" });
  expect((await upload("sizes", { report: { body: {}, size: 70_000 } })).first.data.content).toBe("A run report is at most 64 KB.");
  expect((await upload("sizes", { report: { body: fresh(sample), url: "https://evil.example/report.json" } })).final).toContain("Discord didn't hand over the files");
});
