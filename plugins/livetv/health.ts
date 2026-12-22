import { createHash } from "node:crypto";
import type { JsonStore, Storage } from "@vestra-player/sdk";
import type { Channel, Source } from "./data.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A success counts this long. */
export const GOOD_FOR = 7 * DAY;
/** A source that failed repeatedly gets another chance after this long. */
export const BAD_FOR = 3 * DAY;
/** Failures (weighted) without a success between them that make a source a bad one. */
const REPEATED = 2;
/** Entries older than this are dropped, and beyond `MAX` the oldest ones. */
const KEEP = 30 * DAY;
const MAX = 4000;

/** `[last success, last failure, failures since, last time it played]`, times in ms (0: never). */
type Entry = [good: number, bad: number, failures: number, played: number];
type Stored = { sources: Record<string, Entry> };

const isEntry = (value: unknown): value is Entry =>
  Array.isArray(value) && value.length === 4 && value.every((item) => typeof item === "number" && item >= 0);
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
    return entry && Math.max(entry[0], entry[1]) <= this.#now() + HOUR ? entry : null;
  }

  #write(source: Source, entry: Entry) {
    const now = this.#now();
    const key = hash(source.url);
    // Last in the map: the order is the age.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    for (const [old, [good, bad]] of this.#entries) {
      if (this.#entries.size <= MAX && now - Math.max(good, bad) < KEEP) break;
      this.#entries.delete(old);
    }
    this.#store.save({ sources: Object.fromEntries(this.#entries) });
  }

  /** It answered with a stream (`played`: the player really played it). */
  succeeded(source: Source, played: boolean) {
    const now = this.#now();
    this.#write(source, [now, 0, 0, played ? now : (this.#entry(source)?.[3] ?? 0)]);
  }

  /** It failed; `weight` 2 for an answer that leaves no doubt (not found, protected). */
  failed(source: Source, weight: 1 | 2) {
    const now = this.#now();
    const [good, bad, failures, played] = this.#entry(source) ?? [0, 0, 0, 0];
    // A failure long ago is forgotten: one more alone does not sink the source again.
    this.#write(source, [good, now, (now - bad < BAD_FOR ? failures : 0) + weight, played]);
  }

  /** It failed repeatedly, and not so long ago that it is due another chance. */
  bad(source: Source): boolean {
    const entry = this.#entry(source);
    return !!entry && entry[2] >= REPEATED && this.#now() - entry[1] < BAD_FOR;
  }

  /** It succeeded within the last `ms` and has not failed since. */
  goodWithin(source: Source, ms: number): boolean {
    const entry = this.#entry(source);
    return !!entry && entry[1] === 0 && entry[0] > 0 && this.#now() - entry[0] < ms;
  }

  /** When it last succeeded or failed (0: never). */
  seen(source: Source): number {
    const entry = this.#entry(source);
    return entry ? Math.max(entry[0], entry[1]) : 0;
  }

  /** 0 played lately, 1 answered lately, 2 unknown, 3 failed repeatedly. */
  #rank(source: Source): number {
    if (this.goodWithin(source, GOOD_FOR)) return this.#now() - this.#entry(source)![3] < GOOD_FOR ? 0 : 1;
    return this.bad(source) ? 3 : 2;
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
