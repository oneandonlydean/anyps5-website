import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import sample from "../../tests/fixtures/run-reports/stop-unsupported-shader.json";
import noTitle from "../../tests/fixtures/run-reports/missing-metadata-gpu.json";
import { kindOf, UPLOAD_FORM, uploadCommand, uploadSubmit, WHERE_THE_FILES_ARE } from "../src/bot/upload";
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
  expect((await upload("tester", { report: { body: fresh(noTitle) } })).final).toContain("give its **title ID**");

  // A blocked account can't upload from Discord either.
  await env.SITE_DB!.prepare("UPDATE accounts SET blocked = 1 WHERE github_id = 4242").run();
  expect((await upload("tester", { report: { body: fresh(sample) } })).final).toBe("Not uploaded: This account can't upload reports.");
});

it("/upload refuses oversized files at once, and only reads files from Discord's own servers", async () => {
  await addUser({ discord_id: "sizes", github_id: 5151, github_login: "sizes-gh" });
  expect((await upload("sizes", { report: { body: {}, size: 70_000 } })).first.data.content).toBe("A run report is at most 64 KB.");
  expect((await upload("sizes", { report: { body: fresh(sample), url: "https://evil.example/report.json" } })).final).toContain("Discord didn't hand over the files");
});

/** Sends the /upload dialog back as Discord does: the files' ids in the file upload, the choice, the text fields. */
async function submit(user: string, files: { filename: string; body: unknown }[], fields: { reached?: string; game?: string; name?: string } = {}) {
  const attachments = Object.fromEntries(files.map((f, n) => [`f${n}`, { id: `f${n}`, filename: f.filename, size: JSON.stringify(f.body).length, url: `${CDN}f${n}` }]));
  const calls = mockFetch({
    [`GET ${CDN}`]: (c) => new Response(JSON.stringify(files[Number(c.url.slice(CDN.length + 1))]!.body)),
    [`PATCH ${API}/webhooks/app123/tok/messages/@original`]: () => new Response(null, { status: 204 }),
    "POST https://api.github.com/": () => new Response(null, { status: 204 }),
  });
  const waiting: Promise<unknown>[] = [];
  const label = (component: object) => ({ type: 18, component });
  const res = uploadSubmit(
    env,
    {
      type: 5,
      token: "tok",
      guild_id: "g1",
      member: { user: { id: user, username: user }, roles: [] },
      data: {
        custom_id: UPLOAD_FORM,
        components: [
          { type: 10, id: 1 },
          label({ type: 19, custom_id: "files", values: files.map((_, n) => `f${n}`) }),
          label({ type: 3, custom_id: "reached", values: [fields.reached ?? "none"] }),
          label({ type: 4, custom_id: "game", value: fields.game ?? "" }),
          label({ type: 4, custom_id: "name", value: fields.name ?? "" }),
        ],
        resolved: { attachments } as never,
      },
    } as never,
    (p) => waiting.push(p),
  );
  const first = await res.json<{ type: number; data: { content?: string } }>();
  for (let done = 0; done < waiting.length; done = waiting.length) await Promise.allSettled(waiting.slice(done));
  const reply = calls.find((c) => c.method === "PATCH");
  return { first, final: reply ? (JSON.parse(reply.body).content as string) : undefined };
}

it("/upload with no files opens a dialog: one box for the files, how far it got, and the game", async () => {
  const res = uploadCommand(env, { type: 2, token: "tok", guild_id: "g1", member: { user: { id: "u", username: "u" }, roles: [] }, data: { name: "upload", options: [] } }, () => {});
  type Field = { label: string; component: { type: number; custom_id: string; max_values?: number; required?: boolean; options?: { value: string }[] } };
  const form = await res.json<{ type: number; data: { custom_id: string; components: [{ type: number; content: string }, ...Field[]] } }>();
  expect(form.type).toBe(9);
  expect(form.data.custom_id).toBe(UPLOAD_FORM);
  // It opens with where each file is, within Discord's 4,000 characters of text and 5 components a dialog can hold.
  const [help, ...fields] = form.data.components;
  expect(help).toEqual({ type: 10, content: WHERE_THE_FILES_ARE });
  for (const name of ["anyps5-report.json", "anyps5-recipe.json", "anyps5-pad.txt", "aps5-bench-", "APS5_TRACE_BENCH=1"]) expect(help.content).toContain(name);
  expect(help.content.length).toBeLessThan(4000);
  expect(form.data.components.length).toBeLessThanOrEqual(5);
  expect(fields.map((c) => [c.label, c.component.type, c.component.custom_id])).toEqual([
    ["Files", 19, "files"],
    ["How far it got", 3, "reached"],
    ["Title ID", 4, "game"],
    ["Game name", 4, "name"],
  ]);
  expect(fields[0]!.component.max_values).toBe(4);
  // Nothing is assumed about how far it got: the choice is required, "No frames" included.
  expect(fields[1]!.component).toMatchObject({ required: true });
  expect(fields[1]!.component.options!.map((o) => o.value)).toEqual(["none", "presents", "menus", "ingame", "playable"]);
});

it("the /upload dialog sorts its files, whatever they're called, and uploads them", async () => {
  await addUser({ discord_id: "dialog", github_id: 6161, github_login: "dialog-gh" });
  const report = fresh(sample) as typeof sample & { run: { id: string } };
  const recipe = { format: "anyps5-recipe", version: 1, generated: report.generated, run: { id: report.run.id }, anyps5: { commit: report.anyps5.commit }, argv: ["anyps5"], environment: {}, configFiles: [] };
  const { first, final } = await submit("dialog", [
    { filename: "recipe-copy.json", body: recipe },
    { filename: "my run.json", body: report },
  ]);
  expect(first.type).toBe(5);
  expect(final).toContain("Thanks! Uploaded as **dialog-gh**");
  expect(await env.SITE_DB!.prepare("SELECT recipe IS NOT NULL AS kept FROM uploads WHERE run_id = ?").bind(report.run.id).first("kept")).toBe(1);

  // Two of a kind are refused, naming both.
  expect((await submit("dialog", [{ filename: "a.json", body: fresh(sample) }, { filename: "b.json", body: fresh(sample) }])).final).toBe(
    "Not uploaded: a.json and b.json both look like the run report. Attach one of each.",
  );
  // No report among them.
  expect((await submit("dialog", [{ filename: "anyps5-recipe.json", body: recipe }])).final).toContain("none of the files is a run report");
  // A report without a title ID asks for it, now in the dialog's words.
  expect((await submit("dialog", [{ filename: "anyps5-report.json", body: fresh(noTitle) }])).final).toContain("give its **title ID**");
});

it("tells the files apart as the site's drop zone does", () => {
  const json = (o: object) => new TextEncoder().encode(JSON.stringify(o));
  expect(kindOf("anyps5-pad.txt", new Uint8Array())).toBe("input");
  expect(kindOf("run.txt.gz", new Uint8Array())).toBe("input");
  expect(kindOf("aps5-bench-40f2a9c3d1b7-123.json.gz", new Uint8Array())).toBe("bench");
  expect(kindOf("renamed.json", json({ format: "anyps5-recipe" }))).toBe("recipe");
  expect(kindOf("anyps5-report.json", json({ format: "anyps5-report" }))).toBe("report");
  expect(kindOf("notes.json", new TextEncoder().encode("not json"))).toBe("report");
});
