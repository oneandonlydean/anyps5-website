import type { APIRoute } from "astro";
import { runCards } from "../../../../lib/bot-data";
import { runImage } from "../../../../lib/og";

/**
 * The picture on each recent stage change's announcement in Discord: the game, the stage it reached, who ran it and
 * the run's figures (see runCards in bot-data.ts). Drawn only for the last two weeks of changes; the cache keeps a
 * rebuild to the ones that changed.
 */
export async function getStaticPaths() {
  const cards = await runCards();
  return [...cards.keys()].map((path) => ({ params: { card: path.replace(/^\/bot\/cards\/runs\/|\.jpg$/g, "") } }));
}

export const GET: APIRoute = async ({ params }) => {
  const card = (await runCards()).get(`/bot/cards/runs/${params.card}.jpg`)!;
  return runImage(card);
};
