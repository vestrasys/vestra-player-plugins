/** The outside world of the tests: iptv-org's files, the channels' servers, the player opening an address. No network. */
import assert from "node:assert/strict";
import { HostError, startPlugin, TestHost } from "@vestra-player/sdk/testing";
import { BACKGROUND } from "../checks.ts";
import type { Client, Reply } from "../http.ts";
import activate from "../main.ts";
import { PANEL } from "../panel.ts";
import { TUNING } from "../tuner.ts";

export const directory = new URL("..", import.meta.url);

/** The plugin's waits, short enough for tests. */
export function quick() {
  Object.assign(PANEL, { search: 5, echo: 30, logos: 5 });
  Object.assign(BACKGROUND, { settle: 10 });
  Object.assign(TUNING, { stagger: 40, tick: 10, proof: 1, lasting: 3, slack: 4000 });
  patience(20_000);
}
/** How long the plugin waits for a stream that does not come: long, so that a busy machine is no stall. */
export const patience = (ms: number) => void Object.assign(TUNING, { open: ms, doubtful: ms, begin: ms, stall: ms, freeze: ms });

// ---------------------------------------------------------------- iptv-org's files

type Fields = Record<string, unknown>;
export const channel = (id: string, name: string, more: Fields = {}) => ({
  id,
  name,
  alt_names: [],
  network: null,
  owners: [],
  country: id.split(".")[1]!.toUpperCase(),
  categories: [],
  is_nsfw: false,
  launched: null,
  closed: null,
  replaced_by: null,
  website: null,
  ...more,
});
export const stream = (id: string | null, url: string, more: Fields = {}) => ({
  channel: id,
  feed: null,
  title: "",
  url,
  quality: null,
  labels: [],
  user_agent: null,
  referrer: null,
  ...more,
});
export const logo = (id: string, url: string, more: Fields = {}) => ({
  channel: id,
  feed: null,
  in_use: true,
  tags: [],
  width: 100,
  height: 60,
  format: "PNG",
  url,
  ...more,
});

export type Data = Record<"streams" | "channels" | "logos" | "feeds" | "blocklist", Fields[]>;
export function sample(): Data {
  return {
    channels: [
      channel("Alpha.de", "Alpha Nachrichten", { categories: ["news"], alt_names: ["Erste Meldung"] }),
      channel("Beta.fr", "Béta Télé", { categories: ["kids", "news"] }),
      channel("Twin.uk", "Twin", { categories: ["sports"] }),
      channel("Twin.us", "Twin"),
      channel("Zulu.de", "Zulu"),
    ],
    streams: [
      stream("Alpha.de", "https://a.example/1.m3u8", { quality: "1080p" }),
      stream("Alpha.de", "https://a.example/2.m3u8", { quality: "720p", user_agent: "TV/1", referrer: "https://a.example/" }),
      stream("Alpha.de", "https://a.example/3.m3u8", { quality: "480p" }),
      stream("Beta.fr", "https://b.example/1.m3u8", { quality: "720p" }),
      stream("Twin.uk", "https://t.example/uk.m3u8"),
      stream("Twin.us", "https://t.example/us.m3u8"),
      stream("Zulu.de", "https://z.example/1.m3u8"),
      stream(null, "https://loose.example/1.m3u8", { title: "Loose TV", quality: "576p" }),
      stream(null, "https://loose.example/2.m3u8", { title: "LOOSE  tv" }),
    ],
    logos: [logo("Alpha.de", "https://logo.example/alpha.png")],
    feeds: [],
    blocklist: [{ channel: "Blocked.de", reason: "dmca", ref: "" }],
  };
}

// ---------------------------------------------------------------- the network

/** What a server says: a status, a body, an error's code, a redirect, or nothing at all. */
export type Answer = number | string | Buffer | { code: string; rawPacket?: Buffer } | { location: string } | "hang" | (() => Answer);

/** The start of an MPEG transport stream. */
export const VIDEO = Buffer.alloc(400, 0xff);
VIDEO[0] = VIDEO[188] = VIDEO[376] = 0x47;
export const playlist = (piece: string, more = "") => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${more}#EXTINF:6,\n${piece}\n`;

export class Net {
  data = sample();
  /** Bodies instead of `data` for a file, or a failure. */
  files = new Map<string, string | number | Error>();
  downloads: string[] = [];
  servers = new Map<string, Answer>();
  requests: { url: string; headers: Record<string, string> }[] = [];
  open = 0;
  most = 0;
  offline = false;
  /** A hotel's network before the login: `http:` is redirected to its page, `https:` fails on the certificate. */
  portal = false;
  static readonly LOGIN = "https://portal.hotel.example/login";

  /** `url` is a channel that plays. */
  works(url: string) {
    this.servers.set(url, playlist("piece.ts"));
    this.servers.set(new URL("piece.ts", url).href, VIDEO);
  }

  fetch = async (url: string) => {
    const name = url.split("/").at(-1)!.replace(".json", "") as keyof Data;
    this.downloads.push(name);
    if (this.offline) throw new TypeError("fetch failed");
    const file = this.files.get(name) ?? JSON.stringify(this.data[name]);
    if (file instanceof Error) throw file;
    return typeof file === "number" ? new Response(null, { status: file }) : new Response(file);
  };

  client = (): Client => ({
    get: async (asked, { headers, signal }): Promise<Reply> => {
      let url = asked;
      signal.throwIfAborted();
      this.requests.push({ url, headers });
      this.most = Math.max(this.most, ++this.open);
      try {
        // An answer takes a moment, as everywhere.
        await new Promise((resolve) => setTimeout(resolve, 2));
        signal.throwIfAborted();
        if (this.offline) throw Object.assign(new Error("offline"), { code: "ENOTFOUND" });
        const look = (): Answer => {
          if (this.portal && url.startsWith("http:")) return { location: Net.LOGIN };
          if (this.portal) return url === Net.LOGIN ? "<!DOCTYPE html><html>Log in" : { code: "ERR_TLS_CERT_ALTNAME_INVALID" };
          return this.servers.get(url) ?? (url.includes("/api/blocklist.json") ? "[" : 404);
        };
        let answer = look();
        while (typeof answer === "function" || (typeof answer === "object" && "location" in answer)) {
          if (typeof answer === "function") answer = answer();
          else {
            // As http.ts does: the reply names the address that answered in the end.
            url = new URL(answer.location, url).href;
            answer = look();
          }
        }
        if (answer === "hang")
          return await new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        if (typeof answer === "object" && "code" in answer) throw Object.assign(new Error(answer.code), answer);
        const status = typeof answer === "number" ? answer : 200;
        return { status, type: "", url, body: typeof answer === "number" ? Buffer.alloc(0) : Buffer.from(answer) };
      } finally {
        this.open--;
      }
    },
    close: () => {},
  });
}

// ---------------------------------------------------------------- the player

/**
 * TestHost does not simulate web resolvers. This adds what the player does
 * when an address of the plugin's host is opened: it asks the resolver,
 * loads what it answers and plays it, or fails with its words.
 */
export class Player {
  readonly host: TestHost;
  /** What the resolver answered, in order. */
  given: { title?: string; url: string; headers?: Record<string, string> }[] = [];
  /** Addresses the player cannot load although they answered. */
  broken = new Set<string>();
  /** Addresses that load and never show anything. */
  frozen = new Set<string>();
  /** The run is over: nothing answers any more. */
  gone = false;
  #next = 1000;
  #operations = new Map<number, Record<string, unknown>>();

  constructor(host: TestHost) {
    this.host = host;
    host.handle("source.submit", (params) => {
      const { intent, operationId } = params as { intent: Record<string, any>; operationId: number };
      assert.equal(intent.kind, "open", "the plugin only opens addresses");
      const { stamp } = host.source;
      const wanted = intent.expected;
      if (wanted && (wanted.generation !== stamp.generation || wanted.intentVersion !== stamp.intentVersion))
        throw new HostError("stale", "stale");
      const ticket = this.#start(String(intent.source), (error) =>
        this.#operations.set(operationId, error === null ? { status: "completed", ticket } : { status: "failed", ticket, error }),
      );
      const pending = { status: "pending", ticket };
      if (!this.#operations.has(operationId)) this.#operations.set(operationId, pending);
      return pending as never;
    });
    host.handle("source.operation", (params) => this.#operations.get(Number((params as Record<string, unknown>).operationId)) as never);
  }

  /** The user (or the playlist) opens `address`; resolves with the resolver's failure or `null`. */
  open(address: string): Promise<string | null> {
    return new Promise((resolve) => this.#start(address, resolve));
  }

  #start(address: string, done: (error: string | null) => void) {
    const { host } = this;
    for (const request of this.#asked) host.emit("source.resolveCancel", { requestId: request, resolverId: "channel" });
    this.#asked.clear();
    host.openElsewhere(address, "loading");
    const { stamp } = host.source;
    void this.#ask(address, stamp.generation).then(done);
    return { stamp: { ...stamp }, cycle: host.source.cycle };
  }

  readonly #asked = new Set<number>();

  async #ask(url: string, generation: number): Promise<string | null> {
    const { host } = this;
    const requestId = ++this.#next;
    this.#asked.add(requestId);
    host.emit("source.resolveRequest", { requestId, resolverId: "channel", url });
    let reply: Record<string, any> | undefined;
    while (!(reply = host.sent("sourceResolvers.respond").find((call) => call.requestId === requestId))) {
      if (this.gone || host.source.stamp.generation !== generation) return "resolution cancelled";
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    this.#asked.delete(requestId);
    if (host.source.stamp.generation !== generation) return "resolution cancelled";
    if (!reply.result) {
      const error = typeof reply.error === "string" ? reply.error : host.translate(reply.error);
      host.setSource({ phase: "error", terminalReason: { failed: error } });
      return error;
    }
    const { title, primary } = reply.result;
    this.given.push({ title, ...primary });
    if (this.broken.has(primary.url)) host.setSource({ phase: "error", terminalReason: { failed: "cannot load" } });
    else host.setSource({ phase: "ready", position: this.frozen.has(primary.url) ? null : 0 });
    return null;
  }

  /** Playback goes on for `seconds`. */
  plays(seconds: number) {
    const from = this.host.source.position ?? 0;
    for (let at = 0.5; at <= seconds; at += 0.5) this.host.setSource({ position: from + at });
  }
}

// ---------------------------------------------------------------- one run of the plugin

type Options = {
  net?: Net;
  host?: TestHost;
  locale?: "en" | "zh-Hans" | "de";
  dataDirectory?: string;
  sessionStorage?: TestHost["sessionStorage"];
  clock?: { ahead: number };
  /** Another tab is in front. */
  hidden?: boolean;
};

export async function start(options: Options = {}) {
  const net = options.net ?? new Net();
  const host = options.host ?? new TestHost();
  const clock = options.clock ?? { ahead: 0 };
  if (options.hidden) host.mountOther("sidebar", "vestra.playlist", { title: "Playlist" });
  const player = new Player(host);
  const started = await startPlugin(
    (plugin) =>
      activate(plugin, { fetch: net.fetch, client: net.client, now: () => Date.now() + clock.ahead, minimum: 1 }),
    {
      directory,
      host,
      locale: options.locale ?? "en",
      dataDirectory: options.dataDirectory,
      sessionStorage: options.sessionStorage,
    },
  );
  const stop = async () => {
    await started.stop();
    player.gone = true;
  };
  return { ...started, stop, net, player, clock };
}

export type RowValue = { key: string; name: string; letter: string; detail: string; favourite: boolean; failed: boolean };
export const rows = (host: TestHost) => (host.mounted().props.rows ?? []) as unknown as RowValue[];
export const keys = (host: TestHost) => rows(host).map(({ key }) => key);
export const row = (host: TestHost, key: string) => rows(host).find((each) => each.key === key);
export const prop = (host: TestHost, name: string) => host.mounted().props[name];

export async function eventually(host: TestHost, assertion: () => unknown, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    await host.settle();
    try {
      return assertion();
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The list shows. */
export const listed = (host: TestHost) => eventually(host, () => assert.ok(rows(host).length > 0, "the list shows"));
/** The rows are in view, as the sidebar reports it. */
export const view = (host: TestHost, first = 0, count = 20, y = 0) => host.mounted().emit("viewed", first, count, y);
