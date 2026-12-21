/**
 * The point editor of the Loops tab, without the player: the A and B of a
 * segment being drafted or edited, set at a position, typed, nudged and
 * cleared, by the rules of the Playback panel's A-B Loop. Every function is
 * pure, so the tests drive it with plain numbers.
 */
import { floorTenth, MIN_LENGTH, tenth } from "./chain.ts";

/** The two points of the editor; a segment being edited has both. */
export interface Points {
  a: number | null;
  b: number | null;
}

/**
 * Why a point was refused, or what changed besides it; the tab says it next
 * to the fields:
 * - `b-early`: B must be at least {@link MIN_LENGTH} s after A;
 * - `a-late`: A must be at least {@link MIN_LENGTH} s before B (a segment
 *   being edited keeps its B);
 * - `b-cleared`: A was set at or after B, so B was cleared (a draft);
 * - `outside`: a typed time outside the file.
 */
/** "format": a typed text that is not a time at all; "outside": a time outside the video. */
export type Note = "b-early" | "a-late" | "b-cleared" | "outside" | "format";

export interface Placed {
  points: Points;
  /** The point was not placed; `points` are unchanged. */
  refused: boolean;
  note: Note | null;
}

const EPS = 1e-6;
const unchanged = (points: Points, note: Note): Placed => ({
  points,
  refused: true,
  note,
});

/** The last tenth inside the file; `Infinity` while its length is unknown. */
const lastOf = (duration: number | null) =>
  duration !== null && duration > 0 ? floorTenth(duration) : Infinity;

/**
 * A at `at` (the position, or a typed time). A draft whose B is too near or
 * before it loses B, as the Playback panel's A-B Loop does; a segment being
 * edited (`keepB`) keeps B, and the new A is refused instead.
 */
export function placeA(
  points: Points,
  at: number,
  duration: number | null,
  keepB: boolean,
): Placed {
  if (!Number.isFinite(at)) return unchanged(points, "outside");
  const a = Math.max(0, Math.min(tenth(at), lastOf(duration)));
  if (points.b !== null && points.b - a < MIN_LENGTH - EPS) {
    if (keepB) return unchanged(points, "a-late");
    return { points: { a, b: null }, refused: false, note: "b-cleared" };
  }
  return { points: { a, b: points.b }, refused: false, note: null };
}

/** B at `at`. Without A, A is the start of the file (as in the Playback panel); B must be far enough after A. */
export function placeB(
  points: Points,
  at: number,
  duration: number | null,
): Placed {
  if (!Number.isFinite(at)) return unchanged(points, "outside");
  const b = Math.max(0, Math.min(tenth(at), lastOf(duration)));
  const a = points.a ?? 0;
  if (b - a < MIN_LENGTH - EPS) return unchanged(points, "b-early");
  return { points: { a, b }, refused: false, note: null };
}

/** A typed time for a point: outside the file is refused, otherwise placed as at a position. */
export function typePoint(
  points: Points,
  which: "a" | "b",
  seconds: number | null,
  duration: number | null,
  keepB: boolean,
): Placed {
  if (seconds === null) return unchanged(points, "format");
  if (
    seconds < 0 ||
    (duration !== null && duration > 0 && seconds > duration + EPS)
  )
    return unchanged(points, "outside");
  return which === "a"
    ? placeA(points, seconds, duration, keepB)
    : placeB(points, seconds, duration);
}

/** A point moved by `delta` seconds, held between the start of the file, the other point and the end of the file. */
export function nudgePoint(
  points: Points,
  which: "a" | "b",
  delta: number,
  duration: number | null,
): Points {
  const last = lastOf(duration);
  if (which === "a") {
    if (points.a === null) return points;
    const high = points.b !== null ? points.b - MIN_LENGTH : last;
    return { ...points, a: clamp(tenth(points.a + delta), 0, tenth(high)) };
  }
  if (points.b === null) return points;
  const low = tenth((points.a ?? 0) + MIN_LENGTH);
  return { ...points, b: clamp(tenth(points.b + delta), low, last) };
}

const clamp = (v: number, low: number, high: number) =>
  Math.max(low, Math.min(high, v));

/** Both points are set and far enough apart to be added as a segment. */
export const complete = (points: Points): points is { a: number; b: number } =>
  points.a !== null &&
  points.b !== null &&
  points.b - points.a >= MIN_LENGTH - EPS;

/**
 * The part of the file the mini timeline shows: the whole file, or, while a
 * segment is being edited, its neighbourhood, so that a few seconds of a long
 * film are wide enough to drag. The window is four times the segment's
 * length and at least {@link ZOOM_MIN} seconds, centred on it and held
 * inside the file; a file that short is shown whole.
 */
export function viewOf(
  duration: number,
  focus: { a: number; b: number } | null,
): { start: number; end: number; zoomed: boolean } {
  const whole = { start: 0, end: duration, zoomed: false };
  if (!focus || !(duration > 0)) return whole;
  const width = Math.max(ZOOM_MIN, (focus.b - focus.a) * 4);
  if (width >= duration * 0.8) return whole;
  const middle = (focus.a + focus.b) / 2;
  const start = clamp(middle - width / 2, 0, duration - width);
  return { start, end: start + width, zoomed: true };
}

/** The narrowest window the mini timeline zooms to, in seconds. */
export const ZOOM_MIN = 20;
