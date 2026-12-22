import { createHash } from "node:crypto";
import type { JsonStore, Storage } from "@vestra-player/sdk";
import { type Channel, isDash, type Source } from "./data.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A success counts this long. */
export const GOOD_FOR = 7 * DAY;
/** A source that failed repeatedly gets another chance after this long. */
export const BAD_FOR = 3 * DAY;
/** Failures on separate occasions, without a success between them, that make a source a bad one. */
const REPEATED = 2;
/** Failures within this long are one occasion. */
export const OCCASION = 10 * 60_000;
/** A source that did not do is asked after the others for this long. */
const LATER = HOUR;
/** Entries older than this are dropped, and beyond `MAX` the oldest ones. */
const KEEP = 30 * DAY;
const MAX = 4000;

/**
 * `[last success, last failure, failures since, last time it played, last
 * time it stopped soon after its start, last time it played for long]`,
 * times in ms (0: never). A later one of the last two replaces the other.
 */
type Entry = [good: number, bad: number, failures: number, played: number, cut: number, lasted: number];
const NONE: Entry = [0, 0, 0, 0, 0, 0];
type Stored = { sources: Record<string, Entry> };

const isEntry = (value: unknown): value is Entry =>
  Array.isArray(value) && value.length === NONE.length && value.every((item) => typeof item === "number" && item >= 0);
const isStored = (value: unknown): value is Stored => {
  const sources = (value as Stored | null)?.sources;
  return typeof sources === "object" && sources !== null && !Array.isArray(sources);
};
/** An address is kept as a short hash: it can be long and hold a token. */
const hash = (url: string) => createHash("sha256").update(url).digest("base64url").slice(0, 16);

/** What worked and what failed on this computer, per source (`health.json`). */
export class Health {
  readonly #store: JsonStore<Stored>;
  readonly #entries: Map<string, Entry>;
  readonly #now: () => number;
  /** When a source last did not do, for whatever reason: only for the order in this run, it marks nothing. */
  readonly #later = new WeakMap<Source, number>();
  /** Hashes of the addresses asked for (the list asks for the same ones again and again). */
  readonly #hashes = new WeakMap<Source, string>();

  constructor(storage: Storage, now: () => number) {
    this.#now = now;
    this.#store = storage.json<Stored>("health", {
      defaults: { sources: {} },
      validate: isStored,
      debounceMs: 2000,
    });
    this.#entries = new Map(Object.entries(this.#store.value.sources).filter(([, entry]) => isEntry(entry)));
  }

  /** The entry, `null` when there is none or its times lie ahead (the clock was set back). */
  #entry(source: Source): Entry | null {
    if (!this.#entries.size) return null;
    let key = this.#hashes.get(source);
    if (!key) this.#hashes.set(source, (key = hash(source.url)));
    const entry = this.#entries.get(key);
    return entry && Math.max(entry[0], entry[1], entry[4], entry[5]) <= this.#now() + HOUR ? entry : null;
  }

  #write(source: Source, entry: Entry) {
    const now = this.#now();
    const key = hash(source.url);
    // Last in the map: the order is the age.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    for (const [old, [good, bad, , , cut]] of this.#entries) {
      if (this.#entries.size <= MAX && now - Math.max(good, bad, cut) < KEEP) break;
      this.#entries.delete(old);
    }
    this.#store.save({ sources: Object.fromEntries(this.#entries) });
  }

  /** It answered with a stream (`played`: the player began to play it). An early stop before it stays remembered. */
  succeeded(source: Source, played: boolean) {
    const now = this.#now();
    this.#later.delete(source);
    const [, , , before, cut, lasted] = this.#entry(source) ?? NONE;
    this.#write(source, [now, 0, 0, played ? now : before, cut, lasted]);
  }

  /** The player played it for a good while. */
  lasted(source: Source) {
    const now = this.#now();
    this.#later.delete(source);
    this.#write(source, [now, 0, 0, now, 0, now]);
  }

  /**
   * It played and stopped soon after: what its start had earned is gone, and
   * the others go first for `BAD_FOR`. It is no failure and dims nothing.
   */
  cut(source: Source) {
    const [, bad, failures] = this.#entry(source) ?? NONE;
    this.later(source);
    this.#write(source, [0, bad, failures, 0, this.#now(), 0]);
  }

  /** It did not do this time: the others go first for a while. */
  later(source: Source) {
    this.#later.set(source, this.#now());
  }

  #isLater(source: Source): boolean {
    const at = this.#later.get(source);
    return at !== undefined && Math.abs(this.#now() - at) < LATER;
  }

  /** It failed. */
  failed(source: Source) {
    const now = this.#now();
    const [good, bad, failures, played, cut, lasted] = this.#entry(source) ?? NONE;
    // Trying again at once is no second occasion.
    if (failures && now - bad < OCCASION) return;
    // A failure long ago is forgotten: one more alone does not sink the source again.
    this.#write(source, [good, now, (now - bad < BAD_FOR ? failures : 0) + 1, played, cut, lasted]);
  }

  /** It failed repeatedly, and not so long ago that it is due another chance. */
  bad(source: Source): boolean {
    const entry = this.#entry(source);
    return !!entry && entry[2] >= REPEATED && this.#now() - entry[1] < BAD_FOR;
  }

  /** It succeeded within the last `ms` and has not failed since. */
  goodWithin(source: Source, ms: number): boolean {
    const entry = this.#entry(source);
    return !!entry && !this.#isLater(source) && entry[1] === 0 && entry[0] > 0 && this.#now() - entry[0] < ms;
  }

  /** When it last succeeded or failed (0: never). */
  seen(source: Source): number {
    const entry = this.#entry(source);
    return entry ? Math.max(entry[0], entry[1], entry[4]) : 0;
  }

  /**
   * 0 played lately, 1 answered lately, 2 unknown or failed once after a
   * success, 3 failed once, 4 DASH, 5 did not do just now or stopped early
   * lately, 6 failed repeatedly.
   */
  #rank(source: Source): number {
    if (this.bad(source)) return 6;
    const [good, bad, failures, played, cut] = this.#entry(source) ?? NONE;
    const now = this.#now();
    const failedOnce = failures > 0 && now - bad < BAD_FOR && now - good >= GOOD_FOR;
    if (this.#isLater(source) || now - cut < BAD_FOR) return 5;
    if (this.waits(source)) return 4;
    if (failedOnce) return 3;
    if (this.goodWithin(source, GOOD_FOR)) return now - played < GOOD_FOR ? 0 : 1;
    return 2;
  }

  /** A DASH source that has not played for long here lately: it is asked only once the others that may work were. */
  waits(source: Source): boolean {
    return isDash(source) && this.#now() - (this.#entry(source)?.[5] ?? 0) >= GOOD_FOR;
  }

  /** The channel's sources in the order they are tried; equals keep the data's order. */
  ranked(channel: Channel): Source[] {
    return channel.sources
      .map((source) => ({ source, rank: this.#rank(source) }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ source }) => source);
  }

  /** Every source failed repeatedly: the row is dimmed and sinks. */
  sunk(channel: Channel): boolean {
    return this.#entries.size > 0 && channel.sources.every((source) => this.bad(source));
  }

  /** One of its sources played here lately: the channel comes first. */
  proven(channel: Channel): boolean {
    return this.#entries.size > 0 && channel.sources.some((source) => this.#rank(source) === 0);
  }
}
