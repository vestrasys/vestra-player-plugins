import { type Channel, fold } from "./data.ts";
import type { Health } from "./health.ts";

/** In the place of a category: only the favourites. No category of iptv-org is spelled so. */
export const FAVOURITES = "*favourites";

export interface Filter {
  /** The search box's text. */
  query: string;
  /** A country code or category id (or `FAVOURITES`), "" for all. */
  country: string;
  category: string;
}

/** The search box's words, ready for comparing with many names. */
interface Query {
  words: readonly string[];
  /** Each word, and all of them as one, with any spaces and punctuation of a name between their letters. */
  loose: readonly (RegExp | null)[];
  joined: RegExp | null;
}

/**
 * `text` as a pattern that finds it in a name also when the name has spaces
 * or punctuation in it or the text has: "aljazeera" and "al-jazeera" both find
 * "al jazeera". It begins where a word of the name does, so that "cn" does not
 * find "music now".
 */
function loosely(text: string): RegExp | null {
  const letters = Array.from(text.replace(/[^\p{L}\p{N}\p{M}]+/gu, ""));
  if (letters.length < 2) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${letters.join("[^\\p{L}\\p{N}\\p{M}\\n]*")}`, "u");
}

function read(query: string): Query {
  const words = fold(query).split(" ").filter(Boolean);
  return { words, loose: words.map(loosely), joined: words.length > 1 ? loosely(words.join("")) : null };
}

/** How well a channel fits the query: 0 its name begins with it, 1 its name has it, 2 another name has it, -1 not. */
function fit(find: string, { words, loose, joined }: Query): number {
  if (!words.length) return 0;
  const first = words[0]!;
  if (!words.every((word) => find.includes(word))) {
    const has = (text: string) =>
      words.every((word, index) => text.includes(word) || loose[index]?.test(text)) || !!joined?.test(text);
    if (!has(find)) return -1;
    const end = find.indexOf("\n");
    const name = end < 0 ? find : find.slice(0, end);
    if (!has(name)) return 2;
    return find.startsWith(first) || [joined, loose[0]].some((pattern) => pattern?.exec(name)?.index === 0) ? 0 : 1;
  }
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
  const wanted = read(query);
  // 0 favourites, then for each fit: played, others, failed.
  const groups: Channel[][] = Array.from({ length: 10 }, () => []);
  for (const channel of channels) {
    if (country && channel.country !== country) continue;
    if (category && !(category === FAVOURITES ? favourites.has(channel.key) : channel.categories.includes(category)))
      continue;
    const fits = fit(channel.find, wanted);
    if (fits < 0) continue;
    if (favourites.has(channel.key)) groups[0]!.push(channel);
    else groups[1 + fits * 3 + (health.proven(channel) ? 0 : health.sunk(channel) ? 2 : 1)]!.push(channel);
  }
  return groups.flat();
}
