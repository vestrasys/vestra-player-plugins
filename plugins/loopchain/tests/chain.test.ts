import assert from "node:assert/strict";
import test from "node:test";
import {
  append,
  atFileEnd,
  type Chain,
  cleanStore,
  clock,
  EMPTY_STORE,
  endingAt,
  fit,
  fromMarks,
  IDLE,
  ignored,
  isStore,
  LEAD,
  leadAt,
  MAX_FILES,
  MAX_SEGMENTS,
  move,
  parseTime,
  playing,
  reach,
  readChain,
  readSegments,
  remember,
  type Segment,
  setEnd,
  start,
  TAIL,
  tailAt,
  upcoming,
  watchRanges,
} from "../chain.ts";

const seg = (
  id: number,
  a: number,
  b: number,
  extra: Partial<Segment> = {},
): Segment => ({ id, a, b, enabled: true, ...extra });
const at = (current: number | null, done = false): Chain => ({
  current,
  done,
});

/**
 * The model alone: from each position, the next watched end, then what
 * happens there. Returns the segments played (by id) until a pause or
 * `limit` jumps. The plugin's own path (the trigger, its window, the timer
 * and the pinned seeks) is played through in loopchain.test.ts.
 */
function playThrough(segments: Segment[], repeatAll: boolean, limit = 20) {
  const first = start(segments);
  if (!first) return { played: [], paused: false };
  let chain = first.chain;
  let position = first.to;
  const played = [chain.current];
  for (let i = 0; i < limit; i++) {
    const end = upcoming(segments, chain, position);
    if (!end) return { played, paused: false };
    const step = reach(segments, chain, end, repeatAll);
    chain = step.chain;
    if (step.kind === "pause") return { played, paused: true };
    if (step.kind !== "seek") return { played, paused: false };
    position = step.to;
    played.push(chain.current);
  }
  return { played, paused: false };
}

test("segments play in list order, not in timeline order", () => {
  const segments = [seg(1, 50, 60), seg(2, 10, 20), seg(3, 30, 40)];
  assert.deepEqual(playThrough(segments, false), {
    played: [1, 2, 3],
    paused: true,
  });
});

test("each segment plays once per round; Repeat All starts the round again", () => {
  const segments = [seg(1, 10, 20), seg(2, 30, 40)];
  assert.deepEqual(playThrough(segments, false), {
    played: [1, 2],
    paused: true,
  });
  assert.deepEqual(playThrough(segments, true, 4).played, [1, 2, 1, 2, 1]);
  // One segment with Repeat All: each end jumps back to its A.
  const one = [seg(1, 10, 20)];
  const step = reach(one, at(1), one[0]!, true);
  assert.deepEqual(step, { kind: "seek", to: 10, chain: at(1) });
});

test("deactivated segments are skipped and keep their place", () => {
  const segments = [
    seg(1, 10, 20),
    seg(2, 30, 40, { enabled: false }),
    seg(3, 50, 60),
  ];
  assert.deepEqual(playThrough(segments, false), {
    played: [1, 3],
    paused: true,
  });
  // Their ends are not watched.
  assert.deepEqual(
    watchRanges(segments, IDLE).map((r) => r.start),
    [20, 60],
  );
  // A deactivated first segment: the chain starts at the first enabled one.
  assert.deepEqual(
    start([seg(1, 10, 20, { enabled: false }), seg(2, 30, 40)]),
    { to: 30, chain: at(2) },
  );
});

test("Repeat All goes back to the first enabled segment; without it the chain pauses at the end of the last", () => {
  const segments = [
    seg(1, 10, 20, { enabled: false }),
    seg(2, 30, 40),
    seg(3, 50, 60),
  ];
  const looped = playThrough(segments, true, 6);
  assert.deepEqual(looped.played, [2, 3, 2, 3, 2, 3, 2]);
  assert.equal(looped.paused, false);
  const once = reach(segments, at(3), segments[2]!, false);
  assert.deepEqual(once, { kind: "pause", chain: at(3, true) });
  // Once done, nothing is watched and nothing jumps until the chain starts again.
  assert.deepEqual(watchRanges(segments, once.chain), []);
  assert.equal(upcoming(segments, once.chain, 0), undefined);
  assert.equal(reach(segments, once.chain, segments[1]!, false).kind, "none");
});

test("no enabled segment: nothing starts and nothing is watched", () => {
  const segments = [seg(1, 10, 20, { enabled: false })];
  assert.equal(start(segments), undefined);
  assert.equal(start([]), undefined);
  assert.deepEqual(watchRanges(segments, IDLE), []);
  assert.equal(playing(segments, IDLE, 15), null);
});

test("overlapping segments play in list order: ends inside the current segment are passed through", () => {
  // 2 lies inside 1; 3 overlaps the end of 1.
  const segments = [seg(1, 10, 30), seg(2, 15, 20), seg(3, 25, 40)];
  const chain = at(1);
  assert.equal(ignored(segments, chain, segments[1]!), true);
  assert.equal(ignored(segments, chain, segments[2]!), false);
  // From 12 inside segment 1, the next end acted on is 1's own (30), not 2's (20) and not 3's (40).
  assert.equal(upcoming(segments, chain, 12)?.id, 1);
  assert.deepEqual(playThrough(segments, false), {
    played: [1, 2, 3],
    paused: true,
  });
});

test("a seek into another enabled segment continues the chain from that segment", () => {
  const segments = [seg(1, 10, 20), seg(2, 30, 40), seg(3, 50, 60)];
  // Playing 1, the user seeks to 35 (inside 2): the next end is 2's, and the chain goes on after 2.
  const end = upcoming(segments, at(1), 35)!;
  assert.equal(end.id, 2);
  assert.equal(playing(segments, at(1), 35), 2);
  const step = reach(segments, at(1), end, false);
  assert.deepEqual(step, { kind: "seek", to: 50, chain: at(3) });
});

test("a seek outside every segment plays on until playback runs into a segment, which then continues the chain", () => {
  const segments = [seg(1, 50, 60), seg(2, 10, 20), seg(3, 30, 40)];
  // Playing 2, the user seeks to 25: between segments, nothing is shown as playing.
  assert.equal(playing(segments, at(2), 25), null);
  // Playback reaches segment 3 at 30 and its end at 40: the chain goes on from 3 (no next: a pause).
  const end = upcoming(segments, at(2), 25)!;
  assert.equal(end.id, 3);
  assert.equal(playing(segments, at(2), 31), 3);
  assert.deepEqual(reach(segments, at(2), end, false), {
    kind: "pause",
    chain: at(3, true),
  });
  // After the last end on the timeline, nothing is reached: playback goes on to the end of the file.
  assert.equal(upcoming(segments, at(2), 61), undefined);
});

test("a seek back before the current segment's start comes back into it", () => {
  const segments = [seg(1, 0, 25), seg(2, 20, 30)];
  // Current 2, the user seeks to 5 (inside 1, before 2): 1's end at 25 lies inside 2, so it is passed through.
  assert.equal(upcoming(segments, at(2), 5)?.id, 2);
});

test("an end at or behind the position is never the next one: landing on or after an end is not crossing it", () => {
  const segments = [seg(1, 10, 20), seg(2, 30, 40)];
  assert.equal(upcoming(segments, at(1), 20.2)?.id, 2);
  assert.equal(upcoming(segments, at(1), 20)?.id, 2);
  assert.equal(upcoming(segments, at(1), 19.99)?.id, 1);
  // Segments 0.2 s apart: the jump to 13.2 lands after the end of the first, whose end never counts again from there.
  const close = [seg(1, 10, 13), seg(2, 13.2, 16)];
  assert.equal(upcoming(close, at(2), 13.2)?.id, 2);
});

test("the lead and the late margin are real time: in media seconds they grow with the speed", () => {
  assert.equal(leadAt(1), LEAD);
  assert.equal(leadAt(4), 4 * LEAD);
  assert.equal(leadAt(0.25), LEAD / 4);
  assert.equal(tailAt(2), 2 * TAIL);
  // A rate that is not one: as at normal speed.
  assert.equal(leadAt(0), LEAD);
  assert.deepEqual(watchRanges([seg(1, 10, 20)], IDLE, tailAt(4)), [
    { start: 20, end: 20 + 4 * TAIL },
  ]);
});

test("the end of the file reached first: the first watched end in its last stretch counts", () => {
  const segments = [seg(1, 10, 20), seg(2, 280, 299.9), seg(3, 290, 300)];
  assert.equal(atFileEnd(segments, at(2), 300, TAIL)?.id, 2);
  assert.equal(atFileEnd([seg(1, 10, 20)], at(1), 300, TAIL), undefined);
  assert.equal(atFileEnd(segments, at(2, true), 300, TAIL), undefined);
});

test("the watched positions are one short range from each end, each end once", () => {
  const segments = [seg(1, 10, 20), seg(2, 5, 20), seg(3, 30, 40)];
  assert.deepEqual(watchRanges(segments, IDLE), [
    { start: 20, end: 20 + TAIL },
    { start: 40, end: 40 + TAIL },
  ]);
  // The same end twice: the current segment wins, otherwise the earlier in the list.
  assert.equal(upcoming(segments, IDLE, 12)?.id, 1);
  assert.equal(upcoming(segments, at(2), 12)?.id, 2);
  assert.equal(endingAt(segments, at(2), 20)?.id, 2);
  assert.equal(endingAt(segments, IDLE, 20)?.id, 1);
  assert.equal(endingAt(segments, IDLE, 21), undefined);
});

test("contiguous segments: the jump lands on the next one's start without acting on the end it just left", () => {
  const segments = [seg(1, 10, 20), seg(2, 20, 30)];
  const step = reach(segments, at(1), segments[0]!, false);
  assert.deepEqual(step, { kind: "seek", to: 20, chain: at(2) });
  // From 20 (or a frame before it), the next end is 30.
  assert.equal(upcoming(segments, step.chain, 20)?.id, 2);
  assert.equal(upcoming(segments, step.chain, 19.98)?.id, 2);
});

test("a short segment with Repeat All: each end is another jump back", () => {
  const segments = [seg(1, 10, 10.5)];
  assert.deepEqual(playThrough(segments, true, 3).played, [1, 1, 1, 1]);
});

test("marks: either order, B ≤ A swapped, too short refused, clamped to the file", () => {
  assert.deepEqual(fromMarks(10, 20, 100), { a: 10, b: 20 });
  // A seek back between the presses: the earlier position is A.
  assert.deepEqual(fromMarks(20, 10, 100), { a: 10, b: 20 });
  assert.equal(fromMarks(10, 10.2, 100), null);
  assert.equal(fromMarks(10, 10, 100), null);
  assert.deepEqual(fromMarks(10, 10.5, 100), { a: 10, b: 10.5 });
  assert.deepEqual(fromMarks(98.04, 100.3, 100), { a: 98, b: 100 });
  assert.deepEqual(fromMarks(12.345, 20.06, null), { a: 12.3, b: 20.1 });
  // Rounded, then held inside the file: never past its end.
  assert.deepEqual(fromMarks(10, 299.96, 299.96), { a: 10, b: 299.9 });
  assert.deepEqual(fromMarks(10, 400, 299.96), { a: 10, b: 299.9 });
});

test("stored segments are held inside the file: an end past it comes back, a segment left too short goes", () => {
  const list = [seg(1, 10, 20), seg(2, 290, 300), seg(3, 299.6, 300)];
  assert.deepEqual(fit(list, 299.96), [seg(1, 10, 20), seg(2, 290, 299.9)]);
  // Nothing to change: the same list.
  const inside = [seg(1, 10, 20)];
  assert.equal(fit(inside, 299.96), inside);
  assert.equal(fit(inside, null), inside);
});

test("append, move and the cap on segments", () => {
  let list: Segment[] = [];
  for (let i = 0; i < MAX_SEGMENTS + 5; i++)
    list = append(list, { a: i, b: i + 1 });
  assert.equal(list.length, MAX_SEGMENTS);
  assert.deepEqual(
    list.slice(0, 3).map((s) => s.id),
    [1, 2, 3],
  );
  const three = [seg(1, 0, 1), seg(2, 2, 3), seg(3, 4, 5)];
  assert.deepEqual(
    move(three, 3, 0).map((s) => s.id),
    [3, 1, 2],
  );
  assert.deepEqual(
    move(three, 1, 2).map((s) => s.id),
    [2, 3, 1],
  );
  assert.deepEqual(
    move(three, 9, 0).map((s) => s.id),
    [1, 2, 3],
  );
  // Ids stay unique after a deletion.
  assert.equal(append([seg(4, 0, 1)], { a: 2, b: 3 }).at(-1)!.id, 5);
});

test("an edited end never crosses the other end and stays in the file", () => {
  const list = [seg(1, 10, 20)];
  assert.deepEqual(setEnd(list, 1, "a", 15, 100)![0], seg(1, 15, 20));
  assert.deepEqual(setEnd(list, 1, "a", 25, 100)![0], seg(1, 19.5, 20));
  assert.deepEqual(setEnd(list, 1, "b", 5, 100)![0], seg(1, 10, 10.5));
  assert.deepEqual(setEnd(list, 1, "b", 500, 100)![0], seg(1, 10, 100));
  // Dragged to the very end of a file whose length rounds up: its last tenth, never after it.
  assert.deepEqual(setEnd(list, 1, "b", 299.96, 299.96)![0], seg(1, 10, 299.9));
  // A start too near the end for any end to fit: unchanged.
  assert.deepEqual(
    setEnd([seg(1, 299.5, 299.9)], 1, "b", 300, 299.96)![0],
    seg(1, 299.5, 299.9),
  );
  assert.deepEqual(setEnd(list, 1, "a", -3, 100)![0], seg(1, 0, 20));
  assert.equal(setEnd(list, 1, "a", Number.NaN, 100), null);
});

test("times: shown with tenths, typed in several forms", () => {
  assert.equal(clock(65.34), "1:05.3");
  assert.equal(clock(3725.06), "1:02:05.1");
  assert.equal(clock(0), "0:00.0");
  // Files of an hour or more: whole seconds, cut, never rounded up.
  assert.equal(clock(3725.96, true), "1:02:05");
  assert.equal(clock(65.3, true), "1:05");
  assert.equal(parseTime("75"), 75);
  assert.equal(parseTime("1:15.5"), 75.5);
  assert.equal(parseTime("1:01:15"), 3675);
  assert.equal(parseTime(" 0:07,5 "), 7.5);
  // Typed with a Chinese or Japanese input method: full-width colon, digits and stop.
  assert.equal(parseTime("1：15.5"), 75.5);
  assert.equal(parseTime("１：１５．５"), 75.5);
  // Circled, superscript and other compatibility digits are not digits here.
  assert.equal(parseTime("①:15"), null);
  assert.equal(parseTime("1:1²"), null);
  assert.equal(parseTime("㊿"), null);
  assert.equal(parseTime("0x10"), null);
  assert.equal(parseTime("1e1"), null);
  assert.equal(parseTime("1:75"), null);
  assert.equal(parseTime("abc"), null);
  assert.equal(parseTime(""), null);
  assert.equal(parseTime("1.5:10"), null);
});

test("storage round trip: order, times and enabled flags come back", () => {
  const segments = [
    seg(3, 50, 60),
    seg(1, 10, 20, { enabled: false }),
    seg(2, 30, 40),
  ];
  const stored = remember(EMPTY_STORE, "k", segments, 1000);
  assert.ok(isStore(JSON.parse(JSON.stringify(stored))));
  assert.deepEqual(
    readSegments(JSON.parse(JSON.stringify(stored)).files.k.segments),
    segments,
  );
  // No segments left: the file's entry goes.
  assert.deepEqual(remember(stored, "k", [], 2000), { files: {} });
});

test("storage keeps the most recently used files and drops what is not a segment", () => {
  let store = EMPTY_STORE;
  for (let i = 0; i < MAX_FILES + 10; i++)
    store = remember(store, `f${i}`, [seg(1, 0, 1)], i);
  assert.equal(Object.keys(store.files).length, MAX_FILES);
  assert.equal(store.files["f0"], undefined);
  assert.ok(store.files[`f${MAX_FILES + 9}`]);
  // Using an old file again keeps it.
  store = remember(store, "f10", [seg(1, 0, 1)], 10_000);
  store = remember(store, "new", [seg(1, 0, 1)], 10_001);
  assert.ok(store.files["f10"]);
  assert.equal(store.files["f11"], undefined);

  const read = readSegments([
    { id: 1, a: 0, b: 1, repeat: 1000, enabled: true }, // an earlier build's field: ignored
    { id: 1, a: 2, b: 3, enabled: true }, // the same id again
    { id: 2, a: 5, b: 5.1, enabled: true }, // too short
    { id: 3, a: -1, b: 3, enabled: true },
    { id: "4", a: 0, b: 3 },
    null,
    { id: 5, a: 7, b: 9 },
  ]);
  assert.deepEqual(read, [seg(1, 0, 1), seg(5, 7, 9)]);
  assert.deepEqual(readSegments("nonsense"), []);
  const many = Array.from({ length: MAX_SEGMENTS + 3 }, (_, i) =>
    seg(i + 1, i, i + 1),
  );
  assert.equal(readSegments(many).length, MAX_SEGMENTS);
  assert.equal(isStore(null), false);
  assert.equal(isStore([]), false);
});

test("a damaged segments.json keeps every file entry that still validates, and saving keeps them", () => {
  const good = {
    used: 5,
    segments: [{ id: 1, a: 1, b: 2, enabled: true }],
  };
  const read = cleanStore({
    files: {
      a: good,
      b: null,
      c: { used: "x", segments: "nonsense" },
      d: { segments: [{ id: 1, a: 3, b: 9 }] },
      e: 7,
    },
  });
  assert.deepEqual(Object.keys(read.files), ["a", "d"]);
  assert.equal(read.files["d"]!.used, 0);
  assert.deepEqual(cleanStore({ files: [] }), EMPTY_STORE);
  assert.deepEqual(cleanStore("nonsense"), EMPTY_STORE);
  // More files than kept, one of them damaged as given: no throw, the oldest go.
  const files: Record<string, unknown> = { broken: null };
  for (let i = 0; i < MAX_FILES; i++)
    files[`f${i}`] = { used: i, segments: good.segments };
  const store = remember({ files } as never, "new", [seg(1, 0, 1)], 10_000);
  assert.equal(Object.keys(store.files).length, MAX_FILES);
  assert.ok(store.files["new"]);
  const kept = remember(cleanStore({ files }), "new", [seg(1, 0, 1)], 10_000);
  assert.equal(Object.keys(kept.files).length, MAX_FILES);
  assert.ok(kept.files["f199"] && !kept.files["f0"]);
});

test("the chain read back from session storage is checked", () => {
  assert.deepEqual(readChain({ current: 3, pass: 2, done: true }), at(3, true));
  assert.deepEqual(readChain({ current: "x", pass: 0 }), IDLE);
  assert.deepEqual(readChain(undefined), IDLE);
});
