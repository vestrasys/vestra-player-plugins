import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PlayerState } from "@vestra-player/sdk";
import { startPlugin, TestHost } from "@vestra-player/sdk/testing";
import activate, { fileKey, localPath, timing } from "../main.ts";
import { LEAD, MAX_SEGMENTS, TAIL } from "../chain.ts";

const directory = new URL("..", import.meta.url);
const realSleep = timing.sleep;
const realNow = timing.now;

async function withFiles(
  run: (paths: { a: string; b: string; data: string }) => Promise<void>,
) {
  const folder = await mkdtemp(join(tmpdir(), "loopchain-"));
  const a = join(folder, "lesson.mp4");
  const b = join(folder, "other.mp4");
  await writeFile(a, "not really a video");
  await writeFile(b, "another fake video");
  const data = join(folder, "data");
  await mkdir(data);
  try {
    await run({ a, b, data });
  } finally {
    timing.sleep = realSleep;
    timing.now = realNow;
    await rm(folder, { recursive: true, force: true });
  }
}

/** Polls until `check` holds: the plugin reads the file in between. */
async function until(host: TestHost, check: () => boolean, rounds = 400) {
  for (let i = 0; i < rounds && !check(); i++) await host.settle(10);
  assert.ok(check(), "condition not reached");
}

/** Open `path` as the player does: loading, then ready (`source.ready`) with a duration. */
function open(
  host: TestHost,
  path: string,
  state: { position?: number; paused?: boolean; duration?: number } = {},
) {
  host.openElsewhere(path, "loading");
  host.setSource({
    phase: "ready",
    duration: 300,
    position: 0,
    paused: false,
    ...state,
  });
}

const ranges = (host: TestHost) =>
  host.timeline.rangeLayers.get("zysilm.loopchain") ?? [];

/** The ends trigger's condition: its ranges as `[start, end]` pairs, its lead and parts; null while it waits on nothing. */
function armed(host: TestHost): {
  ranges: number[][];
  lead: number;
  parts: Record<string, unknown>[];
} | null {
  const kept = host.triggers.find((t) => t.trigger === "ends");
  if (!kept) return null;
  const parts = (kept.when as { all: Record<string, unknown>[] }).all;
  const position = parts.find((p) => "position" in p)?.position as {
    ranges: number[][];
    lead: number;
  };
  return { ranges: position.ranges, lead: position.lead, parts };
}

/**
 * The plugin's timer on a clock the test moves, together with the test
 * host's playback (`host.advance`): `play(ms)` plays that much real time,
 * stopping at each point where the trigger's condition can flip and at each
 * timer of the plugin, so every wake and every jump comes on time, through
 * the player's trigger path. `jumps` lists when each seek of the plugin
 * came and where it went.
 */
function clock(host: TestHost) {
  let now = 0;
  let waiting: { at: number; resolve: () => void }[] = [];
  const jumps: { at: number; to: number }[] = [];
  timing.now = () => now;
  timing.sleep = (ms) =>
    new Promise<void>((resolve) => waiting.push({ at: now + ms, resolve }));
  /** Milliseconds until the playhead reaches a boundary of the trigger's ranges. */
  function boundary() {
    const s = host.source;
    const kept = armed(host);
    if (!kept || s.phase !== "ready" || s.paused || s.position === null)
      return Infinity;
    let best = Infinity;
    for (const [start, end] of kept.ranges)
      for (const at of [start! - kept.lead, end!])
        if (at > s.position + 1e-9)
          best = Math.min(best, ((at - s.position) / s.rate) * 1000);
    return best;
  }
  let seen = host.seeks.length;
  async function settle() {
    await host.settle();
    for (; seen < host.seeks.length; seen++)
      jumps.push({ at: Math.round(now), to: host.seeks[seen]!.seconds });
  }
  async function play(ms: number) {
    const end = now + ms;
    for (;;) {
      await settle();
      const due = waiting.filter((w) => w.at <= now + 1e-6);
      if (due.length) {
        waiting = waiting.filter((w) => !due.includes(w));
        for (const w of due) w.resolve();
        continue;
      }
      if (now >= end - 1e-9) return;
      const next = Math.min(end, ...waiting.map((w) => w.at), now + boundary());
      const step = next - now;
      now = next;
      if (step > 0) await host.advance(step);
    }
  }
  return {
    play,
    settle,
    jumps,
    get now() {
      return now;
    },
    get waiting() {
      return waiting.length;
    },
  };
}

/** Add a segment from `a` to `b` as the user does: Set A here, Set B here, Add segment. */
async function markSegment(host: TestHost, a: number, b: number) {
  const count = rows(host).length;
  host.setSource({ position: a });
  await host.command("set-a").run();
  host.setSource({ position: b });
  await host.command("set-b").run();
  await until(host, () => host.mounted().props["can-add"] === true);
  await host.command("add").run();
  await until(host, () => rows(host).length === count + 1);
}

/**
 * The row at `index` played `n` times in a row: `n - 1` more segments with its times, placed right after it
 * (each segment plays once per round).
 */
async function playTimes(host: TestHost, index: number, n: number) {
  const row = rows(host)[index]!;
  const seconds = (t: string) =>
    t.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  for (let i = 1; i < n; i++) {
    await markSegment(host, seconds(row.a), seconds(row.b));
    host.mounted().emit("move", rows(host).at(-1)!.id, index + i);
    await host.settle();
  }
}

/** The editor's props: the points, the note, the mode. */
const editor = (host: TestHost) => {
  const p = host.mounted().props;
  return {
    a: p["point-a"] as string,
    b: p["point-b"] as string,
    note: p.note as string,
    editing: p.editing as boolean,
    canAdd: p["can-add"] as boolean,
  };
};

/** A time typed for an end of a listed segment, as the user does: click the row, type in A or B, Done. */
function typeEnd(host: TestHost, id: number, which: "a" | "b", typed: string) {
  const panel = host.mounted();
  panel.emit("select", id);
  panel.emit("type-point", which, typed);
  panel.emit("finish");
}

async function started(
  path: string,
  options: {
    data?: string;
    session?: TestHost["sessionStorage"];
    duration?: number;
  } = {},
) {
  const host = new TestHost();
  open(host, path, {
    paused: true,
    ...(options.duration ? { duration: options.duration } : {}),
  });
  const start: Parameters<typeof startPlugin>[1] = { directory, host };
  if (options.data) start.dataDirectory = options.data;
  if (options.session) start.sessionStorage = options.session;
  const run = await startPlugin(activate, start);
  await host.settle(20);
  return run;
}

/** Start the chain with playback running from `position`. */
async function switchOn(host: TestHost, position = 0) {
  host.setSource({ position, paused: false });
  await host.command("toggle").run();
  await until(host, () => host.seeks.length >= 1);
}

const rows = (host: TestHost) =>
  host.mounted().props.rows as {
    id: number;
    a: string;
    b: string;
    enabled: boolean;
    playing: boolean;
    selected: boolean;
  }[];
const to = (jumps: { to: number }[]) => jumps.map((j) => j.to);
/** The playhead is at `seconds` (the test host moves it in floating point). */
const atPosition = (host: TestHost, seconds: number) =>
  assert.ok(
    Math.abs(host.source.position! - seconds) < 1e-6,
    `at ${host.source.position}, not ${seconds}`,
  );
/** A user action through the player's own commands (it makes a state read before it stale, as in the player). */
const user = (host: TestHost, id: string) =>
  host.coreCommands.get(`host/${id}`)!.run();
/** The user seeks by `seconds` with the player's own step seek. */
async function userSeek(host: TestHost, seconds: number) {
  host.stepSeek = Math.abs(seconds);
  await user(host, seconds >= 0 ? "seek-forward" : "seek-backward");
}

test("a local path is read from the player's source; addresses and relative paths are not", () => {
  assert.equal(localPath("relative.mp4"), null);
  assert.equal(localPath("https://example.com/v.mp4"), null);
  assert.equal(localPath(null), null);
  const absolute = join(tmpdir(), "v.mp4");
  assert.equal(localPath(absolute), absolute);
});

test("the key of a source: an address by itself, a file by its real path whatever its letter case", async () => {
  await withFiles(async ({ a }) => {
    const state = (source: string, extra: Partial<PlayerState> = {}) =>
      ({ kind: "media", source, duration: 100, ...extra }) as PlayerState;
    const url = "https://example.com/talk.mp4";
    assert.equal(
      await fileKey(state(url)),
      createHash("sha256").update(`url|${url}`).digest("hex"),
    );
    assert.notEqual(
      await fileKey(state(url)),
      await fileKey(state("https://example.com/other.mp4")),
    );
    // No length (a live stream), or a generated stream: nothing is kept.
    assert.equal(await fileKey(state(url, { duration: null })), null);
    assert.equal(await fileKey(state(url, { kind: "stream" })), null);
    const key = await fileKey(state(a));
    assert.ok(key);
    // Windows and macOS file systems ignore case: the same file under another spelling has the same key.
    if (process.platform === "win32" || process.platform === "darwin")
      assert.equal(await fileKey(state(a.toUpperCase())), key);
  });
});

test("at start: Play Segments is off, the Loops tab is mounted, nothing is armed and nothing keeps the plugin running", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    assert.equal(host.command("toggle").state.checked, false);
    assert.equal(host.mounted().slot, "sidebar");
    assert.equal(host.mounted().props.on, false);
    assert.deepEqual(host.triggers, []);
    assert.equal(host.seeks.length, 0);
    // No default keys: the built-in A-B loop owns [ ] { } \.
    assert.deepEqual(host.conflicts, []);
    // In the palette under "Loop Chain", outside the main menu, without default keys.
    for (const id of [
      "toggle",
      "repeat-all",
      "set-a",
      "set-b",
      "add",
      "clear-a",
      "clear-b",
      "undo",
      "tab",
    ]) {
      const command = host.command(id);
      assert.deepEqual(command.declaration.bindings ?? [], [], id);
      assert.deepEqual(command.display.path, [], id);
      assert.equal(command.display.category, "Loop Chain", id);
    }
    // With the tab in the background nothing keeps it running.
    host.mountOther("sidebar", "vestra.playlist", { title: "Playlist" });
    host.selectTab("vestra.playlist");
    await host.settle(20);
    assert.deepEqual(host.keepsRunning, []);
    await stop();
  });
});

test("the point editor: Set A here, Set B here, nudges, typed times and Add segment; drawn on the seek bar and saved", async () => {
  await withFiles(async ({ a, data }) => {
    const { host, stop } = await started(a, { data });
    const panel = host.mounted();
    assert.deepEqual(editor(host), {
      a: "",
      b: "",
      note: "",
      editing: false,
      canAdd: false,
    });
    assert.equal(host.command("add").state.enabled, false);
    // A only: shown in the editor, as a marker on the seek bar, and on the mini timeline.
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    assert.equal(editor(host).a, "0:10.0");
    assert.deepEqual(
      host.timeline.layers
        .get("zysilm.loopchain")
        ?.map((m) => [m.time, m.kind]),
      [[10, "marker"]],
    );
    assert.ok((panel.props["a-at"] as number) > 0);
    // B too early: refused, said next to the fields; A stays.
    host.setSource({ position: 10.3 });
    await host.command("set-b").run();
    assert.equal(editor(host).note, "b-early");
    assert.equal(editor(host).b, "");
    host.setSource({ position: 20 });
    await host.command("set-b").run();
    assert.deepEqual(
      [editor(host).b, editor(host).note, editor(host).canAdd],
      ["0:20.0", "", true],
    );
    assert.equal(panel.props["draft-span"], true);
    // Nudges: 0.1 s, held inside the file and 0.5 s apart.
    panel.emit("nudge", "a", -1);
    panel.emit("nudge", "b", 1);
    await host.settle();
    assert.deepEqual([editor(host).a, editor(host).b], ["0:09.9", "0:20.1"]);
    // A typed time: outside the video refused (the field stays open with its ring), inside placed.
    panel.emit("type-point", "b", "9:00");
    await host.settle();
    assert.deepEqual(
      [editor(host).note, panel.props.invalid],
      ["outside", "b"],
    );
    panel.emit("type-point", "b", "0:20");
    await host.settle();
    assert.deepEqual(
      [editor(host).b, editor(host).note, panel.props.invalid],
      ["0:20.0", "", ""],
    );
    // Add segment: the list has it, the editor is empty again.
    await host.command("add").run();
    await until(host, () => rows(host).length === 1);
    assert.deepEqual(editor(host), {
      a: "",
      b: "",
      note: "",
      editing: false,
      canAdd: false,
    });
    assert.deepEqual(host.timeline.layers.get("zysilm.loopchain") ?? [], []);
    // B first: A is the start of the video, as in the Playback panel's A-B Loop.
    host.setSource({ position: 60 });
    await host.command("set-b").run();
    assert.deepEqual([editor(host).a, editor(host).b], ["0:00.0", "1:00.0"]);
    // A at or after B in a draft clears B.
    host.setSource({ position: 61 });
    await host.command("set-a").run();
    assert.deepEqual(
      [editor(host).a, editor(host).b, editor(host).note],
      ["1:01.0", "", "b-cleared"],
    );
    host.setSource({ position: 75 });
    await host.command("set-b").run();
    await host.command("add").run();
    await until(host, () => rows(host).length === 2);
    assert.deepEqual(
      rows(host).map((r) => [r.a, r.b, r.enabled]),
      [
        ["0:09.9", "0:20.0", true],
        ["1:01.0", "1:15.0", true],
      ],
    );
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end, r.style]),
      [
        [9.9, 20, "region"],
        [61, 75, "region"],
      ],
    );
    assert.ok(host.osd.includes("Segment 1 added: 0:09.9 – 0:20.0"));
    await stop();
    const saved = JSON.parse(
      await readFile(join(data, "segments.json"), "utf8"),
    );
    const [entry] = Object.values(saved.files) as { segments: unknown[] }[];
    assert.deepEqual(entry!.segments, [
      { id: 1, a: 9.9, b: 20, enabled: true },
      { id: 2, a: 61, b: 75, enabled: true },
    ]);
  });
});

test("the point editor: × clears a point; the palette's Clear and Add say why they cannot run", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    assert.equal(host.command("clear-a").state.enabled, false);
    assert.equal(host.command("clear-a").state.reason, "No start point set");
    assert.equal(host.command("add").state.reason, "Set A and B first");
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    host.setSource({ position: 20 });
    await host.command("set-b").run();
    await host.command("clear-a").run();
    assert.deepEqual(
      [editor(host).a, editor(host).b, editor(host).canAdd],
      ["", "0:20.0", false],
    );
    host.mounted().emit("clear-point", "b");
    await host.settle();
    assert.deepEqual([editor(host).a, editor(host).b], ["", ""]);
    assert.deepEqual(host.timeline.layers.get("zysilm.loopchain") ?? [], []);
    await stop();
  });
});

test("another file while a segment is drafted drops the draft", async () => {
  await withFiles(async ({ a, b }) => {
    const { host, stop } = await started(a);
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    assert.equal(editor(host).a, "0:10.0");
    open(host, b, { position: 30, paused: true });
    await until(host, () => editor(host).a === "");
    // Set A here is a new start in the new file.
    await host.command("set-a").run();
    assert.equal(editor(host).a, "0:30.0");
    assert.deepEqual(rows(host), []);
    await stop();
  });
});

test("a click on a row edits that segment with the same editor; Done or Esc goes back to a new segment", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    // A draft kept aside while a row is edited.
    host.setSource({ position: 100 });
    await host.command("set-a").run();
    const panel = host.mounted();
    panel.emit("select", rows(host)[1]!.id);
    await host.settle();
    assert.deepEqual(editor(host), {
      a: "0:30.0",
      b: "0:40.0",
      note: "",
      editing: true,
      canAdd: false,
    });
    assert.equal(panel.props["edit-number"], 2);
    assert.equal(rows(host)[1]!.selected, true);
    // The seek bar shows the edited segment in the accent.
    assert.deepEqual(
      ranges(host).map((r) => r.style),
      ["region", "selection"],
    );
    assert.equal(
      host.command("add").state.reason,
      "Click Done to finish editing first",
    );
    assert.equal(
      host.command("clear-a").state.reason,
      "A segment being edited keeps both points",
    );
    // Set A here and a nudge change the segment at once.
    host.setSource({ position: 32 });
    await host.command("set-a").run();
    panel.emit("nudge", "b", 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await host.settle();
    assert.deepEqual(rows(host)[1]!.a, "0:32.0");
    assert.deepEqual(rows(host)[1]!.b, "0:40.1");
    // A start too near the end is refused (the segment keeps its end), said next to the fields.
    host.setSource({ position: 39.9 });
    await host.command("set-a").run();
    assert.deepEqual(
      [rows(host)[1]!.a, editor(host).note],
      ["0:32.0", "a-late"],
    );
    // Dragging its end on the zoomed mini timeline: the place is in the part shown.
    assert.equal(panel.props.zoomed, true);
    panel.emit("edge-moved", "b", 1);
    await host.settle();
    assert.ok(Number.parseFloat(rows(host)[1]!.b.split(":")[1]!) > 40.1);
    // Done: the draft is back.
    panel.emit("finish");
    await host.settle();
    assert.deepEqual(
      [editor(host).editing, editor(host).a, panel.props.zoomed],
      [false, "1:40.0", false],
    );
    // A click on a bar of the mini timeline edits that segment too; Esc (the tab's finish) ends it.
    panel.emit("select", rows(host)[0]!.id);
    await host.settle();
    assert.equal(editor(host).a, "0:10.0");
    panel.emit("finish");
    await host.settle();
    assert.equal(editor(host).editing, false);
    // Deleting the edited segment ends editing; another file does too.
    panel.emit("select", rows(host)[1]!.id);
    await host.settle();
    assert.equal(editor(host).editing, true);
    panel.emit("remove", rows(host)[1]!.id);
    await host.settle();
    assert.equal(editor(host).editing, false);
    panel.emit("select", rows(host)[0]!.id);
    await host.settle();
    open(host, a, { paused: true });
    await until(host, () => editor(host).editing === false);
    await stop();
  });
});

test("the tab's switches: Play segments and Repeat all follow the commands, and editing does not stop playing", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    const panel = host.mounted();
    host.setSource({ position: 0, paused: false });
    panel.emit("set-on", true);
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 10);
    assert.equal(panel.props.on, true);
    assert.equal(host.command("toggle").state.checked, true);
    panel.emit("set-repeat-all", true);
    await host.settle();
    assert.equal(panel.props["repeat-all"], true);
    assert.equal(host.command("repeat-all").state.checked, true);
    // The tab's own switches say nothing on the video; the commands do.
    assert.ok(!host.osd.includes("Play Segments: On"));
    await host.command("repeat-all").run();
    await host.settle();
    assert.equal(panel.props["repeat-all"], false);
    assert.equal(host.osd.at(-1), "Repeat All: Off");
    // Editing a segment while the chain plays: the chain stays on and keeps its ends armed.
    panel.emit("select", rows(host)[1]!.id);
    panel.emit("nudge", "a", -1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await host.settle();
    assert.equal(panel.props.on, true);
    assert.deepEqual(armed(host)!.ranges, [
      [20, 20 + TAIL],
      [40, 40 + TAIL],
    ]);
    panel.emit("set-on", false);
    await until(host, () => armed(host) === null);
    assert.equal(panel.props.on, false);
    await stop();
  });
});

test("the mini timeline: every segment, the playing one, chapters", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    await markSegment(host, 14, 18);
    await playTimes(host, 0, 3);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(1000);
    const panel = host.mounted();
    assert.deepEqual(
      (panel.props.bars as { a: number; b: number }[]).map((b) => [b.a, b.b]),
      [
        [10 / 300, 14 / 300],
        [10 / 300, 14 / 300],
        [10 / 300, 14 / 300],
        [14 / 300, 18 / 300],
      ],
    );
    assert.equal(panel.props["status-segment"], 1);
    // The second copy of the segment: the second row.
    await time.play(4000);
    assert.equal(panel.props["status-segment"], 2);
    await stop();
  });
});

test("Play Segments on: the first enabled segment starts, the ends are armed, and the jumps follow list order", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 50, 60);
    await markSegment(host, 10, 14);
    await markSegment(host, 100, 110);
    // The second row twice in a row (two rows); the last is deactivated.
    await playTimes(host, 1, 2);
    host.mounted().emit("set-enabled", rows(host)[3]!.id, false);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    assert.equal(host.seeks[0]!.seconds, 50);
    assert.equal(host.osd.at(-1), "Play Segments: On");
    assert.deepEqual(armed(host)!.ranges, [
      [14, 14 + TAIL],
      [60, 60 + TAIL],
    ]);
    assert.equal(armed(host)!.lead, LEAD);
    // Never while the player's own A-B loop is set.
    assert.ok(JSON.stringify(armed(host)!.parts).includes("looping"));
    // The deactivated third segment is not on the seek bar.
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.style]),
      [
        [50, "selection"],
        [10, "region"],
        [10, "region"],
      ],
    );
    // Standby between the jumps: the player wakes the plugin before the end of segment 1 (at 60).
    await time.play((60 - LEAD - 50) * 1000 - 100);
    await host.park();
    await time.play(60_000);
    // At 60 to segment 2 (10 s), 4 s later back to it, 4 s later a pause: segment 3 is deactivated.
    assert.deepEqual(time.jumps, [
      { at: 0, to: 50 },
      { at: 10_000, to: 10 },
      { at: 14_000, to: 10 },
    ]);
    assert.equal(host.source.paused, true);
    atPosition(host, 14);
    // Done: nothing more is watched.
    await until(host, () => armed(host) === null);
    await stop();
  });
});

test("segments a moment apart (one added at the end of the other), each twice: every one plays, then a pause", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 13.2, 16);
    await markSegment(host, 40, 43);
    await playTimes(host, 0, 2);
    await playTimes(host, 2, 2);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(30_000);
    assert.deepEqual(to(time.jumps), [10, 10, 13.2, 13.2, 40]);
    assert.deepEqual(
      time.jumps.map((j) => j.at),
      [0, 3000, 6000, 8800, 11_600],
    );
    assert.equal(host.source.paused, true);
    atPosition(host, 43);
    await stop();
  });
});

test("segments end to start (no gap) and a 0.3 s gap, with Repeat All and in another order: the chain keeps its order", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 20, 22);
    await markSegment(host, 22, 24);
    await markSegment(host, 24.3, 26);
    // The list order: 3, 1, 2 (the timeline order is 1, 2, 3).
    host.mounted().emit("move", rows(host)[2]!.id, 0);
    await host.command("repeat-all").run();
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(20_000);
    // 24.3 → 26, then 20 → 22, 22 → 24, back to 24.3 (Repeat All), and on.
    assert.deepEqual(
      to(time.jumps).slice(0, 7),
      [24.3, 20, 22, 24.3, 20, 22, 24.3],
    );
    assert.deepEqual(
      time.jumps.slice(0, 5).map((j) => Math.round(j.at)),
      [0, 1700, 3700, 5700, 7400],
    );
    assert.equal(host.source.paused, false);
    await stop();
  });
});

test("a seek of the user just past a segment's end does not count as reaching it", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    // Playing segment 1; the user seeks from 19.8 to 20.3, just past its end, while the plugin waits for it.
    await time.play(9800);
    assert.equal(time.waiting, 1);
    await userSeek(host, 0.5);
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10]);
    // From outside every segment, from 20.3, right after the end: also nothing.
    await userSeek(host, -0.5);
    await userSeek(host, 0.5);
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10]);
    // Playback runs into segment 2: its end is reached, the last, so a pause.
    await time.play(40_000);
    assert.deepEqual(to(time.jumps), [10]);
    assert.equal(host.source.paused, true);
    atPosition(host, 60);
    await stop();
  });
});

test("a seek of the user into another segment: its end continues the chain from that segment, through the trigger", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    await markSegment(host, 100, 110);
    await playTimes(host, 1, 2);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(2000);
    // At 12 the user seeks to 55, inside segment 2.
    await userSeek(host, 43);
    await time.play(40_000);
    // 2 plays its second time from 50, then 3, then a pause at 110.
    assert.deepEqual(time.jumps, [
      { at: 0, to: 10 },
      { at: 7000, to: 50 },
      { at: 17_000, to: 100 },
    ]);
    assert.equal(host.source.paused, true);
    atPosition(host, 110);
    await stop();
  });
});

test("more than 1000 jumps in a row: a short segment with Repeat All goes on, and stops with the switch", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 10.5);
    await host.command("repeat-all").run();
    // Each timer of the plugin plays its time at once (the test host's clock would take minutes for 1000 rounds).
    // After JUMPS jumps the next timer holds until the switch is off: the count does not depend on the
    // machine's speed, and the test host goes idle there, so its waits end (they wait for no request in
    // flight, which a chain running freely never gives).
    const JUMPS = 1100;
    let timers = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    timing.sleep = async (ms) => {
      timers++;
      if (host.seeks.length >= JUMPS) await held;
      // A turn of the event loop, as a timer gives.
      else await new Promise((resolve) => setImmediate(resolve));
      const s = host.source;
      if (s.phase === "ready" && !s.paused)
        host.setSource({ position: s.position! + (s.rate * ms) / 1000 });
    };
    await switchOn(host, 9.9);
    await until(host, () => host.seeks.length >= JUMPS);
    assert.equal(host.seeks.length, JUMPS);
    assert.equal(host.source.paused, false);
    assert.ok(host.seeks.every((seek) => seek.seconds === 10));
    // One wait per jump: no loop runs without waiting for playback to cross the end.
    assert.ok(
      timers <= host.seeks.length + 2,
      `${timers} timers for ${host.seeks.length} jumps`,
    );
    // Still running: the wait for the next end is armed.
    assert.notEqual(armed(host), null);
    await host.command("toggle").run();
    // Playback goes on past the end the chain was waiting for: no jump comes.
    release();
    await host.settle(50);
    const count = host.seeks.length;
    await host.settle(200);
    assert.equal(count, JUMPS);
    assert.equal(host.seeks.length, count);
    assert.equal(armed(host), null);
    await stop();
  });
});

test("a pause during the wait: no jump; after the pause the end is reached once", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    await time.play(9000);
    await user(host, "play-pause");
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10]);
    atPosition(host, 19);
    await user(host, "play-pause");
    await time.play(2000);
    assert.deepEqual(time.jumps.slice(1), [{ at: 15_000, to: 50 }]);
    await stop();
  });
});

test("a speed change during the wait: the jump still comes once, at the end; the lead follows the speed", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    await time.play(8500);
    for (let i = 0; i < 10; i++) await user(host, "rate-up"); // 2×
    await until(host, () => armed(host)?.lead === 2 * LEAD);
    await time.play(3000);
    assert.deepEqual(to(time.jumps), [10, 50]);
    // From 18.5 at 2×: the end 0.75 s later.
    assert.equal(time.jumps[1]!.at, 9250);
    await stop();
  });
});

test("another file during the wait: no jump in it", async () => {
  await withFiles(async ({ a, b }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    await time.play(9000);
    open(host, b, { position: 19, paused: false });
    await until(host, () => rows(host).length === 0);
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10]);
    await stop();
  });
});

test("the playing segment deactivated, deleted or given another end during the wait", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    // Its end moved earlier while the plugin waits for 20: the jump comes at the new end.
    await time.play(9000);
    typeEnd(host, rows(host)[0]!.id, "b", "0:19.5");
    await time.play(2000);
    assert.deepEqual(time.jumps.slice(1), [{ at: 9500, to: 50 }]);
    // Segment 2 playing, deactivated during the wait: playback goes on past its end.
    await time.play(8000);
    host.mounted().emit("set-enabled", rows(host)[1]!.id, false);
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10, 50]);
    assert.equal(host.source.paused, false);
    // Back on and replayed from it (a double click), then deleted during the wait.
    host.mounted().emit("set-enabled", rows(host)[1]!.id, true);
    host.mounted().emit("seek-to", rows(host)[1]!.id);
    await time.play(9000);
    assert.deepEqual(to(time.jumps), [10, 50, 50]);
    host.mounted().emit("remove", rows(host)[1]!.id);
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10, 50, 50]);
    assert.equal(host.source.paused, false);
    await stop();
  });
});

test("a segment that ends at the end of the file repeats whether the plugin's timer or the end of the file comes first", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await playTimes(host, 0, 3);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    // First pass: the timer comes first.
    await time.play(10_000);
    assert.deepEqual(to(time.jumps), [290, 290]);
    // Second pass: the file ends a little before the timer, as when the player's last frame is early.
    await time.play(9990);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    await time.play(100);
    assert.deepEqual(to(time.jumps), [290, 290, 290]);
    assert.equal(host.source.phase, "ready");
    assert.equal(host.source.paused, false);
    // Third pass, the last: the end pauses, and nothing more.
    await time.play(10_000);
    assert.deepEqual(to(time.jumps), [290, 290, 290]);
    assert.equal(host.source.paused, true);
    await stop();
  });
});

test("with a next item in the playlist, a segment ending at the end of the file jumps a moment before it, so the chain keeps the file", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await playTimes(host, 0, 3);
    await host.settle(20);
    // The playlist has a next item: at the end of the file the player would open it.
    host.sequence = { canNext: true, canPrevious: false };
    host.setSource({
      position: 0,
      sequence: { next: true, previous: false },
    } as never);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    // The jump comes END_MARGIN (0.25 s) before the end; the file never ends.
    assert.deepEqual(time.jumps, [
      { at: 0, to: 290 },
      { at: 9750, to: 290 },
    ]);
    assert.equal(host.source.phase, "ready");
    // The stored end is unchanged.
    assert.equal(rows(host)[0]!.b, "5:00.0");
    // The last pass pauses there, before the end of the file, so the playlist does not move on.
    await time.play(20_000);
    assert.equal(host.source.paused, true);
    assert.equal(host.source.phase, "ready");
    await stop();
  });
});

test("after the chain ended, Play starts it again; Play after a seek into a segment goes on from that segment; a double click plays", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    await markSegment(host, 20, 24);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    // Ended: paused at the end of the last segment.
    assert.deepEqual(to(time.jumps), [10, 20]);
    assert.equal(host.source.paused, true);
    // Play: from the first active segment again.
    await user(host, "play-pause");
    await time.play(100);
    assert.deepEqual(to(time.jumps), [10, 20, 10]);
    await time.play(10_000);
    assert.equal(host.source.paused, true);
    // A seek into segment 2, then Play: on from there, and the pause after it (its last one).
    await userSeek(host, -2.5);
    await user(host, "play-pause");
    await time.play(5000);
    assert.deepEqual(to(time.jumps), [10, 20, 10, 20]);
    assert.equal(host.source.paused, true);
    atPosition(host, 24);
    // A double click on a row: playback goes there and plays.
    host.mounted().emit("seek-to", rows(host)[0]!.id);
    await time.play(100);
    assert.deepEqual(to(time.jumps).at(-1), 10);
    assert.equal(host.source.paused, false);
    await stop();
  });
});

const near = (host: TestHost, seconds: number) =>
  assert.ok(
    Math.abs(host.source.position! - seconds) < 0.3,
    `at ${host.source.position}, not ${seconds}`,
  );

const nextItem = async (host: TestHost, on: boolean) => {
  host.sequence = { canNext: on, canPrevious: false };
  host.setSource({ sequence: { next: on, previous: false } } as never);
  await host.settle(20);
};

test("ended a moment before the end of the file (a next item in the playlist): Play starts the chain again", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await nextItem(host, true);
    const time = clock(host);
    await switchOn(host);
    await time.play(12_000);
    assert.equal(host.source.paused, true);
    near(host, 299.75);
    await user(host, "play-pause");
    await time.play(3000);
    assert.deepEqual(to(time.jumps), [290, 290]);
    assert.equal(host.source.phase, "ready");
    await stop();
  });
});

test("after the chain ended, a double click on a deactivated row plays that row, and Play there is not taken over", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    await markSegment(host, 50, 60);
    host.mounted().emit("set-enabled", rows(host)[1]!.id, false);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    assert.equal(host.source.paused, true);
    host.mounted().emit("seek-to", rows(host)[1]!.id);
    await time.play(3000);
    assert.deepEqual(to(time.jumps), [10, 50]);
    assert.equal(host.source.paused, false);
    near(host, 53);
    await stop();
  });
});

test("after the chain ended, Play elsewhere plays on from there; a segment reached later is picked up at its end", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    await markSegment(host, 120, 122);
    host.mounted().emit("set-enabled", rows(host)[1]!.id, false);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(6000);
    assert.deepEqual(to(time.jumps), [10]);
    assert.equal(host.source.paused, true);
    // A segment added while paused there plays nothing at once.
    host.setSource({ position: 100 });
    await host.command("set-a").run();
    host.setSource({ position: 104 });
    await host.command("set-b").run();
    await host.command("add").run();
    await time.play(500);
    assert.deepEqual(to(time.jumps), [10]);
    assert.equal(host.source.paused, true);
    // Play at 98, outside every active segment: no jump back to segment 1; the end of segment 3 (100–104) is
    // picked up, and as the last active segment it ends the chain there.
    await userSeek(host, -6);
    await user(host, "play-pause");
    await time.play(1000);
    assert.deepEqual(to(time.jumps), [10]);
    near(host, 99);
    await time.play(6000);
    assert.equal(host.source.paused, true);
    near(host, 104);
    await stop();
  });
});

test("after the chain ended, the built-in A-B loop plays undisturbed, and clearing it while playing makes no jump", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    const time = clock(host);
    await switchOn(host);
    await time.play(6000);
    host.setSource({ loop: { a: 100, b: 110 } } as never);
    await userSeek(host, 86);
    await user(host, "play-pause");
    await time.play(2000);
    host.setSource({ loop: null } as never);
    await time.play(2000);
    assert.deepEqual(to(time.jumps), [10]);
    assert.equal(host.source.paused, false);
    await stop();
  });
});

test("a next item that appears in the last moments of the file still moves the end of that pass", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await playTimes(host, 0, 2);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(9000);
    await nextItem(host, true);
    await time.play(3000);
    // The jump comes 0.25 s before the end of the file, though the playlist changed after the wait began.
    assert.deepEqual(time.jumps, [
      { at: 0, to: 290 },
      { at: 9750, to: 290 },
    ]);
    assert.equal(host.source.phase, "ready");
    // The playlist loses it again: the end is the end of the file once more, and the chain then pauses there.
    await nextItem(host, false);
    await time.play(12_000);
    assert.equal(host.source.paused, true);
    await stop();
  });
});

test("held ‹ › on a listed segment: the fields follow every step, the seek bar and the watched ends once the steps pause", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    const panel = host.mounted();
    const id = rows(host)[0]!.id;
    panel.emit("select", id);
    await host.settle(20);
    const before = JSON.stringify(ranges(host));
    // Steps as a held button sends them, every 60 ms.
    for (let i = 0; i < 5; i++) {
      panel.emit("nudge", "b", 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.equal(host.mounted().props["point-b"], "0:14.5");
    assert.equal(rows(host)[0]!.b, "0:14.5");
    assert.equal(JSON.stringify(ranges(host)), before);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await host.settle(20);
    assert.notEqual(JSON.stringify(ranges(host)), before);
    assert.ok(JSON.stringify(ranges(host)).includes("14.5"));
    panel.emit("finish");
    await host.settle(20);
    await stop();
  });
});

test("the player's A-B loop set at the chain's stop: Play plays the loop; cleared while playing, no jump then, and the chain takes over at the next end", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    await markSegment(host, 20, 24);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    assert.deepEqual(to(time.jumps), [10, 20]);
    assert.equal(host.source.paused, true);
    atPosition(host, 24);
    // The built-in loop set where the chain stopped, then Play: the loop plays, the tab says the segments wait.
    host.setSource({ loop: { a: 24, b: 30 } } as never);
    await host.settle();
    assert.equal(host.mounted().props["loop-waiting"], true);
    await user(host, "play-pause");
    await time.play(1000);
    assert.deepEqual(to(time.jumps), [10, 20]);
    // Cleared while playing: nothing jumps at that moment.
    host.setSource({ loop: null } as never);
    await time.play(500);
    assert.deepEqual(to(time.jumps), [10, 20]);
    assert.equal(host.mounted().props["loop-waiting"], false);
    // A seek back into segment 1: its end continues the chain (to segment 2), as during a running chain.
    host.setSource({ position: 12 });
    await time.play(2500);
    assert.deepEqual(to(time.jumps), [10, 20, 20]);
    await stop();
  });
});

test("a draft with both points zooms the small timeline as editing does, and its flags drag", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    host.setSource({ position: 100 });
    await host.command("set-a").run();
    assert.equal(panel.props.zoomed, false);
    host.setSource({ position: 100.5 });
    await host.command("set-b").run();
    await host.settle();
    assert.equal(panel.props.zoomed, true);
    // B dragged to the right end of the part shown.
    panel.emit("edge-moved", "b", 1);
    await host.settle();
    assert.ok(Number.parseFloat(editor(host).b.split(":")[1]!) > 40.5);
    await stop();
  });
});

test("a draft flag dragged onto the other one stops 0.5 s from it, as when editing", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    host.setSource({ position: 50 });
    await host.command("set-a").run();
    host.setSource({ position: 60 });
    await host.command("set-b").run();
    await host.settle();
    // A dragged to the right end of the part shown, past B.
    panel.emit("edge-moved", "a", 1);
    await host.settle();
    assert.deepEqual([editor(host).a, editor(host).b], ["0:59.5", "1:00.0"]);
    assert.equal(panel.props.zoomed, true);
    // B dragged to the left end, before A.
    panel.emit("edge-moved", "b", 0);
    await host.settle();
    assert.deepEqual([editor(host).a, editor(host).b], ["0:59.5", "1:00.0"]);
    await stop();
  });
});

test("a click then a double click on the same row: the selection that went out is undone by the play", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 14);
    const panel = host.mounted();
    // The delayed edit fired, and the double click's play follows at once.
    panel.emit("select", rows(host)[0]!.id);
    panel.emit("seek-to", rows(host)[0]!.id);
    await host.settle();
    assert.equal(editor(host).editing, false);
    await stop();
  });
});

test("a refusal by a button loses its red edge after 3 s, and the same reason is not said twice within 2 s", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    host.setSource({ position: 10.2 });
    const said = host.osd.length;
    await host.command("set-b").run();
    await host.command("set-b").run();
    assert.equal(panel.props.invalid, "b");
    assert.equal(host.osd.length, said + 1);
    await new Promise((resolve) => setTimeout(resolve, 3200));
    await host.settle();
    assert.deepEqual([panel.props.invalid, editor(host).note], ["", ""]);
    await stop();
  });
});

test("a typed refusal after a button's refusal keeps its red edge: the button's timer does not clear it", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    host.setSource({ position: 10.2 });
    await host.command("set-b").run();
    assert.equal(panel.props.invalid, "b");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    panel.emit("type-point", "b", "abc");
    await host.settle();
    assert.deepEqual([panel.props.invalid, editor(host).note], ["b", "format"]);
    // Past the button's 3 s: the typed refusal is still shown.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await host.settle();
    assert.deepEqual([panel.props.invalid, editor(host).note], ["b", "format"]);
    await stop();
  });
});

test("a refused point marks its field and is said on the video; closing the field clears the mark", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    panel.emit("type-point", "a", "150:00");
    await host.settle();
    assert.deepEqual(
      [editor(host).note, panel.props.invalid],
      ["outside", "a"],
    );
    assert.equal(host.osd.at(-1), "Type a time inside the video, like 1:15.5");
    // Esc (or a click elsewhere) closes the field: the mark goes with it.
    panel.emit("typing-cancelled");
    await host.settle();
    assert.deepEqual([editor(host).note, panel.props.invalid], ["", ""]);
    // Set B here too near A: refused at the B field and on the video.
    host.setSource({ position: 10 });
    await host.command("set-a").run();
    host.setSource({ position: 10.2 });
    await host.command("set-b").run();
    assert.deepEqual(
      [editor(host).note, panel.props.invalid],
      ["b-early", "b"],
    );
    assert.equal(host.osd.at(-1), "B must be at least 0.5 s after A");
    await stop();
  });
});

test("an unset point can be typed (B before A included, full-width colon too), and Undo Delete Segment is always in the palette", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    const panel = host.mounted();
    host.setSource({ position: 100 });
    await host.command("set-a").run();
    // Playback is before A: Set B there is refused, but B can be typed.
    host.setSource({ position: 20 });
    panel.emit("type-point", "b", "1：50");
    await host.settle();
    assert.deepEqual([editor(host).a, editor(host).b], ["1:40.0", "1:50.0"]);
    // Undo Delete Segment: listed with a reason while there is nothing to undo, enabled after a delete.
    assert.equal(host.command("undo").state.enabled, false);
    assert.ok(
      JSON.stringify(host.command("undo").state.reason).includes(
        "No segment deleted",
      ),
    );
    await host.command("add").run();
    await host.settle();
    panel.emit("remove", rows(host)[0]!.id);
    await host.settle();
    assert.equal(host.command("undo").state.enabled, true);
    await stop();
  });
});

test("a seek of the user to the end of the file does not count as reaching the end of a segment there", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 290, 300);
    await playTimes(host, 1, 2);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(2000);
    // At 12 the user seeks to the end of the file.
    await userSeek(host, 288);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    await time.play(1000);
    assert.deepEqual(to(time.jumps), [10]);
    // Within a segment's last stretch too, after the trigger saw playback on its way there: from 298 to the end.
    host.mounted().emit("seek-to", rows(host)[1]!.id);
    await time.play(8000);
    await userSeek(host, 2);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    await time.play(1000);
    assert.deepEqual(to(time.jumps), [10, 290]);
    await stop();
  });
});

test("woken too late to look before the end of the file: playback that ran into it still counts, a seek of the user does not", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await playTimes(host, 0, 3);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    assert.deepEqual(to(time.jumps), [290, 290]);
    // Second pass: in standby at 295; the player plays on to the end before the plugin runs again.
    await time.play(5000);
    await host.park();
    await host.advance(5000);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    await time.play(100);
    assert.deepEqual(to(time.jumps), [290, 290, 290]);
    assert.equal(host.source.phase, "ready");
    // Third pass: in standby again; the trigger saw playback on its way, then the user moved to the end.
    await time.play(5000);
    await host.park();
    await host.advance(4000);
    await userSeek(host, 1);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    await time.play(3000);
    assert.deepEqual(to(time.jumps), [290, 290, 290]);
    assert.equal(host.source.phase, "ended");
    await stop();
  });
});

test("the end of the file after the timer already started the next pass changes nothing", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 290, 300);
    await playTimes(host, 0, 2);
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    // The timer jumped back for the second pass; a late "ended" of the first pass arrives.
    assert.deepEqual(to(time.jumps), [290, 290]);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    host.setSource({ phase: "ready", position: 290.1, paused: false });
    await time.play(100);
    // Still playing the second copy: shown as playing, not done.
    assert.equal(host.source.paused, false);
    assert.deepEqual(
      ranges(host).map((r) => r.style),
      ["region", "selection"],
    );
    await stop();
  });
});

test("the plugin stopped while it waits for an end: the wait ends quietly", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    const time = clock(host);
    await switchOn(host);
    await time.play(9000);
    assert.equal(time.waiting, 1);
    const stopping = stop();
    await time.play(2000);
    await stopping;
    assert.deepEqual(host.loggedErrors, []);
  });
});

test("an address keeps its saved segments past the length reported now; the seek bar holds them inside it", async () => {
  await withFiles(async ({ data }) => {
    const url = "https://example.com/talk.mp4";
    const key = createHash("sha256").update(`url|${url}`).digest("hex");
    const stored = [
      { id: 1, a: 10, b: 300, enabled: true },
      { id: 2, a: 300, b: 301, enabled: true },
    ];
    await writeFile(
      join(data, "segments.json"),
      JSON.stringify({ files: { [key]: { used: 1, segments: stored } } }),
    );
    const { host, stop } = await started(url, { data, duration: 299.5 });
    await until(host, () => rows(host).length === 2);
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end]),
      [[10, 299.5]],
    );
    // The mini timeline too: a segment that starts past the reported end has no bar; its row stays.
    const bars = host.mounted().props.bars as {
      id: number;
      a: number;
      b: number;
    }[];
    assert.deepEqual(
      bars.map((bar) => [bar.id, bar.a, bar.b]),
      [[1, 10 / 299.5, 1]],
    );
    await stop();
    const saved = JSON.parse(
      await readFile(join(data, "segments.json"), "utf8"),
    );
    assert.deepEqual(saved.files[key].segments, stored);
  });
});

test("Repeat All goes back to the first segment", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 30, 33);
    await host.command("repeat-all").run();
    const time = clock(host);
    await switchOn(host);
    await time.play(6500);
    assert.deepEqual(to(time.jumps), [10, 30, 10]);
    assert.equal(host.source.paused, false);
    await stop();
  });
});

test("with the player's A-B loop set, the plugin does not jump", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 30, 33);
    const time = clock(host);
    await switchOn(host);
    host.setSource({ loop: { a: 11, b: 12.5, count: null } });
    await time.play(5000);
    assert.equal(host.seeks.length, 1);
    await stop();
  });
});

test("the switch on and off at once: no seek", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 100, 110);
    host.setSource({ position: 0, paused: false });
    host.mounted().emit("set-on", true);
    host.mounted().emit("set-on", false);
    await host.settle(100);
    assert.equal(host.mounted().props.on, false);
    assert.equal(host.seeks.length, 0);
    await stop();
  });
});

test("a double click on a row while the plugin waits for an end: playback goes there, and the old end does not jump", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 50, 60);
    const time = clock(host);
    await switchOn(host);
    await time.play(9900);
    host.mounted().emit("seek-to", rows(host)[1]!.id);
    await time.play(15_000);
    assert.deepEqual(to(time.jumps), [10, 50]);
    assert.equal(host.source.paused, true);
    atPosition(host, 60);
    await stop();
  });
});

test("the switch stays on through another file and a restart of the plugin, and is off at the next start of the player", async () => {
  await withFiles(async ({ a, b, data }) => {
    const first = await started(a, { data });
    await markSegment(first.host, 40, 50);
    await first.host.command("toggle").run();
    await until(first.host, () => first.host.seeks.length === 1);
    // Another file without segments: plays normally, the switch stays on.
    open(first.host, b, { paused: false });
    await until(first.host, () => rows(first.host).length === 0);
    assert.equal(first.host.command("toggle").state.checked, true);
    assert.equal(first.host.seeks.length, 1);
    // Back to the first file: its segments come back and play at once.
    open(first.host, a, { paused: false });
    await until(first.host, () => first.host.seeks.length === 2);
    assert.equal(first.host.seeks[1]!.seconds, 40);
    // A restart of the plugin in the same player run keeps the switch.
    const session = first.host.sessionStorage;
    await first.stop({ reason: "idle" });
    const again = await started(a, { data, session });
    await until(again.host, () => rows(again.host).length === 1);
    assert.equal(again.host.command("toggle").state.checked, true);
    await again.stop();
    // A new player run (empty session): off, the segments restored from disk.
    const next = await started(a, { data });
    await until(next.host, () => rows(next.host).length === 1);
    assert.equal(next.host.command("toggle").state.checked, false);
    assert.equal(next.host.seeks.length, 0);
    assert.deepEqual(
      ranges(next.host).map((r) => [r.start, r.end]),
      [[40, 50]],
    );
    await next.stop();
  });
});

test("the switch on without enabled segments: no jumps and a line in the tab; a segment marked then plays at once", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await host.command("toggle").run();
    await until(host, () => host.mounted().props["no-enabled"] === true);
    assert.equal(armed(host), null);
    assert.equal(host.seeks.length, 0);
    await markSegment(host, 20, 25);
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 20);
    assert.equal(host.mounted().props["no-enabled"], false);
    assert.deepEqual(armed(host)!.ranges, [[25, 25 + TAIL]]);
    await stop();
  });
});

test("an end at the very end of a file whose length rounds up stays inside it, and the seek bar keeps every range", async () => {
  await withFiles(async ({ a, data }) => {
    const { host, stop } = await started(a, { data, duration: 299.96 });
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 299.96);
    typeEnd(host, rows(host)[0]!.id, "b", "4:59.96");
    await host.settle(20);
    assert.deepEqual(
      rows(host).map((r) => r.b),
      ["4:59.9", "4:59.9"],
    );
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end]),
      [
        [10, 299.9],
        [30, 299.9],
      ],
    );
    // The file's length is less than thought (a stream that ends early): each range is held inside it, none dropped.
    host.setSource({ duration: 250 });
    // Any redraw: a row selected and Done.
    host.mounted().emit("select", rows(host)[0]!.id);
    host.mounted().emit("finish");
    await host.settle(20);
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end]),
      [
        [10, 250],
        [30, 250],
      ],
    );
    await stop();
  });
});

test("a stored end past the end of the file is brought back when the file opens; a damaged entry costs only itself", async () => {
  await withFiles(async ({ a, data }) => {
    const key = await fileKey({
      kind: "media",
      source: a,
      duration: 299.96,
    } as PlayerState);
    await writeFile(
      join(data, "segments.json"),
      JSON.stringify({
        files: {
          [key!]: {
            used: 1,
            segments: [
              { id: 1, a: 10, b: 300, enabled: true },
              { id: 2, a: 299.7, b: 300 },
            ],
          },
          broken: null,
          other: {
            used: 2,
            segments: [{ id: 1, a: 1, b: 2, enabled: true }],
          },
          worse: { used: 3, segments: "nonsense" },
        },
      }),
    );
    const { host, stop } = await started(a, { data, duration: 299.96 });
    await until(host, () => rows(host).length === 1);
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end]),
      [[10, 299.9]],
    );
    await stop();
    const saved = JSON.parse(
      await readFile(join(data, "segments.json"), "utf8"),
    );
    assert.deepEqual(Object.keys(saved.files).sort(), [key, "other"].sort());
    assert.deepEqual(saved.files[key!].segments, [
      { id: 1, a: 10, b: 299.9, enabled: true },
    ]);
  });
});

test("the segments of an address are kept by the address", async () => {
  await withFiles(async ({ data }) => {
    const url = "https://example.com/talk.mp4";
    const { host, stop } = await started(url, { data });
    await markSegment(host, 10, 20);
    await stop();
    const saved = JSON.parse(
      await readFile(join(data, "segments.json"), "utf8"),
    );
    assert.deepEqual(Object.keys(saved.files), [
      createHash("sha256").update(`url|${url}`).digest("hex"),
    ]);
  });
});

test("a video has at most 100 segments: Add segment says so and adds nothing", async () => {
  await withFiles(async ({ a, data }) => {
    const key = await fileKey({
      kind: "media",
      source: a,
      duration: 300,
    } as PlayerState);
    const segments = Array.from({ length: MAX_SEGMENTS }, (_, i) => ({
      id: i + 1,
      a: i * 2,
      b: i * 2 + 1,
      enabled: true,
    }));
    await writeFile(
      join(data, "segments.json"),
      JSON.stringify({ files: { [key!]: { used: 1, segments } } }),
    );
    const { host, stop } = await started(a, { data });
    await until(host, () => rows(host).length === MAX_SEGMENTS);
    host.setSource({ position: 250 });
    await host.command("set-a").run();
    host.setSource({ position: 260 });
    await host.command("set-b").run();
    assert.equal(host.mounted().props.full, true);
    assert.equal(host.command("add").state.enabled, false);
    assert.ok(
      JSON.stringify(host.command("add").state.reason).includes(
        "A video can have up to {} segments",
      ),
    );
    await host
      .command("add")
      .run()
      .catch(() => {});
    await host.settle(20);
    assert.equal(rows(host).length, MAX_SEGMENTS);
    await stop();
  });
});

test("delete shows Undo on the OSD, and Undo puts the segment back in its place", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    host.mounted().emit("remove", rows(host)[0]!.id);
    await until(host, () => rows(host).length === 1);
    assert.equal(host.osd.at(-1), "Segment 1 deleted");
    assert.deepEqual(host.osdActions.at(-1), [
      { title: "Undo", command: "undo" },
    ]);
    await host.pressOsdAction(0);
    await until(host, () => rows(host).length === 2);
    assert.deepEqual(
      rows(host).map((r) => r.a),
      ["0:10.0", "0:30.0"],
    );
    await stop();
  });
});

test("the tab edits: typed times, a dragged end on the zoomed timeline, reorder, and a double click that seeks", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    const [one, two] = rows(host);
    const panel = host.mounted();
    panel.emit("select", one!.id);
    panel.emit("type-point", "a", "0:12.5");
    panel.emit("type-point", "b", "nonsense");
    await host.settle(20);
    assert.equal(editor(host).note, "format");
    assert.equal(host.osd.at(-1), "Type a time like 1:15.5");
    // Segment 2 (30–40 s) zooms the mini timeline to 15–55 s: its middle is 35 s.
    panel.emit("select", two!.id);
    await host.settle(20);
    assert.deepEqual(
      [panel.props.zoomed, panel.props["view-start"], panel.props["view-end"]],
      [true, "0:15.0", "0:55.0"],
    );
    panel.emit("edge-moved", "b", 0.5);
    panel.emit("finish");
    panel.emit("move", two!.id, 0);
    await host.settle(20);
    assert.deepEqual(
      rows(host).map((r) => [r.a, r.b]),
      [
        ["0:30.0", "0:35.0"],
        ["0:12.5", "0:20.0"],
      ],
    );
    panel.emit("seek-to", one!.id);
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 12.5);
    await stop();
  });
});

test("the menus: a row's own actions and the tab's commands; the row actions exist only for the row right-clicked", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    const panel = host.mounted();
    const rowIds = ["row-play", "row-active", "row-delete"];
    const present = () => rowIds.filter((id) => host.commands.has(id));
    // No row menu opened: nothing in the palette points at a row.
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[1]!.id, 40, 60);
    await host.settle();
    assert.deepEqual(host.menus.at(-1), {
      items: [...rowIds, null, "toggle", "repeat-all"],
      x: 40,
      y: 60,
    });
    assert.deepEqual(present(), rowIds);
    for (const id of rowIds)
      assert.equal(host.command(id).display.category, "Loop Chain");
    assert.equal(host.command("row-active").state.checked, true);
    // An action ran: the row actions go.
    await host.command("row-active").run();
    await host.settle();
    assert.equal(rows(host)[1]!.enabled, false);
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[1]!.id, 40, 60);
    await host.settle();
    await host.command("row-play").run();
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 30);
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[1]!.id, 40, 60);
    await host.settle();
    await host.command("row-delete").run();
    await until(host, () => rows(host).length === 1);
    assert.equal(host.osd.at(-1), "Segment 2 deleted");
    assert.deepEqual(present(), []);
    // Gone also when the list changes, when the empty area's menu opens, and when another file opens.
    panel.emit("row-menu", rows(host)[0]!.id, 40, 60);
    await host.settle();
    await playTimes(host, 0, 3);
    await host.settle();
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[0]!.id, 40, 60);
    await host.settle();
    panel.emit("context-menu", 5, 6);
    await host.settle();
    assert.deepEqual(host.menus.at(-1), {
      items: ["toggle", "repeat-all", null, "set-a", "set-b", "add"],
      x: 5,
      y: 6,
    });
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[0]!.id, 40, 60);
    await host.settle();
    open(host, a, { paused: true });
    await until(host, () => present().length === 0);
    await stop();
  });
});

test("row menus one after another with nothing chosen: no error, and the last one acts on its row", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    await markSegment(host, 50, 60);
    const panel = host.mounted();
    panel.emit("set-enabled", rows(host)[1]!.id, false);
    await host.settle();
    const rowIds = ["row-play", "row-active", "row-delete"];
    const present = () => rowIds.filter((id) => host.commands.has(id));
    const opened = () => host.menus.length;
    // Another row, then the same row again: each menu opens, the items follow the row.
    panel.emit("row-menu", rows(host)[0]!.id, 1, 2);
    await host.settle();
    assert.equal(host.command("row-active").state.checked, true);
    panel.emit("row-menu", rows(host)[1]!.id, 3, 4);
    await host.settle();
    assert.equal(host.command("row-active").state.checked, false);
    panel.emit("row-menu", rows(host)[1]!.id, 5, 6);
    await host.settle();
    assert.equal(opened(), 3);
    assert.deepEqual(host.menus.at(-1)!.x, 5);
    assert.deepEqual(present(), rowIds);
    // Several quickly in succession, while the items exist: the last menu is the last row's.
    for (const i of [0, 2, 1, 0, 2])
      panel.emit("row-menu", rows(host)[i]!.id, i, i);
    await host.settle();
    assert.equal(host.menus.at(-1)!.x, 2);
    await host.command("row-play").run();
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 50);
    assert.deepEqual(present(), []);
    // Several quickly right after the items were dropped (their scope still on its way out): one menu, the last.
    const before = opened();
    for (const i of [2, 0, 1, 0])
      panel.emit("row-menu", rows(host)[i]!.id, 10 + i, 0);
    await until(host, () => present().length === 3);
    await host.settle();
    assert.equal(opened(), before + 1);
    assert.equal(host.menus.at(-1)!.x, 10);
    await host.command("row-delete").run();
    await until(host, () => rows(host).length === 2);
    assert.deepEqual(
      rows(host).map((r) => r.a),
      ["0:30.0", "0:50.0"],
    );
    // Thirty in a row, alternating, with and without a pause between them.
    for (let i = 0; i < 30; i++) {
      panel.emit("row-menu", rows(host)[i % 2]!.id, i, 0);
      if (i % 3 === 0) await host.settle();
    }
    await host.settle();
    assert.equal(host.menus.at(-1)!.x, 29);
    await host.command("row-play").run();
    await until(host, () => host.seeks.length === 2);
    assert.equal(host.seeks[1]!.seconds, 50);
    assert.deepEqual(host.loggedErrors, []);
    await stop();
  });
});

test("a file of an hour or more lists whole seconds, so a row fits a narrow sidebar", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a, { duration: 4000 });
    await markSegment(host, 3725.3, 3730.8);
    assert.deepEqual(
      rows(host).map((r) => [r.a, r.b]),
      [["1:02:05", "1:02:10"]],
    );
    await stop();
  });
});
