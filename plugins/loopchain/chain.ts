/**
 * The sequencing model of Loop Chain, without the player: the segments of
 * one file, which segment end playback reaches next, what happens there,
 * and how the segments are stored. Every function is pure, so the tests
 * drive it with plain numbers.
 */

/** One A-B segment of a file. `a` and `b` are seconds, `a < b`. */
export interface Segment {
  /** Unique within its file; kept on disk so the chain survives a restart of the plugin. */
  id: number;
  a: number;
  b: number;
  /** How many times the segment plays before the next one (1–{@link MAX_REPEAT}). */
  repeat: number;
  /** A deactivated segment keeps its place but is skipped. */
  enabled: boolean;
}

/** Where the chain is: the segment it plays, which of its plays, and whether it ended. */
export interface Chain {
  /** The segment being played (its id), `null` before the first jump. */
  current: number | null;
  /** Which play of `current` this is, from 1. */
  pass: number;
  /** The last segment finished without Repeat All: no more jumps until the chain starts again. */
  done: boolean;
}

export const IDLE: Chain = { current: null, pass: 1, done: false };

/** The shortest segment, in seconds: a shorter one would jump back before a frame was shown. */
export const MIN_LENGTH = 0.5;
export const MAX_REPEAT = 99;
/** Segments per file. */
export const MAX_SEGMENTS = 100;
/** Files whose segments are kept, the most recently used. */
export const MAX_FILES = 200;
/**
 * Seconds of real time before a segment's end at which the player wakes the
 * plugin (the wake of a plugin in standby takes a fraction of a second); the
 * plugin waits the rest with a timer of its own and seeks at the end. The
 * player's condition counts media seconds, so the lead given to it is this
 * times the speed ({@link leadAt}).
 */
export const LEAD = 2;
/**
 * Seconds of real time after a segment's end during which a wake that came
 * late still acts on it, when playback crossed the end on its own.
 */
export const TAIL = 0.5;

/** The lead in media seconds at playback speed `rate`. */
export const leadAt = (rate: number) => LEAD * positive(rate);
/** The late margin in media seconds at playback speed `rate`. */
export const tailAt = (rate: number) => TAIL * positive(rate);
const positive = (rate: number) =>
  Number.isFinite(rate) && rate > 0 ? rate : 1;

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** Tenths of a second: what the panel shows and what is stored. */
export const tenth = (seconds: number) => Math.round(seconds * 10) / 10;
/** The last tenth at or before `seconds`: an end never rounds past the end of the file. */
export const floorTenth = (seconds: number) =>
  Math.floor(seconds * 10 + 1e-6) / 10;
/** The file's end, `Infinity` while it is unknown. */
const fileEnd = (duration: number | null) =>
  duration !== null && duration > 0 ? duration : Infinity;

/** The segments that play, in list order. */
export const enabled = (segments: readonly Segment[]) =>
  segments.filter((s) => s.enabled);

const byId = (segments: readonly Segment[], id: number | null) =>
  id === null ? undefined : segments.find((s) => s.id === id);

/** The current segment, while it exists and is enabled. */
export function currentOf(
  segments: readonly Segment[],
  chain: Chain,
): Segment | undefined {
  const c = byId(segments, chain.current);
  return c?.enabled ? c : undefined;
}

/** The first enabled segment after `id` in list order (from the start when `id` is not in the list). */
export function nextAfter(
  segments: readonly Segment[],
  id: number | null,
): Segment | undefined {
  const at = segments.findIndex((s) => s.id === id);
  return segments.slice(at + 1).find((s) => s.enabled);
}

/**
 * Whether reaching the end of `k` is ignored: while a current segment `c`
 * plays, the ends of other segments that lie inside it (`c.a ≤ k.b < c.b`)
 * are passed through, so overlapping segments play in list order.
 */
export function ignored(
  segments: readonly Segment[],
  chain: Chain,
  k: Segment,
): boolean {
  const c = currentOf(segments, chain);
  return !!c && c.id !== k.id && c.a <= k.b && k.b < c.b;
}

/** The segment ends the plugin acts on: enabled, not ignored, none once the chain is done. */
export function watched(segments: readonly Segment[], chain: Chain): Segment[] {
  if (chain.done) return [];
  return enabled(segments).filter((s) => !ignored(segments, chain, s));
}

/**
 * The positions the player watches: one short range from each watched
 * segment's end (`[b, b + tail)`, `tail` in media seconds), each end once,
 * at most 1000 (the limit of a position list; {@link MAX_SEGMENTS} keeps far
 * below it). A range's `start` is the end it stands for.
 */
export function watchRanges(
  segments: readonly Segment[],
  chain: Chain,
  tail = TAIL,
): { start: number; end: number }[] {
  const ends = [...new Set(watched(segments, chain).map((s) => s.b))].sort(
    (x, y) => x - y,
  );
  return ends.slice(0, 1000).map((b) => ({ start: b, end: b + tail }));
}

/** Of the watched segments that end at `b`: the current one, otherwise the first in the list. */
export function endingAt(
  segments: readonly Segment[],
  chain: Chain,
  b: number,
): Segment | undefined {
  const all = watched(segments, chain).filter((s) => s.b === b);
  return all.find((s) => s.id === chain.current) ?? all[0];
}

/**
 * The segment end playback reaches next from `position`, playing forward:
 * the earliest watched end strictly after it. An end at or behind the
 * position is never "next": playback that lands on or after an end (a seek,
 * the plugin's own or the user's) has not crossed it.
 */
export function upcoming(
  segments: readonly Segment[],
  chain: Chain,
  position: number,
): Segment | undefined {
  let best: Segment | undefined;
  for (const s of watched(segments, chain)) {
    if (s.b <= position) continue;
    if (!best || s.b < best.b) best = s;
  }
  return best && endingAt(segments, chain, best.b);
}

/**
 * The watched end that playback reaching the end of the file has crossed:
 * the first one at or after `duration - near`, so an end at (or a hair
 * before) the end of the file is reached when the file ends before the
 * plugin's own timer.
 */
export function atFileEnd(
  segments: readonly Segment[],
  chain: Chain,
  duration: number,
  near: number,
): Segment | undefined {
  return upcoming(segments, chain, duration - near - 1e-9);
}

/** What to do when playback reaches the end of a segment. */
export type Step =
  | { kind: "seek"; to: number; chain: Chain }
  | { kind: "pause"; chain: Chain }
  | { kind: "none"; chain: Chain };

/**
 * Playback reached the end of `reached`. When it is the current segment,
 * its repeats come first, then the next enabled segment in list order,
 * then (Repeat All) the first one again, or a pause and the end of the
 * chain. Any other segment was entered by the user (a seek, or playing on
 * from outside every segment): it becomes the current one, in its first
 * play, and the same rules follow.
 */
export function reach(
  segments: readonly Segment[],
  chain: Chain,
  reached: Segment,
  repeatAll: boolean,
): Step {
  if (!reached.enabled || chain.done) return { kind: "none", chain };
  const now: Chain =
    reached.id === chain.current
      ? chain
      : { current: reached.id, pass: 1, done: false };
  if (now.pass < reached.repeat)
    return {
      kind: "seek",
      to: reached.a,
      chain: { ...now, pass: now.pass + 1 },
    };
  const next =
    nextAfter(segments, reached.id) ??
    (repeatAll ? enabled(segments)[0] : undefined);
  if (next)
    return {
      kind: "seek",
      to: next.a,
      chain: { current: next.id, pass: 1, done: false },
    };
  return { kind: "pause", chain: { ...now, done: true } };
}

/** The chain at its start: the first enabled segment, `undefined` without one. */
export function start(
  segments: readonly Segment[],
): { to: number; chain: Chain } | undefined {
  const first = enabled(segments)[0];
  return first
    ? { to: first.a, chain: { current: first.id, pass: 1, done: false } }
    : undefined;
}

/**
 * The segment shown as playing at `position`: the current one while the
 * playhead is in it, otherwise the one whose end comes next when the
 * playhead is already inside it; `null` once the chain is done.
 */
export function playing(
  segments: readonly Segment[],
  chain: Chain,
  position: number | null,
): number | null {
  if (position === null || chain.done) return null;
  const slack = 0.05;
  const c = currentOf(segments, chain);
  if (c && position >= c.a - slack && position < c.b + slack) return c.id;
  const next = upcoming(segments, chain, position);
  return next && position >= next.a - slack ? next.id : null;
}

// ------------------------------------------------------------------ editing

/** A new segment from two marked positions, in either order; `null` when shorter than {@link MIN_LENGTH}. */
export function fromMarks(
  first: number,
  second: number,
  duration: number | null,
): { a: number; b: number } | null {
  const end = fileEnd(duration);
  const a = tenth(Math.max(0, Math.min(first, second)));
  // Rounded first, then held inside the file: 299.96 s of 299.96 is 299.9, never 300.0.
  const b = Math.min(tenth(Math.max(first, second)), floorTenth(end));
  return b - a >= MIN_LENGTH - 1e-9 ? { a, b } : null;
}

/** The next free id. */
export const nextId = (segments: readonly Segment[]) =>
  segments.reduce((m, s) => Math.max(m, s.id), 0) + 1;

/** `segments` with one more at the end; unchanged when full. */
export function append(
  segments: readonly Segment[],
  range: { a: number; b: number },
): Segment[] {
  if (segments.length >= MAX_SEGMENTS) return [...segments];
  return [
    ...segments,
    { id: nextId(segments), a: range.a, b: range.b, repeat: 1, enabled: true },
  ];
}

/** Move the segment `id` to place `to` (0-based) in the list. */
export function move(
  segments: readonly Segment[],
  id: number,
  to: number,
): Segment[] {
  const from = segments.findIndex((s) => s.id === id);
  if (from < 0) return [...segments];
  const list = [...segments];
  const [item] = list.splice(from, 1);
  list.splice(Math.max(0, Math.min(list.length, Math.round(to))), 0, item!);
  return list;
}

/**
 * Change one end of a segment. The end is clamped to the file and to
 * {@link MIN_LENGTH} from the other end, so a typed or dragged time never
 * swaps the ends; `null` when the value is not a time.
 */
export function setEnd(
  segments: readonly Segment[],
  id: number,
  which: "a" | "b",
  seconds: number,
  duration: number | null,
): Segment[] | null {
  if (!finite(seconds)) return null;
  const last = floorTenth(fileEnd(duration));
  return segments.map((s) => {
    if (s.id !== id) return s;
    if (which === "a")
      return {
        ...s,
        a: tenth(Math.max(0, Math.min(seconds, s.b - MIN_LENGTH))),
      };
    const b = Math.min(last, tenth(Math.max(seconds, s.a + MIN_LENGTH)));
    // A start so close to the end of the file that no end fits: unchanged.
    return b - s.a >= MIN_LENGTH - 1e-9 ? { ...s, b } : s;
  });
}

/**
 * The segments held inside a file of `duration` seconds (stored ones read
 * back, also for a file that turned out shorter than when they were made):
 * an end past the file comes back to its last tenth, and a segment left
 * shorter than {@link MIN_LENGTH} is dropped. The same list when nothing
 * changed.
 */
export function fit(segments: Segment[], duration: number | null): Segment[] {
  const last = floorTenth(fileEnd(duration));
  if (segments.every((s) => s.b <= last)) return segments;
  return segments
    .map((s) => (s.b > last ? { ...s, b: last } : s))
    .filter((s) => s.b - s.a >= MIN_LENGTH - 1e-9);
}

export const clampRepeat = (n: number) =>
  Math.max(1, Math.min(MAX_REPEAT, Math.round(n)));

// ------------------------------------------------------------------ times

/**
 * `1:05.3`: minutes and seconds with tenths. `whole` (the list of a file of
 * an hour or more, where the hours take the room) drops the tenths:
 * `1:02:05`, the tenths cut, never rounded up, so an end never reads later
 * than it is.
 */
export function clock(seconds: number, whole = false): string {
  const t = Math.max(0, whole ? Math.floor(seconds + 1e-6) : tenth(seconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = whole
    ? String(Math.floor(t % 60)).padStart(2, "0")
    : (t % 60).toFixed(1).padStart(4, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A typed time: `75`, `75.5`, `1:15`, `1:15.5`, `1:01:15`; `null` when it is not one. */
export function parseTime(text: string): number | null {
  // NFKC: full-width digits, colon and stop (typed with a Chinese or Japanese input method) count as ASCII ones.
  const parts = text.normalize("NFKC").trim().replace(",", ".").split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d*)?$|^\.\d+$/.test(p)))
    return null;
  const nums = parts.map(Number);
  if (
    nums.slice(1).some((n) => n >= 60) ||
    (parts.length > 1 && nums.slice(0, -1).some((n) => !Number.isInteger(n)))
  )
    return null;
  return nums.reduce((total, n) => total * 60 + n, 0);
}

// ------------------------------------------------------------------ storage

/** A segment as stored (`segments.json`). */
export interface StoredSegment {
  id: number;
  a: number;
  b: number;
  repeat: number;
  enabled: boolean;
}

/** `segments.json`: the segments of each file, by its key, with when it was last used. */
export interface Store {
  files: Record<string, { used: number; segments: StoredSegment[] }>;
}

export const EMPTY_STORE: Store = { files: {} };

/** The segments read back from storage: what is not a valid segment is dropped, the rest capped. */
export function readSegments(value: unknown): Segment[] {
  if (!Array.isArray(value)) return [];
  const out: Segment[] = [];
  const ids = new Set<number>();
  for (const v of value as Partial<StoredSegment>[]) {
    if (!v || typeof v !== "object") continue;
    const { id, a, b, repeat, enabled: on } = v;
    if (
      !Number.isInteger(id) ||
      ids.has(id!) ||
      !finite(a) ||
      !finite(b) ||
      a < 0 ||
      b - a < MIN_LENGTH - 1e-9
    )
      continue;
    ids.add(id!);
    out.push({
      id: id!,
      a,
      b,
      repeat: finite(repeat) ? clampRepeat(repeat) : 1,
      enabled: on !== false,
    });
    if (out.length >= MAX_SEGMENTS) break;
  }
  return out;
}

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What `segments.json` must be to be read at all: an object. Anything finer
 * is checked per file by {@link cleanStore}, so one damaged entry never
 * makes the store start empty (and the next save drop every other file).
 */
export const isStore = (v: unknown): v is Store => record(v);

/** The store as read back: each file's entry checked on its own, what does not validate left out. */
export function cleanStore(value: unknown): Store {
  const files: Store["files"] = {};
  const given = record(value) && record(value.files) ? value.files : {};
  for (const [key, entry] of Object.entries(given)) {
    if (!record(entry)) continue;
    const segments = readSegments(entry.segments);
    if (!segments.length) continue;
    files[key] = {
      used: finite(entry.used) ? entry.used : 0,
      segments: segments.map(stored),
    };
  }
  return { files };
}

const stored = ({ id, a, b, repeat, enabled: on }: Segment): StoredSegment => ({
  id,
  a,
  b,
  repeat,
  enabled: on,
});

/**
 * `store` with the segments of `key` replaced (removed when empty) and
 * marked used at `now`, keeping the {@link MAX_FILES} most recently used files.
 */
export function remember(
  store: Store,
  key: string,
  segments: readonly Segment[],
  now: number,
): Store {
  const files = { ...store.files };
  delete files[key];
  if (segments.length)
    files[key] = {
      used: now,
      segments: segments.slice(0, MAX_SEGMENTS).map(stored),
    };
  const keys = Object.keys(files);
  if (keys.length > MAX_FILES) {
    const used = (k: string) => {
      const at = files[k]?.used;
      return finite(at) ? at : 0;
    };
    const oldest = keys
      .sort((x, y) => used(x) - used(y))
      .slice(0, keys.length - MAX_FILES);
    for (const k of oldest) delete files[k];
  }
  return { files };
}

/** The chain as kept in session storage, checked. */
export function readChain(value: unknown): Chain {
  const v = value as Partial<Chain> | null;
  if (!v || typeof v !== "object") return { ...IDLE };
  return {
    current: Number.isInteger(v.current) ? v.current! : null,
    pass: Number.isInteger(v.pass) && v.pass! >= 1 ? v.pass! : 1,
    done: v.done === true,
  };
}

/**
 * Seconds of real time before the end of the file at which a segment ending
 * there is left when the player would go on to another file at its end (a
 * playlist with a next item): the jump then comes before the end, so the
 * player never reaches it and the chain keeps the file. Measured jumps land
 * within about 70 ms at 4×, so this leaves room.
 */
export const END_MARGIN = 0.25;

/**
 * `segments` as playback uses them when the end of the file must not be
 * reached: each end later than `END_MARGIN × rate` before the end of the
 * file is moved there (never closer than a tenth of a second to its start).
 * The stored segments keep their ends; unchanged without a known length.
 */
export function heldBeforeEnd(
  segments: Segment[],
  duration: number | null,
  rate: number,
): Segment[] {
  if (duration === null || !(duration > 0)) return segments;
  const cut = duration - END_MARGIN * positive(rate);
  if (segments.every((s) => s.b <= cut)) return segments;
  return segments.map((s) =>
    s.b > cut ? { ...s, b: Math.max(s.a + 0.1, cut) } : s,
  );
}
