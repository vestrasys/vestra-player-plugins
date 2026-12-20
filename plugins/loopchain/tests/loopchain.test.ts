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

/** Mark a segment from `a` to `b` with the Mark command, as the user does with the button. */
async function markSegment(host: TestHost, a: number, b: number) {
  host.setSource({ position: a });
  await host.command("mark").run();
  await until(host, () => host.mounted().props.marking === true);
  host.setSource({ position: b });
  await host.command("mark").run();
  await until(host, () => host.mounted().props.marking === false);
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
    repeat: number;
    enabled: boolean;
    playing: boolean;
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
    for (const id of ["toggle", "repeat-all", "mark", "undo", "tab"]) {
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

test("Mark start, Mark end: the segment is added in either order, drawn on the seek bar and saved", async () => {
  await withFiles(async ({ a, data }) => {
    const { host, stop } = await started(a, { data });
    await markSegment(host, 10, 20);
    // A seek back between the presses: the earlier position is A.
    await markSegment(host, 60, 45);
    assert.deepEqual(
      rows(host).map((r) => [r.a, r.b, r.repeat, r.enabled]),
      [
        ["0:10.0", "0:20.0", 1, true],
        ["0:45.0", "1:00.0", 1, true],
      ],
    );
    assert.deepEqual(
      ranges(host).map((r) => [r.start, r.end, r.style]),
      [
        [10, 20, "region"],
        [45, 60, "region"],
      ],
    );
    assert.ok(host.osd.includes("Segment 1 added: 0:10.0 – 0:20.0"));
    // Too short: refused, and the start stays for another Mark end.
    host.setSource({ position: 100 });
    await host.command("mark").run();
    host.setSource({ position: 100.2 });
    await host.command("mark").run();
    await until(
      host,
      () => host.osd.at(-1) === "A segment must be at least 0.5 s long",
    );
    assert.equal(host.mounted().props.marking, true);
    await stop();
    const saved = JSON.parse(
      await readFile(join(data, "segments.json"), "utf8"),
    );
    const [entry] = Object.values(saved.files) as { segments: unknown[] }[];
    assert.deepEqual(entry!.segments, [
      { id: 1, a: 10, b: 20, repeat: 1, enabled: true },
      { id: 2, a: 45, b: 60, repeat: 1, enabled: true },
    ]);
  });
});

test("another file between Mark start and Mark end drops the start", async () => {
  await withFiles(async ({ a, b }) => {
    const { host, stop } = await started(a);
    host.setSource({ position: 10 });
    await host.command("mark").run();
    await until(host, () => host.mounted().props.marking === true);
    open(host, b, { position: 30, paused: true });
    await until(host, () => host.mounted().props.marking === false);
    // This press is a new start in the new file.
    await host.command("mark").run();
    await until(host, () => host.mounted().props.marking === true);
    assert.deepEqual(rows(host), []);
    await stop();
  });
});

test("Play Segments on: the first enabled segment starts, the ends are armed, and the jumps follow list order and repeats", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 50, 60);
    await markSegment(host, 10, 14);
    await markSegment(host, 100, 110);
    // The second row plays twice; the third is deactivated.
    host.mounted().emit("edit-repeat", rows(host)[1]!.id, "2");
    host.mounted().emit("set-enabled", rows(host)[2]!.id, false);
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
    assert.deepEqual(
      ranges(host).map((r) => r.style),
      ["selection", "region", "region"],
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

test("segments a moment apart (Mark end, then Mark start at once), each twice: every one plays, then a pause", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 13.2, 16);
    await markSegment(host, 40, 43);
    for (const r of rows(host).slice(0, 2))
      host.mounted().emit("edit-repeat", r.id, "2");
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
    host.mounted().emit("edit-repeat", rows(host)[1]!.id, "2");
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
    let timers = 0;
    timing.sleep = async (ms) => {
      timers++;
      // A turn of the event loop, as a timer gives.
      await new Promise((resolve) => setImmediate(resolve));
      const s = host.source;
      if (s.phase === "ready" && !s.paused)
        host.setSource({ position: s.position! + (s.rate * ms) / 1000 });
    };
    await switchOn(host, 9.9);
    await until(host, () => host.seeks.length > 1100, 3000);
    assert.equal(host.source.paused, false);
    assert.ok(host.seeks.every((seek) => seek.seconds === 10));
    // One wait per jump: no loop runs without waiting for playback to cross the end.
    assert.ok(
      timers <= host.seeks.length + 2,
      `${timers} timers for ${host.seeks.length} jumps`,
    );
    await host.command("toggle").run();
    await host.settle(50);
    const count = host.seeks.length;
    await host.settle(200);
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
    host.mounted().emit("edit-time", rows(host)[0]!.id, "b", "0:19.5");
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
    host.mounted().emit("edit-repeat", rows(host)[0]!.id, "3");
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

test("a seek of the user to the end of the file does not count as reaching the end of a segment there", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 290, 300);
    host.mounted().emit("edit-repeat", rows(host)[1]!.id, "2");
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
    host.mounted().emit("edit-repeat", rows(host)[0]!.id, "3");
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    assert.deepEqual(to(time.jumps), [290, 290]);
    // Second pass: in standby at 295; the player plays on to the end before the plugin runs again.
    await time.play(5000);
    await host.park();
    await host.advance(5000);
    host.setSource({ phase: "ended", position: 300, terminalReason: "natural" });
    await time.play(100);
    assert.deepEqual(to(time.jumps), [290, 290, 290]);
    assert.equal(host.source.phase, "ready");
    // Third pass: in standby again; the trigger saw playback on its way, then the user seeked to the end.
    await time.play(5000);
    await host.park();
    await host.advance(4000);
    await userSeek(host, 1);
    host.setSource({ phase: "ended", position: 300, terminalReason: "natural" });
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
    host.mounted().emit("edit-repeat", rows(host)[0]!.id, "2");
    await host.settle(20);
    const time = clock(host);
    await switchOn(host);
    await time.play(10_000);
    // The timer seeked back for the second pass; a late "ended" of the first pass arrives.
    assert.deepEqual(to(time.jumps), [290, 290]);
    host.setSource({
      phase: "ended",
      position: 300,
      terminalReason: "natural",
    });
    host.setSource({ phase: "ready", position: 290.1, paused: false });
    await time.play(100);
    // Still playing the second pass: shown as playing, not done.
    assert.equal(host.source.paused, false);
    assert.deepEqual(
      ranges(host).map((r) => r.style),
      ["selection"],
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
      { id: 1, a: 10, b: 300, repeat: 1, enabled: true },
      { id: 2, a: 300, b: 301, repeat: 1, enabled: true },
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
    const bars = host.mounted().props.bars as { id: number; a: number; b: number }[];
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
    host.mounted().emit("edge-moved", rows(host)[0]!.id, "b", 1);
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
    host.mounted().emit("edit-repeat", rows(host)[0]!.id, "2");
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
              { id: 1, a: 10, b: 300, repeat: 1, enabled: true },
              { id: 2, a: 299.7, b: 300 },
            ],
          },
          broken: null,
          other: {
            used: 2,
            segments: [{ id: 1, a: 1, b: 2, repeat: 1, enabled: true }],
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
      { id: 1, a: 10, b: 299.9, repeat: 1, enabled: true },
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

test("a video has at most 100 segments: Mark start says so", async () => {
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
      repeat: 1,
      enabled: true,
    }));
    await writeFile(
      join(data, "segments.json"),
      JSON.stringify({ files: { [key!]: { used: 1, segments } } }),
    );
    const { host, stop } = await started(a, { data });
    await until(host, () => rows(host).length === MAX_SEGMENTS);
    await host.command("mark").run();
    await until(
      host,
      () => host.osd.at(-1) === "A video can have up to 100 segments",
    );
    assert.equal(host.mounted().props.marking, false);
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

test("the tab edits: typed times, a dragged end, reorder, and a double click that seeks", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    const [one, two] = rows(host);
    const panel = host.mounted();
    panel.emit("edit-time", one!.id, "a", "0:12.5");
    panel.emit("edit-time", one!.id, "b", "nonsense");
    await host.settle(20);
    assert.equal(host.osd.at(-1), "Type a time like 1:15.5");
    // Dragged to 50 % of 300 s.
    panel.emit("edge-moved", two!.id, "b", 0.5);
    panel.emit("move", two!.id, 0);
    await host.settle(20);
    assert.deepEqual(
      rows(host).map((r) => [r.a, r.b]),
      [
        ["0:30.0", "2:30.0"],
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
      items: [...rowIds, null, "toggle", "repeat-all", null, "mark"],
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
    panel.emit("edit-repeat", rows(host)[0]!.id, "3");
    await host.settle();
    assert.deepEqual(present(), []);
    panel.emit("row-menu", rows(host)[0]!.id, 40, 60);
    await host.settle();
    panel.emit("context-menu", 5, 6);
    await host.settle();
    assert.deepEqual(host.menus.at(-1), {
      items: ["toggle", "repeat-all", null, "mark"],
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
    for (const i of [0, 2, 1, 0, 2]) panel.emit("row-menu", rows(host)[i]!.id, i, i);
    await host.settle();
    assert.equal(host.menus.at(-1)!.x, 2);
    await host.command("row-play").run();
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 50);
    assert.deepEqual(present(), []);
    // Several quickly right after the items were dropped (their scope still on its way out): one menu, the last.
    const before = opened();
    for (const i of [2, 0, 1, 0]) panel.emit("row-menu", rows(host)[i]!.id, 10 + i, 0);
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
