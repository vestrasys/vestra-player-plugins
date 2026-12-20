import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Command,
  PanelState,
  Plugin,
  PlayerState,
  PluginError,
  Scope,
  StateStream,
  TriggerEvent,
} from "@vestra-player/sdk";
import {
  append,
  atFileEnd,
  type Chain,
  clampRepeat,
  cleanStore,
  clock,
  currentOf,
  EMPTY_STORE,
  enabled,
  endingAt,
  fit,
  fromMarks,
  IDLE,
  isStore,
  leadAt,
  MAX_SEGMENTS,
  MIN_LENGTH,
  move,
  nextId,
  parseTime,
  playing,
  reach,
  readChain,
  readSegments,
  remember,
  type Segment,
  setEnd,
  start,
  type Store,
  tailAt,
  upcoming,
  watchRanges,
} from "./chain.ts";

/** What the plugin keeps across player restarts besides the segments (`settings.json`). Play Segments is never kept. */
export interface Settings {
  repeatAll: boolean;
}

const isSettings = (v: unknown): v is Settings =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as Settings).repeatAll === "boolean";

/** What the plugin keeps for this run of the player (session storage), across its own restarts. */
interface Kept {
  /** Play Segments: off at every start of the player, as the user set it within one run. */
  on: boolean;
  /** The file the segments below belong to. */
  file: { sourceId: number; key: string } | null;
  chain: Chain;
  /** Mark Start pressed: where, in which source. */
  pending: { sourceId: number; at: number } | null;
  /** The last deleted segment, for Undo. */
  undo: { key: string; index: number; segment: Segment } | null;
}

/**
 * The plugin's timer, in one place so the tests can run it on the test
 * host's clock instead of the wall clock.
 */
export const timing = {
  sleep: (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  /** Milliseconds, for how much playback can have moved on its own since a look. */
  now: () => performance.now(),
};

/** A local path from the player's source, or `null` (a URL, a stream, nothing). */
export function localPath(source: string | null): string | null {
  if (!source) return null;
  if (/^file:\/\//i.test(source)) {
    try {
      return fileURLToPath(source);
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(source)) return null;
  return isAbsolute(source) ? source : null;
}

/**
 * Where a source's segments are kept: a file on this computer by its real
 * path, size and modification time (a file replaced at the same path does
 * not get the old segments); an address by itself. `null` for what has no
 * fixed length (a live stream, a generated stream) or no source.
 *
 * `fs.promises.realpath` is the system's own (`realpath.native`, as the
 * player's bookmarks use): on Windows and macOS it gives the path as the
 * disk spells it, so the same file opened with other letter case or
 * through a link gets the same key.
 */
export async function fileKey(state: PlayerState): Promise<string | null> {
  if (
    state.kind !== "media" ||
    !state.source ||
    state.duration === null ||
    !(state.duration > 0)
  )
    return null;
  const path = localPath(state.source);
  let id: string;
  if (path) {
    const real = await realpath(path);
    const info = await stat(real);
    id = `file|${real}|${info.size}|${Math.trunc(info.mtimeMs)}`;
  } else if (/^[a-z][a-z0-9+.-]+:\/\//i.test(state.source))
    id = `url|${state.source}`;
  else return null;
  return createHash("sha256").update(id).digest("hex");
}

/**
 * The tab counts as on screen while it is, and while it is the front tab of a
 * fullscreen sidebar collapsed at the edge (the player announces no pop-out).
 */
const followed = (state: PanelState | null) =>
  !!state &&
  (state.effective ||
    (state.active && state.preferred && state.reason === "fullscreen"));

/** A rate change of more than this re-arms the trigger with a lead for the new speed. */
const RATE_STEP = 0.001;

/**
 * Loop Chain (`zysilm.loopchain`): mark several A-B segments of a video in
 * the sidebar and play them one after another, each as many times as asked.
 *
 * The jumps are the plugin's own seeks, never the player's single A-B loop
 * (`player.setLoop`, which the built-in Basic Playback plugin owns). The
 * player watches the segment ends with one position trigger and wakes the
 * plugin {@link LEAD} seconds before one; the plugin then waits for the end
 * with a timer of its own and seeks. An end counts only when playback
 * crosses it on its own: every jump is pinned (`ifCurrent`) to a state read
 * before the end, so a pause, a seek, a speed change or another file in
 * between makes it do nothing, and a seek that lands on or after an end
 * never counts as reaching it. Between ends, with its tab in the
 * background, the plugin holds nothing and may be stopped.
 */
export default function activate(plugin: Plugin) {
  const { player, when, osd } = plugin;
  const { text } = plugin.i18n;
  const log = (...args: unknown[]) => console.error("loopchain:", ...args);
  const settings = plugin.storage.json<Settings>("settings", {
    defaults: { repeatAll: false },
    validate: isSettings,
  });
  const store = plugin.storage.json<Store>("segments", {
    defaults: EMPTY_STORE,
    validate: isStore,
  });
  /** The store as read back, each file checked on its own. */
  let saved = cleanStore(store.value);
  const session = plugin.storage.session;
  const layer = plugin.timeline.layer();
  /** Headless hosts refuse the OSD; that never fails the action itself. */
  const say = (showing: Promise<void>) => void showing.catch(() => {});

  // Declared first, in the synchronous part of activate. Named: an update of the plugin keeps their conditions.
  // Playback is about to reach a watched segment end (LEAD seconds of real time before it), or a seek landed near one.
  const ends = plugin.trigger("ends").enter((event) => {
    // Kept at once: a late wake may bring the end of the file before the wait reads anything (endOfFile).
    heading = event.state;
    return crossing(event);
  });
  // The speed the lead was worked out for: left when the user changes the speed, and the ends are armed again.
  const speed = plugin
    .trigger("speed")
    .enter(() => {})
    .leave(() => respeed());
  // The file ended while a segment ending at its very end was being waited for: that end was reached.
  const fileEnd = plugin.trigger("file-end").enter((event) => endOfFile(event));

  let on = false;
  let file: Kept["file"] = null;
  let segments: Segment[] = [];
  let chain: Chain = { ...IDLE };
  let pending: Kept["pending"] = null;
  let undo: Kept["undo"] = null;
  /** The tab is on screen: a stream follows the position. */
  let live = false;
  let feed: StateStream | null = null;
  /** The segment the seek bar shows as playing, as drawn last. */
  let drawnLit: number | null | undefined;
  /** Counts the user's starts and stops of the chain: only the latest one seeks. */
  let intent = 0;
  let stopped = false;
  /** Wakes a waiting jump early, to look again: the list, the switch or the file changed. */
  let nudge = () => {};
  let nudged = new Promise<void>((resolve) => (nudge = resolve));
  function poke() {
    nudge();
    nudged = new Promise<void>((resolve) => (nudge = resolve));
  }
  plugin.onDispose(() => {
    stopped = true;
    poke();
  });

  function keep() {
    void session
      .set("state", { on, file, chain, pending, undo } satisfies Kept)
      .catch((error: unknown) => log("session", error));
  }

  /** The file's segments to disk (debounced by the store), the file marked as used now. */
  function save() {
    if (!file) return;
    saved = remember(saved, file.key, segments, Date.now());
    store.save(saved);
  }

  /** The playing source is the one the segments belong to. */
  const here = (state: PlayerState = player.state) =>
    !!file && state.sourceId === file.sourceId;

  // ------------------------------------------------------------------ loading
  /** Load the segments of the source of `state`; false when another source is playing by now. */
  async function load(state: PlayerState, known: string | null = null) {
    let key = known;
    if (!key) {
      try {
        key = await fileKey(state);
      } catch (error) {
        log("cannot read", state.source, error);
        key = null;
      }
    }
    const now = await player.refresh();
    if (now.sourceId !== state.sourceId) return false;
    file = key ? { sourceId: state.sourceId, key } : null;
    const read = key ? readSegments(saved.files[key]?.segments) : [];
    // A file on this computer: a stored end past it (rounded up once, or a shorter file now) is brought back and
    // saved; its key has its size and time, so the length is the file's. An address: the length the player reports
    // may change from one opening to the next, so its segments are kept as they are, and only the seek bar, the
    // mini timeline and the jumps hold them inside the length reported now.
    if (localPath(now.source)) {
      segments = fit(read, now.duration);
      if (segments !== read) save();
    } else segments = read;
    return true;
  }

  async function init() {
    const kept = (await session.get<Partial<Kept>>("state")) ?? {};
    await player.read(); // the state and the timeline, read once
    const state = player.state;
    on = kept.on === true;
    undo = kept.undo ?? null;
    const same = !!kept.file && kept.file.sourceId === state.sourceId;
    if (same) {
      chain = readChain(kept.chain);
      pending = kept.pending?.sourceId === state.sourceId ? kept.pending : null;
    }
    if (state.phase === "ready" || state.phase === "ended")
      await load(state, same ? kept.file!.key : null);
    publish();
    plugin.update();
  }
  const ready = init().catch((error: unknown) => log("start", error));

  // ------------------------------------------------------------------ the seek bar and the triggers
  /** The segment shown as playing: with the tab on screen from the position, otherwise the chain's current one. */
  function lit(): number | null {
    if (!on || chain.done || !here()) return null;
    return live
      ? playing(segments, chain, player.state.position)
      : (currentOf(segments, chain)?.id ?? null);
  }

  function draw() {
    const shown = lit();
    drawnLit = shown;
    if (!here()) return layer.setRanges([]);
    const length = player.state.duration;
    const last = length !== null && length > 0 ? length : Infinity;
    const ranges = [];
    for (const [i, s] of segments.entries()) {
      // The player refuses the whole list for one range past the end of the media: each is held inside it.
      const end = Math.min(s.b, last);
      if (!(end > s.a)) continue;
      ranges.push({
        start: s.a,
        end,
        // Two styles only: the playing segment in the accent, the others shaded; a deactivated one says so in its title.
        style: s.id === shown ? ("selection" as const) : ("region" as const),
        title: s.enabled
          ? text("Segment {}", [i + 1])
          : text("Segment {} (off)", [i + 1]),
      });
    }
    layer.setRanges(ranges, { ifCurrent: player.state });
  }

  function arm() {
    const state = player.state;
    const rate = state.rate;
    const list =
      on && here(state) ? watchRanges(segments, chain, tailAt(rate)) : [];
    if (!list.length) {
      ends.off();
      speed.off();
      fileEnd.off();
      return;
    }
    // Not while the player's own A-B loop is set: it owns the jumps then. The lead is LEAD seconds of real time.
    ends.firesOn(
      when.playing.and(
        when.looping.not(),
        when.can("seek"),
        when.position.in(list, { lead: leadAt(rate) }),
      ),
    );
    speed.firesOn(
      when.rate({ min: Math.max(0, rate - RATE_STEP), max: rate + RATE_STEP }),
    );
    const length = state.duration;
    if (
      length !== null &&
      length > 0 &&
      atFileEnd(segments, chain, length, tailAt(rate))
    )
      fileEnd.firesOn(when.phase("ended").and(when.looping.not()));
    else fileEnd.off();
  }

  function publish() {
    draw();
    arm();
  }

  /** After any change of the segments or the chain. */
  function changed() {
    keep();
    publish();
    plugin.update();
  }

  async function respeed() {
    await ready;
    await player.refresh();
    arm();
    // A jump being waited for is timed at the old speed: look again at the new one.
    poke();
  }

  // ------------------------------------------------------------------ jumping
  /** The state allows a jump of this plugin, in the source the segments belong to. */
  const usable = (state: PlayerState) =>
    on &&
    !stopped &&
    here(state) &&
    state.phase === "ready" &&
    !state.paused &&
    !state.loop &&
    state.position !== null &&
    state.can.seek;

  /** A fresh state, or `null` when the plugin is stopping (the wait ends quietly then). */
  const look = () =>
    player.refresh().catch((error: unknown) => {
      if (!stopped) log("refresh", error);
      return null;
    });

  /** Sleep `ms`, or less when poked. */
  const pause = (ms: number) =>
    Promise.race([timing.sleep(Math.max(5, ms)), nudged]);

  /** Counts the waits for an end: a newer one takes over, the older one stops at its next look. */
  let runner = 0;
  /** Waits for an end running now. */
  let following = 0;
  /**
   * The end the running wait is timed for, and its last look: where playback
   * was, at what speed and when. The end of the file counts for that end only
   * when playback can have got there on its own since.
   */
  let approach: {
    me: number;
    b: number;
    at: number;
    rate: number;
    when: number;
    sourceId: number;
  } | null = null;
  /** The state the ends trigger's last `enter` carried: where playback was on its way to an end. */
  let heading: PlayerState | null = null;

  /**
   * Wait until playback crosses the next watched end ahead of `from` and
   * return it with the state to pin the jump to; `null` when there is
   * nothing to do: stopped, paused, another file, a newer wait, the next end
   * further than the lead (the trigger wakes the plugin for it), or missed
   * (a wake later than TAIL after it).
   *
   * Each look before the end pins the jump to that look: whatever happened
   * before it (a seek of the user or of the plugin, a speed change, an edit)
   * leaves playback crossing the end on its own from there, and the end ahead
   * is worked out again from that position. A look at or just after the end
   * keeps the last pin, so a seek in between makes the jump `stale`.
   * `base` is the first pin; `landed`: the plugin has just seeked to
   * `from`, which the player's state may not show yet.
   */
  async function crossingAfter(
    me: number,
    from: number,
    base: PlayerState,
    landed: boolean,
  ): Promise<{ b: number; base: PlayerState } | null> {
    let b = upcoming(segments, chain, from)?.b;
    for (let first = true; b !== undefined; first = false) {
      const now = await look();
      if (!now || me !== runner || !usable(now)) return null;
      let at = now.position!;
      if (first && landed && (at < from - 0.05 || at >= b)) at = from;
      if (at < b - 0.01 * now.rate) {
        base = now;
        b = upcoming(segments, chain, at)?.b;
        if (b === undefined || b - at > leadAt(now.rate) + 0.25 * now.rate)
          return null;
        // What the end of the file may stand for while this wait runs (endOfFile).
        approach = {
          me,
          b,
          at,
          rate: now.rate,
          when: timing.now(),
          sourceId: now.sourceId,
        };
        await pause(((b - at) / now.rate) * 1000);
        continue;
      }
      if (at >= b + tailAt(now.rate) || !endingAt(segments, chain, b))
        return null;
      return { b, base };
    }
    return null;
  }

  /**
   * Playback is about to reach a watched end, or a seek landed near one.
   * Only an end ahead of the position the player saw counts: a seek that
   * lands on or after an end (the plugin's own jump, or the user's) has not
   * crossed it.
   */
  async function crossing(event: TriggerEvent) {
    await ready;
    const seen = event.state;
    if (!event.range || seen.position === null) return;
    await follow(seen.position, seen, false);
  }

  /**
   * Wait for each end playback crosses and act there, pinned to the state
   * read before it; go on while the next end is as near as the lead, since
   * the player calls only when its condition turns true. No limit on the
   * rounds: each one waits for playback to cross an end, and the loop ends
   * as soon as the switch, the file, a pause, a newer wait or the distance
   * says so.
   */
  // A long run of jumps (a short segment repeated) is not stopped as idle: the player has no notion of a handler
  // that is still running, but every request of the plugin starts its idle time again (the supervisor's `touch`),
  // and this loop reads the state at least every LEAD + 0.25 s of real time, far under the 30 s idle line.
  async function follow(from: number, base: PlayerState, landed: boolean) {
    const me = ++runner;
    following++;
    try {
      await jumps(me, from, base, landed);
    } finally {
      following--;
      if (approach?.me === me) approach = null;
    }
  }

  async function jumps(
    me: number,
    from: number,
    base: PlayerState,
    landed: boolean,
  ) {
    for (;;) {
      const found = await crossingAfter(me, from, base, landed);
      if (!found) return;
      const target = endingAt(segments, chain, found.b)!;
      const step = reach(segments, chain, target, settings.value.repeatAll);
      try {
        if (step.kind === "seek")
          await player.seek(step.to, { ifCurrent: found.base });
        else if (step.kind === "pause")
          await player.setPaused(true, { ifCurrent: found.base });
        else return;
      } catch (error) {
        if ((error as PluginError).code !== "stale") {
          if (!stopped) log("jump", error);
          return;
        }
        // The user paused, moved the playhead, changed the speed or opened something just before the end: their
        // action wins, and from where playback is now only an end it crosses from here counts. A change of speed
        // alone, found just after the end, left playback crossing it on its own: that end is still the one.
        const again = await look();
        if (!again || me !== runner || !usable(again)) return;
        base = again;
        const crossed =
          base.rate !== found.base.rate &&
          base.position! >= found.b - 0.05 * base.rate &&
          base.position! < found.b + tailAt(base.rate);
        from = crossed ? found.b - 1e-6 : base.position!;
        landed = false;
        continue;
      }
      chain = step.chain;
      changed();
      if (step.kind !== "seek" || me !== runner) return;
      const after = await look();
      if (!after || me !== runner || !usable(after)) return;
      base = after;
      from = step.to;
      landed = true;
    }
  }

  /**
   * The file ended before the plugin's timer while a segment ending at its
   * very end was ahead: the player's end won the race, and that end counts
   * as reached. A seek after the end plays on. Only playback that ran into
   * the end counts, as for any end: a wait must have been timed for that
   * end, and the time since its last look must cover the way to the end of
   * the file (a seek of the user to the end does not); or the ends trigger
   * saw playback on its way to that end and no pause, seek or speed change
   * came since (a wake too late for the wait to look before the end).
   */
  async function endOfFile(event: TriggerEvent) {
    await ready;
    const state = event.state;
    if (
      !on ||
      stopped ||
      !here(state) ||
      state.loop ||
      state.duration === null ||
      !state.can.seek
    )
      return;
    const near = tailAt(state.rate);
    const target = atFileEnd(segments, chain, state.duration, near);
    if (!target) return;
    // The evidence that playback ran into the end, and the state to pin the action to.
    let pin: PlayerState | null = null;
    const way = approach;
    if (
      way &&
      way.sourceId === state.sourceId &&
      way.b === target.b &&
      state.duration - way.at <=
        ((timing.now() - way.when) / 1000) * way.rate + near
    )
      pin = state;
    // Woken late (from standby, say), the wait may never have looked before the end: the ends trigger's `enter`
    // saw playback on its way to it, and pinned to that state nobody has paused, seeked or changed the speed since.
    const seen = heading;
    if (
      !pin &&
      seen &&
      seen.sourceId === state.sourceId &&
      seen.phase === "ready" &&
      !seen.paused &&
      seen.position !== null &&
      seen.position < target.b &&
      upcoming(segments, chain, seen.position)?.b === target.b
    )
      pin = seen;
    if (!pin) return;
    const step = reach(segments, chain, target, settings.value.repeatAll);
    if (step.kind === "none") return;
    // Still at the end (the timer may have started the next pass meanwhile), and nothing came since the pinned
    // state: checked on a state read now, which the seek is then pinned to (a state a trigger carried is not
    // always one `ifCurrent` holds the call to).
    const now = await look();
    if (
      !now ||
      !here(now) ||
      now.phase !== "ended" ||
      !player.isCurrent(pin)
    )
      return;
    if (step.kind === "seek") {
      try {
        await player.seek(step.to, { ifCurrent: now });
      } catch (error) {
        if ((error as PluginError).code !== "stale" && !stopped)
          log("jump", error);
        return;
      }
    }
    chain = step.chain;
    changed();
  }

  /** Start the chain at its first enabled segment (or at `from`), in the source playing now. */
  async function begin(from?: Segment) {
    const mine = ++intent;
    poke();
    const first = from
      ? { to: from.a, chain: { current: from.id, pass: 1, done: false } }
      : start(segments);
    chain = first ? first.chain : { ...IDLE };
    changed();
    if (!first) return;
    // A jump of the chain may land in between and make this seek stale: the user's start wins, so try again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = await look();
      if (
        !now ||
        mine !== intent ||
        !on ||
        stopped ||
        !here(now) ||
        !now.can.seek
      )
        return;
      try {
        await player.seek(first.to, { ifCurrent: now });
      } catch (error) {
        if ((error as PluginError).code !== "stale")
          return void log("seek", error);
        continue;
      }
      // A wait for an end running now looks again from where playback landed. Without one, playback may have
      // landed in the very range the trigger was already in, which brings no new `enter`: wait from here. Not
      // awaited: the command or the click that started the chain is done.
      poke();
      if (following) return;
      const landed = await look();
      if (landed && mine === intent && !following && usable(landed))
        void follow(first.to, landed, true);
      return;
    }
  }

  // ------------------------------------------------------------------ files
  player.on("source.ready", async ({ state }) => {
    await ready;
    intent++;
    dropRow();
    pending = null;
    chain = { ...IDLE };
    poke();
    if (!(await load(state))) return;
    // Opening a file with segments counts as using them: it stays among the files kept.
    if (segments.length) save();
    // Play Segments stays as the user set it in this run: a file with segments starts at its first enabled one.
    if (on && enabled(segments).length) await begin();
    else changed();
  });

  // ------------------------------------------------------------------ actions
  async function setOn(value: boolean, announce: boolean) {
    await ready;
    on = value;
    if (on && here() && enabled(segments).length) await begin();
    else {
      intent++;
      poke();
      chain = { ...IDLE };
      changed();
    }
    if (announce)
      say(osd.show(on ? "Play Segments: On" : "Play Segments: Off"));
  }

  function setRepeatAll(value: boolean, announce: boolean) {
    settings.save({ ...settings.value, repeatAll: value });
    plugin.update();
    if (announce) say(osd.show(value ? "Repeat All: On" : "Repeat All: Off"));
  }

  /**
   * Mark Start, then Mark End. The two presses may come in either order on
   * the timeline (a seek back in between): the earlier position is A. Too
   * short a segment keeps the start, so End can be pressed again later;
   * another file in between drops the start and this press marks a new one.
   */
  async function mark() {
    await ready;
    const now = await player.refresh();
    if (!here(now) || now.position === null)
      return say(osd.show("Open a video to mark segments"));
    if (!pending || pending.sourceId !== now.sourceId) {
      if (segments.length >= MAX_SEGMENTS)
        return say(
          osd.show("A video can have up to {} segments", [MAX_SEGMENTS]),
        );
      pending = { sourceId: now.sourceId, at: now.position };
      keep();
      plugin.update();
      return say(osd.show("Segment start: {}", [clock(now.position)]));
    }
    const range = fromMarks(pending.at, now.position, now.duration);
    if (!range)
      return say(
        osd.show("A segment must be at least {} s long", [MIN_LENGTH]),
      );
    pending = null;
    // Nothing to play before (switched on without enabled segments, or the chain ended): the new one plays at once.
    const idle = on && (chain.done || !enabled(segments).length);
    segments = append(segments, range);
    const added = segments.at(-1)!;
    save();
    say(
      osd.show("Segment {} added: {} – {}", [
        segments.length,
        clock(added.a),
        clock(added.b),
      ]),
    );
    if (idle) await begin(added);
    else changed();
  }

  /** A segment of the file playing, changed by the tab. */
  function edit(next: Segment[]) {
    dropRow();
    segments = next;
    save();
    changed();
    poke();
  }

  function setActive(id: number, value: boolean) {
    edit(segments.map((s) => (s.id === id ? { ...s, enabled: value } : s)));
  }

  function remove(id: number) {
    const index = segments.findIndex((s) => s.id === id);
    if (index < 0 || !file) return;
    undo = { key: file.key, index, segment: segments[index]! };
    edit(segments.filter((s) => s.id !== id));
    say(
      osd.show("Segment {} deleted", [index + 1], {
        actions: [{ title: text("Undo"), command: "undo" }],
      }),
    );
  }

  function restore() {
    if (
      !undo ||
      !file ||
      undo.key !== file.key ||
      segments.length >= MAX_SEGMENTS
    )
      return;
    const segment = segments.some((s) => s.id === undo!.segment.id)
      ? { ...undo.segment, id: nextId(segments) }
      : undo.segment;
    const list = [...segments];
    list.splice(Math.min(undo.index, list.length), 0, segment);
    undo = null;
    edit(fit(list, duration()));
  }

  /** Double-click on a row: play from its start; while the chain runs, it continues from there. */
  async function seekTo(id: number) {
    await ready;
    const segment = segments.find((s) => s.id === id);
    if (!segment) return;
    if (on && segment.enabled) return begin(segment);
    const mine = ++intent;
    const now = await player.refresh();
    if (mine !== intent || !here(now) || !now.can.seek) return;
    await player
      .seek(segment.a, { ifCurrent: now })
      .catch((error: PluginError) => {
        if (error.code !== "stale") log("seek", error);
      });
  }

  const duration = () => (here() ? player.state.duration : null);
  /** The list shows whole seconds for a file of an hour or more (the hours take the room of the tenths). */
  const whole = () => (duration() ?? 0) >= 3600;

  function editTime(id: number, which: string, typed: string) {
    const seconds = parseTime(typed);
    if (seconds === null) return say(osd.show("Type a time like 1:15.5"));
    const next = setEnd(
      segments,
      id,
      which === "b" ? "b" : "a",
      seconds,
      duration(),
    );
    if (next) edit(next);
  }

  function editRepeat(id: number, typed: string) {
    const n = Number(typed.trim().replace(/^[×x]/i, ""));
    if (!Number.isFinite(n) || n < 1)
      return say(osd.show("Type how many times the segment plays, 1 to 99"));
    edit(
      segments.map((s) => (s.id === id ? { ...s, repeat: clampRepeat(n) } : s)),
    );
  }

  // ------------------------------------------------------------------ commands (the palette and the tab's menus; no default keys)
  const toggle = plugin.commands.add({
    id: "toggle",
    title: "Play Segments",
    category: "Loop Chain",
    home: "tab",
    checked: () => on,
    run: () => setOn(!on, true),
  });
  const repeatAll = plugin.commands.add({
    id: "repeat-all",
    title: "Repeat All",
    category: "Loop Chain",
    home: "tab",
    checked: () => settings.value.repeatAll,
    run: () => setRepeatAll(!settings.value.repeatAll, true),
  });
  const markCommand = plugin.commands.add({
    id: "mark",
    title: "Mark Segment Start or End",
    category: "Loop Chain",
    home: "tab",
    run: () => mark(),
  });
  plugin.commands.add({
    id: "undo",
    title: "Undo Delete Segment",
    category: "Loop Chain",
    home: "tab",
    enabled: () => !!undo && undo.key === file?.key,
    run: () => restore(),
  });

  /**
   * The row menu's own items, made for one row when its menu opens and gone
   * when one of them ran, another menu opens, the list changes or another
   * file opens: in the palette they never point at a row that is not the one
   * right-clicked, and they need no disabled state.
   *
   * A menu opened while they exist (another row, or the same one again, with
   * nothing chosen) keeps them and points them at its row. Once dropped they
   * are declared again only after the old scope is gone (its ids are still
   * held until then), and of right-clicks that come faster than that only
   * the last one opens its menu.
   */
  let rowScope: Scope | null = null;
  let rowItems: Command[] = [];
  /** The row the items act on. */
  let rowId: number | null = null;
  /** The disposal of the dropped scopes. */
  let rowGone: Promise<unknown> = Promise.resolve();
  /** Counts the row menus asked for: only the latest one opens. */
  let rowAsked = 0;
  function dropRow() {
    const scope = rowScope;
    rowScope = null;
    rowItems = [];
    rowId = null;
    if (scope)
      rowGone = Promise.all([
        rowGone,
        scope.dispose().catch((error: unknown) => {
          if (!stopped) log("row menu", error);
        }),
      ]);
  }
  /** The row items pointed at `id`; null when a newer right-click came meanwhile. */
  async function rowCommands(id: number): Promise<Command[] | null> {
    const asked = ++rowAsked;
    while (!rowScope) {
      const gone = rowGone;
      await gone;
      if (asked !== rowAsked || stopped) return null;
      if (!rowScope && gone === rowGone) declareRow();
    }
    if (asked !== rowAsked) return null;
    rowId = id;
    plugin.update();
    return rowItems;
  }
  function declareRow() {
    const scope = plugin.scope();
    rowScope = scope;
    const row = () =>
      here() && rowId !== null
        ? segments.find((s) => s.id === rowId)
        : undefined;
    const once = (run: (s: Segment) => unknown) => () => {
      const s = row();
      dropRow();
      if (s) return run(s);
    };
    rowItems = [
      scope.commands.add({
        id: "row-play",
        title: "Play This Segment",
        category: "Loop Chain",
        home: "tab",
        run: once((s) => seekTo(s.id)),
      }),
      scope.commands.add({
        id: "row-active",
        title: "Segment Active",
        category: "Loop Chain",
        home: "tab",
        checked: () => row()?.enabled ?? false,
        run: once((s) => setActive(s.id, !s.enabled)),
      }),
      scope.commands.add({
        id: "row-delete",
        title: "Delete Segment",
        category: "Loop Chain",
        home: "tab",
        run: once((s) => remove(s.id)),
      }),
    ];
  }

  // ------------------------------------------------------------------ the tab
  const panel = plugin.panels.mount("sidebar", "ui/tab.slint", {
    title: "Loops",
  });
  plugin.commands.add({
    id: "tab",
    title: "Loops Tab",
    category: "Loop Chain",
    async run() {
      try {
        await panel.toggle();
      } catch (error) {
        log("the tab could not open", error);
      }
    },
  });

  panel.bind(() => {
    const showing = followed(panel.state);
    if (showing !== live) queueMicrotask(() => followTab(panel.state));
    const state = player.state;
    const ours = here(state);
    const length =
      ours && state.duration && state.duration > 0 ? state.duration : 0;
    const position = showing && ours ? state.position : null;
    const shown = on && ours ? playing(segments, chain, position) : null;
    const long = whole();
    return {
      on,
      repeatAll: settings.value.repeatAll,
      rows: ours
        ? segments.map((s, i) => ({
            id: s.id,
            number: i + 1,
            a: clock(s.a, long),
            b: clock(s.b, long),
            repeat: s.repeat,
            enabled: s.enabled,
            playing: s.id === shown,
          }))
        : [],
      // Inside the length reported now: an address may report less than its saved segments reach, and a
      // segment that starts at or past that end has nothing to draw (its row still lists it).
      bars:
        length > 0
          ? segments
              .filter((s) => s.a < length)
              .map((s) => ({
                id: s.id,
                a: s.a / length,
                b: Math.min(1, s.b / length),
                enabled: s.enabled,
                playing: s.id === shown,
              }))
          : [],
      head:
        position !== null && length > 0
          ? Math.min(1, Math.max(0, position / length))
          : -1,
      duration: length,
      marking: !!pending && pending.sourceId === state.sourceId,
      canMark: ours,
      noEnabled: on && ours && !enabled(segments).length,
      markKey: plugin.commands.keys("mark")[0] ?? "",
    };
  });

  /** The tab came on screen or went: the position is followed only while it shows. */
  function followTab(state: PanelState | null) {
    const showing = followed(state);
    if (showing === live) return;
    live = showing;
    feed?.stop();
    feed = showing
      ? player.stream(() => {
          if (lit() !== drawnLit) draw();
        })
      : null;
    if (!showing) panel.setInteraction({ focused: false, dragging: false });
    if (lit() !== drawnLit) draw();
  }
  // Not `panel.onChange`: a listener of the panel would keep the plugin running. The layout event (player 0.11)
  // starts it from standby and keeps nothing running.
  player.on("layout.changed", () => followTab(panel.state));
  void panel.ready.then(
    () => followTab(panel.state),
    (error: unknown) => log("the tab did not mount", error),
  );

  function menu(items: (Command | null)[], x: number, y: number) {
    panel
      .showMenu(items, { x, y })
      .catch((error: unknown) => log("menu", error));
  }

  const on_ = <T extends unknown[]>(
    name: string,
    run: (...args: T) => unknown,
  ) => panel.on(name, run as (...args: unknown[]) => unknown);
  on_("setOn", (value: boolean) => setOn(value === true, false));
  on_("setRepeatAll", (value: boolean) => setRepeatAll(value === true, false));
  on_("mark", () => mark());
  on_("seekTo", (id: number) => seekTo(Number(id)));
  on_("setEnabled", (id: number, value: boolean) =>
    setActive(Number(id), value === true),
  );
  on_("remove", (id: number) => remove(Number(id)));
  on_("move", (id: number, to: number) =>
    edit(move(segments, Number(id), Number(to))),
  );
  on_("editTime", (id: number, which: string, typed: string) =>
    editTime(Number(id), String(which), String(typed)),
  );
  on_("editRepeat", (id: number, typed: string) =>
    editRepeat(Number(id), String(typed)),
  );
  on_("edgeMoved", (id: number, which: string, fraction: number) => {
    const length = duration();
    if (!length || !Number.isFinite(Number(fraction))) return;
    const next = setEnd(
      segments,
      Number(id),
      which === "b" ? "b" : "a",
      Number(fraction) * length,
      length,
    );
    if (next) edit(next);
  });
  // A row: its own actions, then the tab's. Elsewhere in the tab: the tab's.
  on_("rowMenu", async (id: number, x: number, y: number) => {
    const items = await rowCommands(Number(id));
    if (items)
      menu(
        [...items, null, toggle, repeatAll, null, markCommand],
        Number(x),
        Number(y),
      );
  });
  on_("contextMenu", (x: number, y: number) => {
    rowAsked++;
    dropRow();
    menu([toggle, repeatAll, null, markCommand], Number(x), Number(y));
  });
  on_("focusChanged", (focused: boolean) =>
    panel.setInteraction({ focused: focused === true }),
  );
  on_("dragging", (dragging: boolean) =>
    panel.setInteraction({ dragging: dragging === true }),
  );
}
