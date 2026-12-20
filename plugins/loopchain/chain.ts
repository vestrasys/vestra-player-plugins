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
 * Media seconds before a segment's end at which the player wakes the plugin
 * (the wake of a plugin in standby takes a fraction of a second); the plugin
 * waits the rest with a timer of its own and seeks at the end.
 */
export const LEAD = 2;
/**
 * Seconds after a segment's end during which the end still counts as
 * reached: a wake that comes a little late still jumps.
 */
export const TAIL = 0.5;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Tenths of a second: what the panel shows and what is stored. */
export const tenth = (seconds: number) => Math.round(seconds * 10) / 10;

/** The segments that play, in list order. */
export const enabled = (segments: readonly Segment[]) => segments.filter((s) => s.enabled);

const byId = (segments: readonly Segment[], id: number | null) => (id === null ? undefined : segments.find((s) => s.id === id));

/** The current segment, while it exists and is enabled. */
export function currentOf(segments: readonly Segment[], chain: Chain): Segment | undefined {
  const c = byId(segments, chain.current);
  return c?.enabled ? c : undefined;
}

/** The first enabled segment after `id` in list order (from the start when `id` is not in the list). */
export function nextAfter(segments: readonly Segment[], id: number | null): Segment | undefined {
  const at = segments.findIndex((s) => s.id === id);
  return segments.slice(at + 1).find((s) => s.enabled);
}

/**
 * Whether reaching the end of `k` is ignored: while a current segment `c`
 * plays, the ends of other segments that lie inside it (`c.a ≤ k.b < c.b`)
 * are passed through, so overlapping segments play in list order.
 */
export function ignored(segments: readonly Segment[], chain: Chain, k: Segment): boolean {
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
 * segment's end (`[b, b + TAIL)`), each end once, at most 1000 (the limit of
 * a position list; {@link MAX_SEGMENTS} keeps far below it).
 */
export function watchRanges(segments: readonly Segment[], chain: Chain): { start: number; end: number }[] {
  const ends = [...new Set(watched(segments, chain).map((s) => s.b))].sort((x, y) => x - y);
  return ends.slice(0, 1000).map((b) => ({ start: b, end: b + TAIL }));
}

/**
 * The segment end playback reaches next from `position`, playing forward:
 * the earliest watched end after it. `late` also accepts an end up to
 * {@link TAIL} behind the position (a wake that came a little late).
 */
export function upcoming(segments: readonly Segment[], chain: Chain, position: number, late = false): Segment | undefined {
  const from = late ? position - TAIL : position;
  let best: Segment | undefined;
  for (const s of watched(segments, chain)) {
    if (s.b <= from) continue;
    // The same end twice: the current segment first, then the earlier in the list.
    if (!best || s.b < best.b || (s.b === best.b && s.id === chain.current)) best = s;
  }
  return best;
}

/** What to do when playback reaches the end of a segment. */
export type Step = { kind: "seek"; to: number; chain: Chain } | { kind: "pause"; chain: Chain } | { kind: "none"; chain: Chain };

/**
 * Playback reached the end of `reached`. When it is the current segment,
 * its repeats come first, then the next enabled segment in list order,
 * then (Repeat All) the first one again, or a pause and the end of the
 * chain. Any other segment was entered by the user (a seek, or playing on
 * from outside every segment): it becomes the current one, in its first
 * play, and the same rules follow.
 */
export function reach(segments: readonly Segment[], chain: Chain, reached: Segment, repeatAll: boolean): Step {
  if (!reached.enabled || chain.done) return { kind: "none", chain };
  const now: Chain = reached.id === chain.current ? chain : { current: reached.id, pass: 1, done: false };
  if (now.pass < reached.repeat) return { kind: "seek", to: reached.a, chain: { ...now, pass: now.pass + 1 } };
  const next = nextAfter(segments, reached.id) ?? (repeatAll ? enabled(segments)[0] : undefined);
  if (next) return { kind: "seek", to: next.a, chain: { current: next.id, pass: 1, done: false } };
  return { kind: "pause", chain: { ...now, done: true } };
}

/** The chain at its start: the first enabled segment, `undefined` without one. */
export function start(segments: readonly Segment[]): { to: number; chain: Chain } | undefined {
  const first = enabled(segments)[0];
  return first ? { to: first.a, chain: { current: first.id, pass: 1, done: false } } : undefined;
}

/**
 * The segment shown as playing at `position`: the current one while the
 * playhead is in it, otherwise the one whose end comes next when the
 * playhead is already inside it; `null` once the chain is done.
 */
export function playing(segments: readonly Segment[], chain: Chain, position: number | null): number | null {
  if (position === null || chain.done) return null;
  const slack = 0.05;
  const c = currentOf(segments, chain);
  if (c && position >= c.a - slack && position < c.b + slack) return c.id;
  const next = upcoming(segments, chain, position);
  return next && position >= next.a - slack ? next.id : null;
}

// ------------------------------------------------------------------ editing

/** A new segment from two marked positions, in either order; `null` when shorter than {@link MIN_LENGTH}. */
export function fromMarks(first: number, second: number, duration: number | null): { a: number; b: number } | null {
  const end = duration !== null && duration > 0 ? duration : Infinity;
  const a = tenth(Math.max(0, Math.min(first, second)));
  const b = tenth(Math.min(end, Math.max(first, second)));
  return b - a >= MIN_LENGTH - 1e-9 ? { a, b } : null;
}

/** The next free id. */
export const nextId = (segments: readonly Segment[]) => segments.reduce((m, s) => Math.max(m, s.id), 0) + 1;

/** `segments` with one more at the end; unchanged when full. */
export function append(segments: readonly Segment[], range: { a: number; b: number }): Segment[] {
  if (segments.length >= MAX_SEGMENTS) return [...segments];
  return [...segments, { id: nextId(segments), a: range.a, b: range.b, repeat: 1, enabled: true }];
}

/** Move the segment `id` to place `to` (0-based) in the list. */
export function move(segments: readonly Segment[], id: number, to: number): Segment[] {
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
export function setEnd(segments: readonly Segment[], id: number, which: "a" | "b", seconds: number, duration: number | null): Segment[] | null {
  if (!finite(seconds)) return null;
  const end = duration !== null && duration > 0 ? duration : Infinity;
  return segments.map((s) => {
    if (s.id !== id) return s;
    if (which === "a") return { ...s, a: tenth(Math.max(0, Math.min(seconds, s.b - MIN_LENGTH))) };
    return { ...s, b: tenth(Math.min(end, Math.max(seconds, s.a + MIN_LENGTH))) };
  });
}

export const clampRepeat = (n: number) => Math.max(1, Math.min(MAX_REPEAT, Math.round(n)));

// ------------------------------------------------------------------ times

/** `1:05.3`, `1:02:05.3`: minutes and seconds with tenths. */
export function clock(seconds: number): string {
  const t = Math.max(0, tenth(seconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = (t % 60).toFixed(1).padStart(4, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A typed time: `75`, `75.5`, `1:15`, `1:15.5`, `1:01:15`; `null` when it is not one. */
export function parseTime(text: string): number | null {
  const parts = text.trim().replace(",", ".").split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d*)?$|^\.\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.slice(1).some((n) => n >= 60) || (parts.length > 1 && nums.slice(0, -1).some((n) => !Number.isInteger(n)))) return null;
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
    if (!Number.isInteger(id) || ids.has(id!) || !finite(a) || !finite(b) || a < 0 || b - a < MIN_LENGTH - 1e-9) continue;
    ids.add(id!);
    out.push({ id: id!, a, b, repeat: finite(repeat) ? clampRepeat(repeat) : 1, enabled: on !== false });
    if (out.length >= MAX_SEGMENTS) break;
  }
  return out;
}

export const isStore = (v: unknown): v is Store =>
  typeof v === "object" && v !== null && typeof (v as Store).files === "object" && (v as Store).files !== null && !Array.isArray((v as Store).files);

/**
 * `store` with the segments of `key` replaced (removed when empty) and
 * marked used at `now`, keeping the {@link MAX_FILES} most recently used files.
 */
export function remember(store: Store, key: string, segments: readonly Segment[], now: number): Store {
  const files = { ...store.files };
  delete files[key];
  if (segments.length) files[key] = { used: now, segments: segments.slice(0, MAX_SEGMENTS).map(({ id, a, b, repeat, enabled: on }) => ({ id, a, b, repeat, enabled: on })) };
  const keys = Object.keys(files);
  if (keys.length > MAX_FILES) {
    const oldest = keys.sort((x, y) => (files[x]!.used || 0) - (files[y]!.used || 0)).slice(0, keys.length - MAX_FILES);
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
