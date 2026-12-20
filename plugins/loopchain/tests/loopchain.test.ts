import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPlugin, TestHost } from "@vestra-player/sdk/testing";
import activate, { localPath } from "../main.ts";
import { LEAD, TAIL } from "../chain.ts";

const directory = new URL("..", import.meta.url);

async function withFiles(run: (paths: { a: string; b: string; data: string }) => Promise<void>) {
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
    await rm(folder, { recursive: true, force: true });
  }
}

/** Polls until `check` holds: the plugin reads the file and waits with timers of its own. */
async function until(host: TestHost, check: () => boolean, rounds = 400) {
  for (let i = 0; i < rounds && !check(); i++) await host.settle(10);
  assert.ok(check(), "condition not reached");
}

/** Open `path` as the player does: loading, then ready (`source.ready`) with a duration. */
function open(host: TestHost, path: string, state: { position?: number; paused?: boolean } = {}) {
  host.openElsewhere(path, "loading");
  host.setSource({ phase: "ready", duration: 300, position: 0, paused: false, ...state });
}

const ranges = (host: TestHost) => host.timeline.rangeLayers.get("zysilm.loopchain") ?? [];

/** The position list the plugin's trigger waits on, as `[start, end]` pairs; null while it waits on nothing. */
function armed(host: TestHost): { ranges: number[][]; parts: Record<string, unknown>[] } | null {
  const kept = host.triggers.find((t) => typeof t.when === "object" && t.when !== null && "all" in t.when);
  if (!kept) return null;
  const parts = (kept.when as { all: Record<string, unknown>[] }).all;
  const position = parts.find((p) => "position" in p)?.position as { ranges: number[][]; lead: number };
  assert.equal(position.lead, LEAD);
  return { ranges: position.ranges, parts };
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

async function started(path: string, options: { data?: string; session?: TestHost["sessionStorage"] } = {}) {
  const host = new TestHost();
  open(host, path, { paused: true });
  const start: Parameters<typeof startPlugin>[1] = { directory, host };
  if (options.data) start.dataDirectory = options.data;
  if (options.session) start.sessionStorage = options.session;
  const run = await startPlugin(activate, start);
  await host.settle(20);
  return run;
}

const rows = (host: TestHost) => host.mounted().props.rows as { id: number; a: string; b: string; repeat: number; enabled: boolean; playing: boolean }[];

test("a local path is read from the player's source; addresses and relative paths are not", () => {
  assert.equal(localPath("relative.mp4"), null);
  assert.equal(localPath("https://example.com/v.mp4"), null);
  assert.equal(localPath(null), null);
  const absolute = join(tmpdir(), "v.mp4");
  assert.equal(localPath(absolute), absolute);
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
    await until(host, () => host.osd.at(-1) === "A segment must be at least 0.5 s long");
    assert.equal(host.mounted().props.marking, true);
    await stop();
    const saved = JSON.parse(await readFile(join(data, "segments.json"), "utf8"));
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
    host.setSource({ position: 0, paused: false });
    await host.command("toggle").run();
    await until(host, () => host.seeks.length === 1);
    assert.equal(host.seeks[0]!.seconds, 50);
    assert.equal(host.osd.at(-1), "Play Segments: On");
    assert.deepEqual(armed(host)!.ranges, [
      [14, 14 + TAIL],
      [60, 60 + TAIL],
    ]);
    // Never while the player's own A-B loop is set.
    assert.ok(JSON.stringify(armed(host)!.parts).includes("looping"));
    assert.deepEqual(
      ranges(host).map((r) => r.style),
      ["selection", "region", "region"],
    );
    // Standby between the jumps: the player wakes the plugin before the end of segment 1 (at 60).
    await host.park();
    await host.advance((60 - LEAD - 50) * 1000);
    await until(host, () => !host.parked);
    await until(host, () => host.seeks.length === 2, 600);
    assert.equal(host.seeks[1]!.seconds, 10);
    // Segment 2 plays twice: back to 10 once, then segment 3 is skipped (deactivated) and the chain ends with a pause.
    await host.advance((14 - LEAD - 10) * 1000);
    await until(host, () => host.seeks.length === 3, 600);
    assert.equal(host.seeks[2]!.seconds, 10);
    await host.advance((14 - LEAD - 10) * 1000);
    await until(host, () => host.source.paused === true, 600);
    assert.equal(host.seeks.length, 3);
    // Done: nothing more is watched.
    await until(host, () => armed(host) === null);
    await stop();
  });
});

test("Repeat All goes back to the first segment", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 30, 33);
    await host.command("repeat-all").run();
    host.setSource({ position: 0, paused: false });
    await host.command("toggle").run();
    await until(host, () => host.seeks.length === 1);
    await host.advance(2000);
    await until(host, () => host.seeks.length === 2, 600);
    assert.equal(host.seeks[1]!.seconds, 30);
    await host.advance(2000);
    await until(host, () => host.seeks.length === 3, 600);
    assert.equal(host.seeks[2]!.seconds, 10);
    assert.equal(host.source.paused, false);
    await stop();
  });
});

test("with the player's A-B loop set, the plugin does not jump", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 13);
    await markSegment(host, 30, 33);
    host.setSource({ position: 0, paused: false });
    await host.command("toggle").run();
    await until(host, () => host.seeks.length === 1);
    host.setSource({ loop: { a: 11, b: 12.5, count: null } });
    await host.advance(2500);
    await host.settle(3000);
    assert.equal(host.seeks.length, 1);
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

test("delete shows Undo on the OSD, and Undo puts the segment back in its place", async () => {
  await withFiles(async ({ a }) => {
    const { host, stop } = await started(a);
    await markSegment(host, 10, 20);
    await markSegment(host, 30, 40);
    host.mounted().emit("remove", rows(host)[0]!.id);
    await until(host, () => rows(host).length === 1);
    assert.equal(host.osd.at(-1), "Segment 1 deleted");
    assert.deepEqual(host.osdActions.at(-1), [{ title: "Undo", command: "undo" }]);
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
    // The tab's menu: the plugin's own commands.
    panel.emit("context-menu", 40, 60);
    await host.settle();
    assert.deepEqual(host.menus.at(-1), { items: ["toggle", "repeat-all", null, "mark"], x: 40, y: 60 });
    await stop();
  });
});
