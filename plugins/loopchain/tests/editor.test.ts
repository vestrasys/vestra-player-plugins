import assert from "node:assert/strict";
import test from "node:test";
import {
  complete,
  nudgePoint,
  placeA,
  placeB,
  typePoint,
  viewOf,
  ZOOM_MIN,
} from "../editor.ts";

const none = { a: null, b: null };

test("A and B of a draft: B without A starts at 0, B too near A is refused, A past B clears B", () => {
  assert.deepEqual(placeA(none, 10.04, 300, false), {
    points: { a: 10, b: null },
    refused: false,
    note: null,
  });
  assert.deepEqual(placeB(none, 20, 300), {
    points: { a: 0, b: 20 },
    refused: false,
    note: null,
  });
  assert.deepEqual(placeB({ a: 10, b: null }, 10.3, 300), {
    points: { a: 10, b: null },
    refused: true,
    note: "b-early",
  });
  assert.deepEqual(placeA({ a: 10, b: 20 }, 19.8, 300, false), {
    points: { a: 19.8, b: null },
    refused: false,
    note: "b-cleared",
  });
  // A segment being edited keeps its B: the new A is refused instead.
  assert.deepEqual(placeA({ a: 10, b: 20 }, 19.8, 300, true), {
    points: { a: 10, b: 20 },
    refused: true,
    note: "a-late",
  });
});

test("a point is held inside the file and in tenths; the end never rounds past it", () => {
  assert.deepEqual(placeB({ a: 10, b: null }, 299.96, 299.96).points, {
    a: 10,
    b: 299.9,
  });
  assert.deepEqual(placeA(none, -3, 300, false).points, { a: 0, b: null });
});

test("typed times: outside the file or not a time is refused; inside is placed", () => {
  assert.equal(typePoint(none, "a", null, 300, false).note, "outside");
  assert.equal(typePoint(none, "a", 301, 300, false).note, "outside");
  assert.equal(typePoint(none, "a", -1, 300, false).note, "outside");
  assert.deepEqual(typePoint({ a: 5, b: null }, "b", 12.5, 300, false).points, {
    a: 5,
    b: 12.5,
  });
});

test("nudges move a point 0.1 s and stop at the file's ends and 0.5 s from the other point", () => {
  assert.deepEqual(nudgePoint({ a: 10, b: 20 }, "a", 0.1, 300), {
    a: 10.1,
    b: 20,
  });
  assert.deepEqual(nudgePoint({ a: 0, b: 20 }, "a", -0.1, 300), {
    a: 0,
    b: 20,
  });
  assert.deepEqual(nudgePoint({ a: 10, b: 10.5 }, "b", -0.1, 300), {
    a: 10,
    b: 10.5,
  });
  assert.deepEqual(nudgePoint({ a: 10, b: 10.5 }, "a", 0.1, 300), {
    a: 10,
    b: 10.5,
  });
  assert.deepEqual(nudgePoint({ a: 10, b: 300 }, "b", 0.1, 300), {
    a: 10,
    b: 300,
  });
  // Unset points do not move.
  assert.deepEqual(nudgePoint(none, "a", 0.1, 300), none);
});

test("complete: both points, at least 0.5 s apart", () => {
  assert.equal(complete(none), false);
  assert.equal(complete({ a: 10, b: null }), false);
  assert.equal(complete({ a: 10, b: 10.4 }), false);
  assert.equal(complete({ a: 10, b: 10.5 }), true);
});

test("the mini timeline's view: the whole file, or the neighbourhood of the segment edited", () => {
  assert.deepEqual(viewOf(600, null), { start: 0, end: 600, zoomed: false });
  // Four times a 5 s segment is under the least width: 20 s around it.
  assert.deepEqual(viewOf(600, { a: 100, b: 105 }), {
    start: 92.5,
    end: 112.5,
    zoomed: true,
  });
  assert.equal(ZOOM_MIN, 20);
  // Held inside the file at its start and end.
  assert.deepEqual(viewOf(600, { a: 0, b: 10 }), {
    start: 0,
    end: 40,
    zoomed: true,
  });
  assert.deepEqual(viewOf(600, { a: 595, b: 600 }), {
    start: 580,
    end: 600,
    zoomed: true,
  });
  // A segment that is most of the file: no zoom.
  assert.deepEqual(viewOf(60, { a: 10, b: 30 }), {
    start: 0,
    end: 60,
    zoomed: false,
  });
});
