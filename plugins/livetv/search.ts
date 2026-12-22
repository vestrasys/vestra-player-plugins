import { type Channel, fold } from "./data.ts";
import type { Health } from "./health.ts";

export interface Filter {
  /** The search box's text. */
  query: string;
  /** A country code or category id, "" for all. */
  country: string;
  category: string;
}

/** How well a channel fits the words: 0 its name begins with them, 1 its name has them, 2 another name has them, -1 not. */
function fit(find: string, words: readonly string[]): number {
  if (!words.length) return 0;
  for (const word of words) if (!find.includes(word)) return -1;
  const first = words[0]!;
  if (find.startsWith(first)) return 0;
  const end = find.indexOf("\n");
  const name = end < 0 ? find : find.slice(0, end);
  return words.every((word) => name.includes(word)) ? 1 : 2;
}

/**
 * The channels to list, in order: favourites; then by how well they fit the
 * search, and among equals those that played here first and those that failed
 * repeatedly last. Within each group the data's order (by name) stays, so
 * the whole list is one pass and no sorting.
 */
export function select(
  channels: readonly Channel[],
  { query, country, category }: Filter,
  favourites: ReadonlySet<string>,
  health: Health,
): Channel[] {
  const words = fold(query).split(" ").filter(Boolean);
  // 0 favourites, then for each fit: played, others, failed.
  const groups: Channel[][] = Array.from({ length: 10 }, () => []);
  for (const channel of channels) {
    if (country && channel.country !== country) continue;
    if (category && !channel.categories.includes(category)) continue;
    const fits = fit(channel.find, words);
    if (fits < 0) continue;
    if (favourites.has(channel.key)) groups[0]!.push(channel);
    else groups[1 + fits * 3 + (health.proven(channel) ? 0 : health.sunk(channel) ? 2 : 1)]!.push(channel);
  }
  return groups.flat();
}
