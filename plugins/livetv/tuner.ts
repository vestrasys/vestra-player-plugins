import type { Plugin, PlayerState, PluginError, ResolvedMedia, StateStream, TextError, TextValue } from "@vestra-player/sdk";
import type { Checks } from "./checks.ts";
import { addressOf, type Channel, headersOf, keyOf, SITE, type Source } from "./data.ts";
import type { Health } from "./health.ts";
import type { ChannelStore } from "./store.ts";

/** Times and counts of opening a channel, in ms. */
export const TUNING = {
  /** The choice is made by then (the player would give a resolver 30 s). */
  choose: 15_000,
  /** The next source is asked too when one has not answered after this long. */
  stagger: 1500,
  /** Sources asked at the same time. */
  atOnce: 3,
  /** Sources asked for one choice. */
  sources: 8,
  /** A source that answered this recently is opened without asking again. */
  fresh: 10 * 60_000,
  /** The player must have opened the stream after this long… */
  open: 20_000,
  /** …or this long, for one the check found doubtful… */
  doubtful: 12_000,
  /** …shown its first moment after this long… */
  begin: 15_000,
  /** …and never stand still for longer than this. */
  stall: 25_000,
  /** Wait this long at most until a failure is remembered. */
  note: 1000,
  /** How often the last three are looked at. */
  tick: 1000,
  /** Playing this long (seconds of the stream) is a success. */
  proof: 3,
  /** After this long without trouble every source may be tried again. */
  settled: 60_000,
  /** At most this many changes of source on the plugin's own account in `window`; then it gives up. */
  changes: 6,
  window: 10 * 60_000,
};

/** One wish of the user to watch a channel: from its opening until something else is opened or nothing is left to try. */
interface Attempt {
  readonly channel: Channel;
  readonly address: string;
  /** Sources handed to the player or found dead since the last time one played well. */
  readonly tried: Set<string>;
  /** The source the player has. */
  source: Source | null;
  /** That source is a recording: its end is the end. */
  ends: boolean;
  /** The check could not tell whether it works. */
  doubtful: boolean;
  /** That source played: a failure after it may be a passing one, so it may be tried again itself. */
  played: boolean;
  /** The plugin is opening the address again, for the next source. */
  again: boolean;
}

type Found = { source: Source; ends: boolean; doubtful: boolean };

type Watch = {
  attempt: Attempt;
  sourceId: number | null;
  since: number;
  position: number | null;
  played: number;
  moved: number;
  ticked: number;
  proven: boolean;
  busy: boolean;
  feed: StateStream;
  timer: ReturnType<typeof setInterval>;
};

/**
 * Opens channels. A channel is opened by its address ({@link addressOf}),
 * which the resolver here turns into the source that answers; so the
 * playlist and the history can open it as well, and later. While the player
 * has a channel, its public state is watched: a source that fails, stops or
 * never starts is followed by the next one.
 */
export class Tuner {
  readonly #plugin: Plugin;
  readonly #store: ChannelStore;
  readonly #health: Health;
  readonly #checks: Checks;
  readonly #now: () => number;
  readonly #changed: () => void;
  readonly #stop = new AbortController();
  #attempt: Attempt | null = null;
  #watch: Watch | null = null;
  /** When the plugin changed the source by itself. */
  #changes: number[] = [];
  /** Why the last resolve failed, in the user's language (the player's error carries only a string). */
  #reason: TextValue | null = null;

  constructor(options: {
    plugin: Plugin;
    store: ChannelStore;
    health: Health;
    checks: Checks;
    now: () => number;
    /** What is known of a channel changed. */
    changed: () => void;
  }) {
    this.#plugin = options.plugin;
    this.#store = options.store;
    this.#health = options.health;
    this.#checks = options.checks;
    this.#now = options.now;
    this.#changed = options.changed;
    const { player, resolvers } = options.plugin;
    resolvers.add({
      id: "channel",
      schemes: ["https"],
      hosts: [SITE],
      resolve: (url, signal) => this.#resolve(url, AbortSignal.any([signal, this.#stop.signal])),
    });
    player.on("source.opening", ({ state }) => {
      if (this.#attempt && state.source !== this.#attempt.address) this.#leave();
    });
    player.on("source.ended", ({ state, reason }) => {
      const attempt = this.#attempt;
      // "replaced": what replaced it says so itself, by its opening or by asking this resolver.
      if (!attempt?.source || state.source !== attempt.address || reason === "replaced" || reason === "quit") return;
      if (reason === "error" || (reason === "natural" && !attempt.ends)) void this.#lost(attempt, state.sourceId);
      else this.#leave();
    });
    options.plugin.onDispose(() => {
      this.#stop.abort();
      this.#leave();
    });
  }

  /** The user picked `channel`. */
  play(channel: Channel): Promise<void> {
    return this.#open(addressOf(channel));
  }

  /** Open `address`; says why when no source of it can be played, and nothing when the user did something else. */
  async #open(address: string, ifCurrent?: PlayerState) {
    this.#reason = null;
    try {
      await this.#plugin.player.open(address, ifCurrent ? { ifCurrent } : {});
    } catch (error) {
      const { code, message } = error as PluginError;
      if (code === "replaced" || code === "aborted" || code === "stale" || code === "disabled") return;
      // A close while the channel was looked for comes as a failure of the resolver without a reason of ours.
      if (code === "backend" && !this.#reason) return;
      this.#say(this.#reason ?? message);
    }
  }

  #say(value: TextValue) {
    // i18n-ignore: already a translated Text (or the player's own words)
    void this.#plugin.osd.show(value).catch(() => {});
  }

  // -------------------------------------------------------------- choosing a source

  async #resolve(url: string, signal: AbortSignal): Promise<ResolvedMedia> {
    const key = keyOf(url);
    // Another address of the same site (its playlists): the player opens it as if this plugin were not there.
    if (!key) return { kind: "media", originalUrl: url, primary: { url } };
    try {
      return await this.#choose(key, url, signal);
    } catch (error) {
      if (!signal.aborted) this.#reason = (error as Partial<TextError>).text ?? null;
      throw error;
    }
  }

  async #choose(key: string, url: string, signal: AbortSignal): Promise<ResolvedMedia> {
    const { error: fail } = this.#plugin.i18n;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(TUNING.choose)]);
    await this.#store.load();
    if (!this.#store.channels.length)
      await Promise.race([this.#store.refresh(), aborted(deadline)]).catch((error) => {
        console.error(`livetv: the channel list: ${(error as Error).message}`);
      });
    signal.throwIfAborted();
    if (!this.#store.channels.length) throw fail("The channel list could not be loaded.");
    const channel = this.#store.get(key);
    if (!channel) {
      this.#renew();
      throw fail("This channel is no longer in the list.");
    }

    const last = this.#attempt;
    this.#unwatch();
    const attempt: Attempt =
      last?.again && last.address === url
        ? last
        : { channel, address: url, tried: new Set(), source: null, ends: false, doubtful: false, played: false, again: false };
    this.#attempt = attempt;
    attempt.again = false;
    attempt.source = null;
    attempt.played = false;

    const began = this.#now();
    const found = await this.#ask(attempt, deadline);
    signal.throwIfAborted();
    if (!found) {
      if (this.#attempt === attempt) this.#attempt = null;
      this.#renew();
      throw this.#checks.answered >= began || (await this.#checks.online(began))
        ? fail("No source of this channel works right now.")
        : fail("No network connection.");
    }
    attempt.source = found.source;
    attempt.ends = found.ends;
    attempt.doubtful = found.doubtful;
    attempt.tried.add(found.source.url);
    if (this.#attempt === attempt) this.#follow(attempt);
    return {
      kind: "media",
      originalUrl: url,
      title: channel.name,
      primary: { url: found.source.url, headers: headersOf(found.source) },
    };
  }

  /**
   * The first untried source that answers with video. They are asked in
   * their order, a few at a time, the next one early when one is slow. When
   * none is certain, one the check could not judge is worth the player's try.
   */
  #ask(attempt: Attempt, signal: AbortSignal): Promise<Found | null> {
    const queue = this.#health
      .ranked(attempt.channel)
      .filter((source) => !attempt.tried.has(source.url))
      .slice(0, TUNING.sources);
    const first = queue[0];
    if (first && this.#health.goodWithin(first, TUNING.fresh))
      return Promise.resolve({ source: first, ends: this.#checks.ends.has(first.url), doubtful: false });

    return new Promise((resolve) => {
      const run = new AbortController();
      const asked = AbortSignal.any([signal, run.signal]);
      const doubtful: Source[] = [];
      const waiting = new Set<Source>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (found: Found | null) => {
        if (run.signal.aborted) return;
        clearTimeout(timer);
        run.abort();
        signal.removeEventListener("abort", late);
        void this.#checks.noted().then(this.#changed);
        resolve(found);
      };
      /** The best of those that are not known to be dead. */
      const guess = () => {
        const source = [...doubtful, ...waiting].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
        return source ? { source, ends: false, doubtful: true } : null;
      };
      const order = [...queue];
      const late = () => finish(guess());
      const next = () => {
        clearTimeout(timer);
        if (run.signal.aborted) return;
        const source = waiting.size < TUNING.atOnce ? queue.shift() : undefined;
        if (!source) {
          if (!waiting.size) finish(guess());
          return;
        }
        waiting.add(source);
        timer = setTimeout(next, TUNING.stagger);
        this.#checks.check(source, asked).then(
          (verdict) => {
            waiting.delete(source);
            if (verdict.state === "ok") return finish({ source, ends: verdict.ends ?? false, doubtful: false });
            if (verdict.state === "unsure") doubtful.push(source);
            else attempt.tried.add(source.url);
            next();
          },
          () => {
            // Aborted: the choice is made, or the user went on to something else.
            waiting.delete(source);
          },
        );
      };
      if (signal.aborted) return resolve(null);
      signal.addEventListener("abort", late, { once: true });
      next();
    });
  }

  /** A list a day old is fetched again also when the tab is never shown, for the next opening. */
  #renew() {
    if (this.#store.due)
      this.#store.refresh().then(this.#changed, (error) => console.error(`livetv: the channel list: ${error.message}`));
  }

  // -------------------------------------------------------------- watching it play

  /** Watch the source just handed over, until something else is open. The stream keeps the plugin running meanwhile. */
  #follow(attempt: Attempt) {
    const now = this.#now();
    const watch: Watch = {
      attempt,
      sourceId: null,
      since: now,
      position: null,
      played: 0,
      moved: now,
      ticked: now,
      proven: false,
      busy: false,
      feed: this.#plugin.player.stream((state) => this.#see(watch, state)),
      timer: setInterval(() => this.#tick(watch), TUNING.tick),
    };
    this.#watch = watch;
  }

  #unwatch() {
    clearInterval(this.#watch?.timer);
    this.#watch?.feed.stop();
    this.#watch = null;
  }

  /** The user is done with the channel. */
  #leave() {
    this.#unwatch();
    this.#attempt = null;
  }

  #see(watch: Watch, state: PlayerState) {
    if (this.#watch !== watch) return;
    if (state.source !== watch.attempt.address) {
      // Before the player took the answer the state is an older one; after it, the user moved on.
      if (watch.sourceId !== null) this.#leave();
      return;
    }
    watch.sourceId = state.sourceId;
    if (state.phase !== "ready") return;
    const { position } = state;
    if (position === null || position === watch.position) return;
    const step = watch.position === null ? 0 : position - watch.position;
    if (watch.position === null) watch.since = this.#now();
    watch.position = position;
    watch.moved = this.#now();
    // A jump (a seek, a new time base) is not playing.
    if (step > 0 && step < 3) watch.played += step;
    if (!watch.proven && watch.played >= TUNING.proof) {
      watch.proven = watch.attempt.played = true;
      this.#health.succeeded(watch.attempt.source!, true);
      this.#changed();
      this.#renew();
    }
  }

  #tick(watch: Watch) {
    if (this.#watch !== watch || watch.busy) return;
    const now = this.#now();
    const slept = now - watch.ticked > TUNING.tick * 5;
    watch.ticked = now;
    const { state } = this.#plugin.player;
    // Paused, or the computer slept: no time counts.
    if (slept || (watch.sourceId !== null && state.paused && state.phase === "ready")) {
      watch.moved = now;
      if (watch.position === null) watch.since = now;
      return;
    }
    if (watch.proven && now - watch.since > TUNING.settled && watch.attempt.tried.size > 1) {
      watch.attempt.tried.clear();
      watch.attempt.tried.add(watch.attempt.source!.url);
    }
    const loading = watch.sourceId === null || state.phase === "loading";
    if (!loading && state.phase !== "ready") return; // its end comes as an event
    const open = watch.attempt.doubtful ? TUNING.doubtful : TUNING.open;
    const allowed = loading ? open : watch.position === null || !watch.played ? TUNING.begin : TUNING.stall;
    if (loading) watch.moved = now;
    if (now - (loading ? watch.since : watch.moved) < allowed) return;
    watch.busy = true;
    void this.#stalled(watch, now - allowed);
  }

  /** The player waits for a stream that does not come. */
  async #stalled(watch: Watch, at: number) {
    // Without a network another source would not come either: the player goes on waiting for this one.
    const online = await this.#checks.online(this.#now());
    if (this.#watch !== watch) return;
    if (online) return this.#lost(watch.attempt, watch.sourceId, at);
    watch.moved = watch.since = this.#now();
    watch.busy = false;
  }

  /** The source of `attempt` failed or stopped: on to the next one, unless the user did something else meanwhile. */
  async #lost(attempt: Attempt, sourceId: number | null, at = this.#now()) {
    const source = attempt.source!;
    this.#unwatch();
    attempt.source = null;
    if (attempt.played) attempt.tried.delete(source.url);
    this.#checks.failed(source, 1, at);
    // Remembered first, so that the next choice knows it; the proof of the network may take longer than is worth waiting.
    await Promise.race([this.#checks.noted(), new Promise((resolve) => setTimeout(resolve, TUNING.note))]);
    this.#changed();
    const now = await this.#plugin.player.refresh().catch(() => null);
    // Another channel, another file, a close, the same channel opened again: that is what the user wants.
    if (this.#attempt !== attempt || !now || this.#stop.signal.aborted) return;
    if (now.source !== attempt.address || (sourceId !== null && now.sourceId !== sourceId)) return this.#leave();
    const time = this.#now();
    this.#changes = this.#changes.filter((change) => time - change < TUNING.window);
    const left = attempt.channel.sources.some((other) => !attempt.tried.has(other.url));
    if (!left || this.#changes.length >= TUNING.changes) {
      this.#leave();
      return this.#say(this.#plugin.i18n.text("{}: no source works right now.", [attempt.channel.name]));
    }
    this.#changes.push(time);
    attempt.again = true;
    this.#say(this.#plugin.i18n.text("{}: trying another source…", [attempt.channel.name]));
    await this.#open(attempt.address, now);
    // Refused because the user acted in between: the channel is theirs again.
    if (attempt.again && this.#attempt === attempt) this.#leave();
  }
}

const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
