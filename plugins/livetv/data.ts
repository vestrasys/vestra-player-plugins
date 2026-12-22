import { BlockList, isIP } from "node:net";

/** One stream of a channel, as it is tried: the best first (`buildChannels` sorts them). */
export interface Source {
  readonly url: string;
  /** "1080p", "576i"… or "" when the data names none. */
  readonly quality: string;
  /** The `User-Agent` and `Referer` the server asks for. */
  readonly agent: string | null;
  readonly referrer: string | null;
}

export interface Channel {
  /** iptv-org's channel id ("BBCNews.uk"), or `t:<title>` for streams no channel is known of. */
  readonly key: string;
  readonly name: string;
  /** iptv-org's country code ("DE", "UK"), "" when unknown. */
  readonly country: string;
  /** iptv-org's category ids ("news"). */
  readonly categories: readonly string[];
  /** An `https:` PNG or JPEG, or "". */
  readonly logo: string;
  /** What the search looks in: the name, then the other names, folded (`fold`), one per line. */
  readonly find: string;
  readonly sources: readonly Source[];
}

/** The host whose channel pages are the channels' addresses, and the one the data comes from. */
export const SITE = "iptv-org.github.io";
/** Sent when the data names no `User-Agent`: some servers refuse a player's own. */
export const DEFAULT_AGENT = "Mozilla/5.0";

// ---------------------------------------------------------------- untrusted values

/** Text of the data on one line: no control or direction characters, spaces collapsed, at most `max` characters. */
export function cleanText(value: unknown, max = 120): string {
  if (typeof value !== "string") return "";
  const text = value
    .slice(0, max * 8)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    // The joiners (U+200C, U+200D) belong to Persian, Hindi and emoji; the rest is invisible or turns text around.
    .replace(/(?![\u200c\u200d])[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, max).join("").trim();
}

/** `text` for comparing and searching: no case, no accents. */
export const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{Mn}+/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * Addresses that are never a public server. 198.18.0.0/15 is left out on
 * purpose: common VPN and proxy programs answer every name with an address
 * of that range, and nothing else uses it.
 */
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 96],
  ["64:ff9b:1::", 48],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(net, bits, "ipv6");

/** The IPv4 address an IPv6 one stands for (mapped, NAT64, 6to4), or `null`. */
function embedded(address: string): string | null {
  // The URL parser writes every spelling the same way: hexadecimal groups, one "::".
  const text = new URL(`http://[${address.split("%")[0]}]/`).hostname.slice(1, -1);
  const [head = "", tail] = text.split("::");
  const groups = (part: string) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const [before, after] = [groups(head), groups(tail ?? "")];
  const all = [...before, ...Array(8 - before.length - after.length).fill(0), ...after] as number[];
  const dotted = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255].join(".");
  const start = all.slice(0, 6).join(":");
  if (start === `0:0:0:0:0:${0xffff}` || start === `${0x64}:${0xff9b}:0:0:0:0`) return dotted(all[6]!, all[7]!);
  return all[0] === 0x2002 ? dotted(all[1]!, all[2]!) : null;
}

/** An IP address of the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  if (family === 4) return !blocked.check(address, "ipv4");
  const inner = embedded(address);
  return inner ? !blocked.check(inner, "ipv4") : !blocked.check(address, "ipv6");
}

/** Names that only a local network answers. */
const LOCAL_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|arpa)$/;

/** `value` as a normalized `http:` or `https:` address of a public server, or `null`. */
export function publicUrl(value: unknown, max = 4096): string | null {
  if (typeof value !== "string" || value.length > max || /[\p{Cc}\s]/u.test(value.trim())) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return isPublicAddress(host) ? url.href : null;
  return host.includes(".") && !LOCAL_NAME.test(host) ? url.href : null;
}

/** A header value that is safe to send, or `null`. */
export function cleanHeader(value: unknown, max = 512): string | null {
  if (typeof value !== "string") return null;
  // A few entries carry the playlist line the value was copied from.
  const text = value.replace(/^#EXTVLCOPT:http-(user-agent|referrer)=/i, "").trim();
  return text && text.length <= max && /^[\x20-\x7e]+$/.test(text) ? text : null;
}

/**
 * A DASH manifest, by its address. The player stops for good after the first
 * pieces of some of them (which play elsewhere), so the other forms go first.
 */
export const isDash = ({ url }: Pick<Source, "url">) => /\.mpd(?![a-z0-9])|format=mpd/i.test(url);

/** The headers of every request for `source`: the plugin's checks and the player send the same. */
export const headersOf = (source: Source): Record<string, string> => ({
  "User-Agent": source.agent ?? DEFAULT_AGENT,
  ...(source.referrer ? { Referer: source.referrer } : {}),
});

// ---------------------------------------------------------------- addresses

const TITLE_KEY = "t:";

/**
 * The address the player keeps for a channel (playlist, history): its page
 * on iptv-org's site, or that site's search for a stream without a channel.
 * It says nothing of the stream, so it works as long as the channel is listed.
 */
export function addressOf(channel: Pick<Channel, "key" | "name">): string {
  if (channel.key.startsWith(TITLE_KEY)) return `https://${SITE}/?q=${encodeURIComponent(channel.name)}`;
  const dot = channel.key.lastIndexOf(".");
  return `https://${SITE}/channels/${channel.key.slice(dot + 1)}/${channel.key.slice(0, dot)}`;
}

/** The channel key of an address of ours, or `null` for any other address (also of the same site). */
export function keyOf(address: string | null): string | null {
  if (!address?.startsWith(`https://${SITE}/`)) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const page = /^\/channels\/([a-z]{2,3})\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
  if (page) return `${page[2]}.${page[1]}`;
  const title = url.pathname === "/" ? url.searchParams.get("q") : null;
  return title && fold(title) ? TITLE_KEY + fold(title) : null;
}

// ---------------------------------------------------------------- the API's files into channels

/** The files of iptv-org's API this plugin reads, and the most bytes of each. */
export const FILES = {
  streams: 32 << 20,
  channels: 64 << 20,
  logos: 48 << 20,
  feeds: 64 << 20,
  blocklist: 4 << 20,
} as const;
export type FileName = keyof typeof FILES;

/** Fewer channels than this is not iptv-org's list: a changed or cut file. */
const MIN_CHANNELS = 500;
/** Sources kept per channel. */
const MAX_SOURCES = 24;

type Fields = Record<string, unknown>;
const list = (value: unknown, name: string): Fields[] => {
  if (!Array.isArray(value)) throw new Error(`${name}.json is not a list`);
  return value.filter((item): item is Fields => typeof item === "object" && item !== null && !Array.isArray(item));
};
const channelId = (value: unknown) =>
  typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9]+\.[a-z]{2,3}$/.test(value) ? value : null;
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

const YOUTUBE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com)$/;
/** Feeds that are the same programme in another quality, not another region or language. */
const SAME_PROGRAMME = /^(SD|HD|FHD|UHD|4K|HDR)$/i;

/**
 * The channels of iptv-org's data that can be offered, sorted by name:
 * without adult, closed and blocklisted channels, without YouTube and
 * non-HTTP addresses, every value checked and broken entries left out.
 * Streams without a channel are kept under their title, equal titles together.
 *
 * @param today - `YYYY-MM-DD`: a channel closed later than this is still on air.
 * @throws when the files are not the list this plugin knows.
 */
export function buildChannels(
  data: Record<FileName, unknown>,
  { today, minimum = MIN_CHANNELS }: { today: string; minimum?: number },
): Channel[] {
  const refused = new Set<unknown>();
  for (const entry of list(data.blocklist, "blocklist")) refused.add(entry.channel);
  // The blocklist never is empty; without it blocked channels would come back.
  if (!refused.size) throw new Error("blocklist.json is empty");

  const meta = new Map<string, { name: string; country: string; categories: string[]; others: string[] }>();
  for (const entry of list(data.channels, "channels")) {
    const id = channelId(entry.id);
    const name = cleanText(entry.name);
    if (!id || !name) continue;
    const categories = strings(entry.categories)
      .filter((category) => /^[a-z]{1,32}$/.test(category))
      .slice(0, 8);
    const closed = typeof entry.closed === "string" && entry.closed <= today;
    // Only an explicit `false` says a channel is not an adult one.
    if (entry.is_nsfw !== false || categories.includes("xxx") || closed || refused.has(id)) continue;
    meta.set(id, {
      name,
      country: typeof entry.country === "string" && /^[A-Z]{2}$/.test(entry.country) ? entry.country : "",
      categories,
      others: strings(entry.alt_names)
        .slice(0, 8)
        .map((other) => cleanText(other))
        .filter(Boolean),
    });
  }

  const mainFeeds = new Map<string, string>();
  for (const entry of list(data.feeds, "feeds"))
    if (entry.is_main === true && typeof entry.channel === "string" && typeof entry.id === "string")
      mainFeeds.set(entry.channel, entry.id);

  const logos = new Map<string, string>();
  for (const entry of list(data.logos, "logos")) {
    const id = channelId(entry.channel);
    if (!id || logos.has(id) || !meta.has(id) || entry.in_use === false) continue;
    // What the player can decode, and no picture larger than it accepts.
    if (entry.format !== "PNG" && entry.format !== "JPEG") continue;
    if (Number(entry.width) > 4096 || Number(entry.height) > 4096) continue;
    const url = publicUrl(entry.url, 2048);
    if (url?.startsWith("https://")) logos.set(id, url);
  }

  type Found = { source: Source; order: number[] };
  const groups = new Map<string, { title: string; found: Found[]; urls: Set<string> }>();
  for (const [index, entry] of list(data.streams, "streams").entries()) {
    const url = publicUrl(entry.url);
    if (!url || YOUTUBE.test(new URL(url).hostname)) continue;
    const id = channelId(entry.channel);
    // A stream of a channel that is left out, or that the data does not describe, is left out too.
    if (entry.channel != null && (!id || !meta.has(id))) continue;
    const title = id ? "" : cleanText(entry.title);
    if (!id && !fold(title)) continue;
    const key = id ?? TITLE_KEY + fold(title);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { title, found: [], urls: new Set() }));
    if (group.urls.has(url)) continue;
    group.urls.add(url);
    const quality = typeof entry.quality === "string" && /^\d{3,4}[pi]$/.test(entry.quality) ? entry.quality : "";
    const labels = strings(entry.labels);
    const feed = typeof entry.feed === "string" ? entry.feed : null;
    const other = id && feed && !SAME_PROGRAMME.test(feed) && mainFeeds.get(id) !== feed;
    const referrer = cleanHeader(entry.referrer, 1024);
    group.found.push({
      source: {
        url,
        quality,
        agent: cleanHeader(entry.user_agent),
        referrer: referrer && publicUrl(referrer) ? referrer : null,
      },
      // DASH last (`isDash`). The channel's main programme before a region's or a time shift's, a stream for everyone
      // before one for its own country, round the clock before now and then, then the picture.
      order: [
        isDash({ url }) ? 1 : 0,
        labels.includes("Geo-blocked") ? 1 : 0,
        other ? 1 : 0,
        labels.includes("Not 24/7") ? 1 : 0,
        -parseInt(quality || "0", 10),
        url.startsWith("https:") ? 0 : 1,
        index,
      ],
    });
  }

  const channels: Channel[] = [];
  for (const [key, { title, found }] of groups) {
    const about = meta.get(key);
    found.sort((a, b) => {
      const at = a.order.findIndex((value, i) => value !== b.order[i]);
      return at < 0 ? 0 : a.order[at]! - b.order[at]!;
    });
    const name = about?.name ?? title;
    channels.push({
      key,
      name,
      country: about?.country ?? "",
      categories: about?.categories ?? [],
      logo: logos.get(key) ?? "",
      find: [name, ...(about?.others ?? [])].map(fold).join("\n"),
      sources: found.slice(0, MAX_SOURCES).map(({ source }) => source),
    });
  }
  if (channels.length < minimum) throw new Error(`only ${channels.length} channels in the data`);
  return sortByName(channels);
}

/**
 * By name without the punctuation it begins with: names that begin with a
 * letter (Latin, then the other scripts in Unicode's own order), then those
 * that begin with a digit, then those without either.
 */
function sortByName(channels: Channel[]): Channel[] {
  const { compare } = new Intl.Collator("en", { numeric: true });
  const order = new Map(
    channels.map((channel) => {
      const name = fold(channel.name);
      const bare = name.replace(/^[^\p{L}\p{N}]+/u, "");
      return [channel, { name: bare || name, group: !bare ? 2 : /^\p{N}/u.test(bare) ? 1 : 0 }] as const;
    }),
  );
  return channels.sort((a, b) => {
    const [x, y] = [order.get(a)!, order.get(b)!];
    return x.group - y.group || compare(x.name, y.name) || compare(a.name, b.name) || compare(a.country, b.country);
  });
}

// ---------------------------------------------------------------- the stored form

const FORMAT = 3;

/** The channels as this plugin stores them (JSON, the names of fields left out). */
export function encodeChannels(channels: readonly Channel[], fetched: number): string {
  return JSON.stringify({
    format: FORMAT,
    fetched,
    channels: channels.map((c) => [
      c.key,
      c.name,
      c.country,
      c.categories,
      c.logo,
      c.find,
      c.sources.map((s) => [s.url, s.quality, s.agent ?? 0, s.referrer ?? 0]),
    ]),
  });
}

/** {@link encodeChannels} read back; `null` for a file that is not one of ours. */
export function decodeChannels(text: string): { channels: Channel[]; fetched: number } | null {
  try {
    const stored = JSON.parse(text);
    if (stored?.format !== FORMAT || !Number.isFinite(stored.fetched)) return null;
    const channels = stored.channels.map(([key, name, country, categories, logo, find, sources]: any[]): Channel => {
      if ([key, name, country, logo, find].some((value) => typeof value !== "string") || !sources.length)
        throw new Error("not a channel");
      return {
        key,
        name,
        country,
        categories: strings(categories),
        logo,
        find,
        sources: sources.map(([url, quality, agent, referrer]: any[]): Source => ({
          url: String(url),
          quality: String(quality),
          agent: agent || null,
          referrer: referrer || null,
        })),
      };
    });
    return channels.length ? { channels, fetched: stored.fetched } : null;
  } catch {
    return null;
  }
}
