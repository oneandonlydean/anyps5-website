import { getGames } from "../../lib/data";

/**
 * When each game's page last changed (its newest report, upload or correction), by slug. The sitemap reads it from the
 * build (astro.config.mjs) to give search engines each page's date.
 */
export async function GET() {
  const games = await getGames();
  return new Response(JSON.stringify(Object.fromEntries(games.filter((g) => g.updated).map((g) => [g.slug, g.updated]))), {
    headers: { "Content-Type": "application/json" },
  });
}
