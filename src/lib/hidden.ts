/**
 * Games the site doesn't show at all, by title ID: no page, no place on the lists, the bot's commands or the feeds, no
 * art or screenshots copied, and no uploads taken for them. Reports about them stay where they were posted; the site
 * just leaves them out. A game is hidden when any of its title IDs is here.
 *
 * The bot's automod still knows their names (see bot-data.ts), so asking where to download one is still caught.
 */
export const HIDDEN_TITLE_IDS: ReadonlySet<string> = new Set([
  // Grand Theft Auto VI and related entries.
  "PPSA38500",
  "PPSA01547",
  "PPSA29660",
  "PPSA01721",
]);

/** Whether a game with these title IDs is hidden. */
export const isHidden = (titleIds: readonly string[]): boolean => titleIds.some((id) => HIDDEN_TITLE_IDS.has(id.toUpperCase()));
