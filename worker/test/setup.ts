import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, vi } from "vitest";

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch(["users", "oauth_state", "kv", "merges", "stickies", "guild_settings", "cases", "role_panel_roles", "role_panels", "tags", "vote_ballots", "votes"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  // Merges are announced in channel 1, as /announce sets up a server; a test that needs other channels sets its own.
  await env.DB.prepare("INSERT INTO guild_settings (guild_id, key, value, updated_at) VALUES ('g0', 'announce', ?, 0)").bind(JSON.stringify({ merges: "1" })).run();
  await applyD1Migrations(env.SITE_DB!, env.TEST_SITE_MIGRATIONS);
  await env.SITE_DB!.batch(
    ["upload_inputs", "accounts", "sessions", "login_state", "uploads", "hidden", "moderation_log", "site_kv"].map((t) => env.SITE_DB!.prepare(`DELETE FROM ${t}`)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
