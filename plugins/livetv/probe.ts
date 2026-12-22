import { headersOf, type Source } from "./data.ts";
import type { Client, Reply } from "./http.ts";

/**
 * What a check says of a source. `ok`: its first piece of video arrived.
 * `dead`: the player cannot play it now. `unsure`: the check cannot tell
 * (too slow, a certificate only the player accepts, an unknown form); the
 * player may still play it.
 */
export interface Verdict {
  state: "ok" | "dead" | "unsure";
  /** For the log and the tests. */
  why: string;
  /** What it counts as in the memory of failures: 0 not at all, 2 leaves no doubt. */
  weight: 0 | 1 | 2;
  /** It ends (a recording served as a channel): its end is no failure. */
  ends?: boolean;
}

const ok = (why: string, ends = false): Verdict => ({ state: "ok", why, weight: 0, ends });
const dead = (why: string, weight: 1 | 2): Verdict => ({ state: "dead", why, weight });
const unsure = (why: string, weight: 0 | 1 = 0): Verdict => ({ state: "unsure", why, weight });

/** Playlists are small; a stream that never ends is recognised by its first bytes. */
const PLAYLIST_BYTES = 1 << 20;
const PIECE_BYTES = 2048;

// ---------------------------------------------------------------- what the bytes are

const BOXES = new Set(["ftyp", "styp", "moof", "moov", "sidx", "emsg", "prft", "mdat", "free", "skip", "uuid"]);

/** The start of an audio or video file or stream the player knows. */
export function isMedia(body: Buffer): boolean {
  if (body.length < 8) return false;
  if (BOXES.has(body.toString("latin1", 4, 8))) return true;
  const start = body.toString("latin1", 0, 4);
  if (start.startsWith("ID3") || start.startsWith("FLV") || start === "OggS" || start === "WEBV") return true;
  const word = body.readUInt32BE(0);
  // Matroska, MPEG program stream; MPEG audio and AAC frames.
  if (word === 0x1a45dfa3 || word === 0x1ba || word === 0x1b3 || word >>> 21 === 0x7ff) return true;
  // MPEG transport stream: a sync byte every 188 bytes, perhaps after a few others.
  for (let at = 0; at < 188 && at < body.length; at++)
    if (body[at] === 0x47 && (at + 188 < body.length ? body[at + 188] === 0x47 : at === 0)) return true;
  return false;
}

const isText = (body: Buffer) => !body.subarray(0, 256).includes(0) && body[0] !== 0x47;
const isHtml = (body: Buffer) => /^\s*<(!doctype html|html|head|body)/i.test(body.toString("latin1", 0, 256));

// ---------------------------------------------------------------- HLS playlists

export interface Playlist {
  /** A master playlist's variants, the best picture first (the one the player takes). */
  variants: string[];
  /** The piece the player starts with, and the one after it. */
  pieces: { url: string; encrypted: boolean; part: boolean }[];
  /** A protection the player has no key for. */
  protected: boolean;
  /** The list is complete: a recording, not a live stream. */
  ends: boolean;
}

const attribute = (line: string, name: string) =>
  new RegExp(`[:,]\\s*${name}=("([^"]*)"|[^,]*)`).exec(line)?.slice(1).findLast((value) => value !== undefined) ?? "";

export function readPlaylist(text: string, base: string): Playlist {
  const variants: { url: string; bandwidth: number }[] = [];
  const pieces: Playlist["pieces"] = [];
  let bandwidth: number | null = null;
  let encrypted = false;
  let part = false;
  let keys = false;
  let usable = true;
  let ends = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-STREAM-INF")) bandwidth = Number(attribute(line, "BANDWIDTH")) || 0;
      else if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-SESSION-KEY")) {
        // Lines in a row offer several keys for the same pieces; one the player can use is enough.
        if (!keys) usable = false;
        keys = true;
        encrypted = attribute(line, "METHOD") !== "NONE";
        usable ||= !encrypted || (attribute(line, "KEYFORMAT") || "identity") === "identity";
      } else if (line.startsWith("#EXT-X-BYTERANGE")) part = true;
      else if (line.startsWith("#EXT-X-ENDLIST")) ends = true;
      continue;
    }
    let url: string;
    try {
      url = new URL(line, base).href;
    } catch {
      continue;
    }
    if (bandwidth !== null) variants.push({ url, bandwidth });
    else pieces.push({ url, encrypted, part });
    bandwidth = null;
    part = false;
    keys = false;
  }
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  // A live stream starts three pieces before its end, a recording at its beginning.
  const first = ends ? 0 : Math.max(0, pieces.length - 3);
  return {
    variants: variants.map(({ url }) => url),
    pieces: pieces.slice(first, first + 2),
    protected: !usable,
    ends,
  };
}

// ---------------------------------------------------------------- the check

/** Errors of a certificate or an old TLS version: the player does not check certificates, so it may play the stream. */
const TLS = /CERT|SELF_SIGNED|UNABLE_TO_|EPROTO|ERR_SSL|ERR_TLS/;

function refused(reply: Reply, what: string): Verdict | null {
  if (reply.status >= 200 && reply.status < 300) return null;
  // 5xx, "too many requests" and "timeout" may pass; the others are the server's word.
  const passing = reply.status >= 500 || reply.status === 429 || reply.status === 408;
  return dead(`${what}: HTTP ${reply.status}`, passing ? 1 : 2);
}

/**
 * Ask `source` for its playlist and for the first piece of video the player
 * would load: an answer to the playlist alone says little (128 of 150
 * sampled playlists answered, about 100 played). At most about six small
 * requests, one after the other; it never throws except when `signal` aborts.
 */
export async function probe(source: Source, client: Client, signal: AbortSignal, ms = 8000): Promise<Verdict> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  const headers = headersOf(source);
  const get = (url: string, bytes: number, enough?: (body: Buffer) => boolean) =>
    client.get(url, { headers, signal: limit, limit: bytes, enough });
  const playlistAt = (url: string) => get(url, PLAYLIST_BYTES, (body) => body.length >= 8 && !isText(body));

  async function piece({ url, encrypted, part }: Playlist["pieces"][number]): Promise<Verdict> {
    const reply = await get(url, PIECE_BYTES);
    const no = refused(reply, "video");
    if (no) return no;
    if (!reply.body.length) return dead("video: empty", 1);
    if (isHtml(reply.body)) return dead("video: a web page", 2);
    if (encrypted) return ok("encrypted video");
    if (part || isMedia(reply.body)) return ok("video");
    return unsure("video: unknown bytes");
  }

  async function media(reply: Reply): Promise<Verdict> {
    const no = refused(reply, "playlist");
    if (no) return no;
    const list = readPlaylist(reply.body.toString("utf8"), reply.url);
    if (list.protected) return dead("protected", 2);
    if (!list.pieces.length) return dead("playlist: no video", 1);
    let verdict!: Verdict;
    for (const next of list.pieces) {
      verdict = await piece(next);
      // The piece may just have left the live window: the one after it decides.
      if (verdict.state !== "dead") break;
    }
    return verdict.state === "ok" ? ok(verdict.why, list.ends) : verdict;
  }

  try {
    const reply = await playlistAt(source.url);
    const no = refused(reply, "address");
    if (no) return no;
    const { body } = reply;
    if (!body.length) return dead("address: empty", 1);
    if (isMedia(body)) return ok("a plain stream");
    if (isHtml(body)) return dead("address: a web page", 2);
    const text = body.toString("utf8").replace(/^\ufeff/, "").trimStart();
    if (text.startsWith("#EXTM3U")) {
      const list = readPlaylist(text, reply.url);
      if (list.protected && !list.pieces.length) return dead("protected", 2);
      if (!list.variants.length) return await media(reply);
      // The best picture, then the next one: the player leaves out a variant that does not answer.
      let verdict!: Verdict;
      for (const variant of list.variants.slice(0, 2)) {
        verdict = await media(await playlistAt(variant));
        if (verdict.state !== "dead") break;
      }
      return verdict;
    }
    if (/<MPD[\s>]/.test(text))
      return /<ContentProtection[\s/>]/.test(text) ? dead("protected", 2) : ok("DASH", !/type="dynamic"/.test(text));
    return unsure("an unknown form");
  } catch (error) {
    signal.throwIfAborted();
    const code = String((error as { code?: unknown }).code ?? "");
    if (limit.aborted) return unsure("no answer in time", 1);
    if (code === "EPRIVATE") return dead("not a public server", 2);
    if (TLS.test(code)) return unsure(code);
    // Not HTTP as Node reads it: the player is more lenient.
    if (code.startsWith("HPE_")) return unsure(code);
    return dead(code || (error as Error).message, 1);
  }
}
