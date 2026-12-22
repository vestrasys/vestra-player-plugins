import { type Channel, type Source, SITE } from "./data.ts";
import type { Health } from "./health.ts";
import type { Client, GetOptions } from "./http.ts";
import { isHtml, probe, type Verdict } from "./probe.ts";

/**
 * Checks sources and remembers what they say. A failure is remembered only
 * when the network is proven to have worked after it: by a server that was
 * asked over `https:` and answered itself (its certificate checked), or else
 * by one small request to the list's own host. So neither an outage nor a
 * hotel's login page, which redirects `http:` requests to itself, marks anything.
 */
export class Checks {
  readonly #health: Health;
  readonly #client: () => Client;
  readonly #now: () => number;
  /** Addresses found to be a recording in this run. */
  readonly ends = new Set<string>();
  /** `Verdict.pace` of the addresses that answered in this run. */
  readonly paces = new Map<string, number>();
  /** When a server that was asked last answered itself, not with a web page: enough to tell the user that it is not the network. */
  answered = -Infinity;
  /** When a server asked over `https:` last answered itself. */
  #online = -Infinity;
  #asking: { since: number; answer: Promise<void> } | null = null;
  readonly #notes = new Set<Promise<void>>();
  readonly #stop = new AbortController();

  constructor(options: { health: Health; client: () => Client; now: () => number }) {
    this.#health = options.health;
    this.#client = options.client;
    this.#now = options.now;
  }

  /** A client whose answers prove the network; `answered`: when its last request was, `null` if it failed. */
  #open(): Client & { answered: number | null } {
    const client = this.#client();
    const watched = {
      answered: null as number | null,
      get: async (url: string, options: GetOptions) => {
        watched.answered = null;
        const reply = await client.get(url, options);
        watched.answered = this.#now();
        // Only the server that was asked proves anything; who answers after a redirect may be a login page.
        if (new URL(reply.url).origin === new URL(url).origin) {
          const secure = url.startsWith("https:");
          if (secure) this.#online = Math.max(this.#online, watched.answered);
          if (secure || !isHtml(reply.body)) this.answered = watched.answered;
        }
        return reply;
      },
      close: () => client.close(),
    };
    return watched;
  }

  /** Whether the network worked at `at` or later. */
  async online(at: number): Promise<boolean> {
    while (this.#online < at && !this.#stop.signal.aborted) {
      if (this.#asking && this.#asking.since < at) {
        await this.#asking.answer;
        continue;
      }
      if (!this.#asking) {
        const client = this.#open();
        const answer = client
          .get(`https://${SITE}/api/blocklist.json`, {
            headers: {},
            signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(6000)]),
            limit: 1,
          })
          .then(
            () => {},
            () => {},
          )
          .finally(() => {
            client.close();
            this.#asking = null;
          });
        this.#asking = { since: this.#now(), answer };
      }
      await this.#asking.answer;
      return this.#online >= at;
    }
    return this.#online >= at;
  }

  /** The plugin stops: no further request. */
  close() {
    this.#stop.abort();
  }

  /** Remember a failure that happened at `at`, if the network worked; `noted` waits for it. */
  failed(source: Source, at: number) {
    const note = this.online(at).then((online) => {
      if (online) this.#health.failed(source);
      this.#notes.delete(note);
    });
    this.#notes.add(note);
  }

  /** The failures so far are remembered, or known to be the network's. */
  async noted() {
    await Promise.all(this.#notes);
  }

  /** {@link probe} one source; its verdict is remembered (`noted`). Throws only when `signal` aborts. */
  async check(source: Source, signal: AbortSignal): Promise<Verdict> {
    const client = this.#open();
    try {
      const verdict = await probe(source, client, signal);
      if (verdict.ends) this.ends.add(source.url);
      if (verdict.state === "ok") this.paces.set(source.url, verdict.pace ?? 0);
      if (verdict.state === "ok") {
        this.#health.succeeded(source, false);
        return verdict;
      }
      this.#health.later(source);
      // A server's own answer over https is its proof; for a failure without one it must come after it.
      if (verdict.counts) this.failed(source, client.answered ?? this.#now());
      return verdict;
    } finally {
      client.close();
    }
  }
}

/** Times of the background checks, in ms. */
export const BACKGROUND = {
  /** The rows must stay in view this long first. */
  settle: 1500,
  /** Channels checked at a time (each check is one request at a time). */
  atOnce: 2,
  /** A channel is not checked again for this long. */
  every: 12 * 3_600_000,
  /** Sources tried per check. */
  sources: 4,
};

/**
 * Checks the channels in view, a few at a time, while allowed. `look` says
 * what is in view, `stop` ends everything at once.
 */
export class Background {
  readonly #options: { checks: Checks; health: Health; now: () => number; changed: () => void };
  /** When a channel was checked in this run (also when the check could not tell). */
  readonly #checked = new Map<string, number>();
  #view: readonly Channel[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #run: AbortController | null = null;

  constructor(options: { checks: Checks; health: Health; now: () => number; changed: () => void }) {
    this.#options = options;
  }

  /** These channels are in view (again); their checks start once they stayed there for a moment. */
  look(channels: readonly Channel[]) {
    this.stop();
    this.#view = channels;
    if (channels.length) this.#timer = setTimeout(() => this.#start(), BACKGROUND.settle);
  }

  stop() {
    clearTimeout(this.#timer);
    this.#run?.abort();
    this.#run = null;
    this.#view = [];
  }

  #start() {
    const run = (this.#run = new AbortController());
    const queue = this.#view.filter((channel) => this.#due(channel));
    const work = async () => {
      for (let channel; !run.signal.aborted && (channel = queue.shift()); ) await this.#check(channel, run);
    };
    for (let i = 0; i < BACKGROUND.atOnce; i++)
      void work().catch((error) => {
        if (!run.signal.aborted) console.error("livetv: background check:", error);
      });
  }

  #due(channel: Channel) {
    const { health, now } = this.#options;
    const last = Math.max(this.#checked.get(channel.key) ?? 0, ...channel.sources.map((source) => health.seen(source)));
    return now() - last >= BACKGROUND.every;
  }

  async #check(channel: Channel, run: AbortController) {
    const { checks, health, now, changed } = this.#options;
    const at = now();
    for (const source of health.ranked(channel).slice(0, BACKGROUND.sources)) {
      const { state } = await checks.check(source, run.signal);
      if (state === "ok") break;
      const online = await checks.online(at);
      run.signal.throwIfAborted();
      if (!online) {
        // No network: nothing was learnt, and the other rows would say the same.
        run.abort();
        return;
      }
    }
    this.#checked.set(channel.key, at);
    await checks.noted();
    if (!run.signal.aborted) changed();
  }
}
