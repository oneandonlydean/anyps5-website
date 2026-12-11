import type { Env } from "../bot/env";
import { json } from "./http";

const applied = async (db: D1Database) =>
  (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);

/**
 * The applied migrations, as wrangler records them: the site database's, and the bot database's where the Worker has
 * one (production). A deploy whose token can't reach the databases asks the running Worker instead, so it never ships
 * code ahead of the schema (scripts/deploy.sh).
 */
export async function schema(_req: Request, env: Env): Promise<Response> {
  return json({ migrations: await applied(env.SITE_DB!), ...(env.DB ? { bot: await applied(env.DB) } : {}) });
}
