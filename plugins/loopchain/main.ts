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
  Text,
  TriggerEvent,
} from "@vestra-player/sdk";
import {
  append,
  atFileEnd,
  type Chain,
  cleanStore,
  clock,
  currentOf,
  EMPTY_STORE,
  enabled,
  endingAt,
  fit,
  heldBeforeEnd,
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
import {
  complete,
  type Note,
  nudgePoint,
  type Placed,
  placeA,
  placeB,
  type Points,
  typePoint,
  viewOf,
} from "./editor.ts";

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
  /** The segment being drafted in the point editor: its points and how often it will play, in which source. */
  draft: Draft | null;
  /** The segment loaded into the point editor (its id), `null` while the editor drafts a new one. */
  selected: number | null;
  /** The last deleted segment, for Undo. */
  undo: { key: string; index: number; segment: Segment } | null;
  /** Where playback was left when the chain ended (paused after its last segment), in which source. */
  stoppedAt: { sourceId: number; at: number } | null;
}

interface Draft extends Points {
  sourceId: number;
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

/** Why a command of the point editor cannot run now (its `reason`). */
const WHY = {
  video: "Open a video to mark segments",
  editing: "Click Done to finish editing first",
  unset: "Set A and B first",
  keeps: "A segment being edited keeps both points",
  noA: "No start point set",
  noB: "No end point set",
  // Kept as a reason so the palette lists Undo Delete Segment at all times (a disabled command without one is not
  // listed), where typing "segment" finds it.
  noUndo: "No segment deleted",
} as const;

/** Milliseconds a refusal by a button keeps its red edge. */
const REFUSAL_SHOWN = 3000;

/** Milliseconds without a nudge before held nudges are saved, drawn on the seek bar and armed. */
const NUDGE_SETTLE = 150;

/** How far (media seconds at 1×) playback may be from where the chain ended for Play to start it again. */
const RESUME_SLACK = 0.3;

/** A rate change of more than this re-arms the trigger with a lead for the new speed. */
const RATE_STEP = 0.001;

/**
 * Loop Chain (`zysilm.loopchain`): mark several A-B segments of a video in
 * the sidebar and play them one after another, once round or again and again.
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
  // The chain ended (paused after its last segment) and playback starts again: the chain starts again too.
  const resume = plugin.trigger("resume").enter((event) => resumed(event));
  // The player's A-B loop goes while the chain is ended: see loopCleared.
  const loopWatch = plugin
    .trigger("loop-cleared")
    .leave((event) => loopCleared(event));
  // The playlist gained or lost a next item: an end at the end of the file moves (played()), so the ends are armed
  // again and a wait running now looks again.
  const nextItem = plugin
    .trigger("next-item")
    .enter(() => nextChanged())
    .leave(() => nextChanged());

  let on = false;
  let file: Kept["file"] = null;
  let segments: Segment[] = [];
  let chain: Chain = { ...IDLE };
  let draft: Draft | null = null;
  let stoppedAt: Kept["stoppedAt"] = null;
  let selected: number | null = null;
  /** The last refusal (or change) of a point, said in the tooltip of its field, and the field it concerns. */
  let note: Note | null = null;
  let invalid: "a" | "b" | "" = "";
  /** Bumped when a typed value was applied: the field closes. */
  let done = 0;
  /** The chapter starts of the file playing, for the mini timeline. */
  let chapters: { sourceId: number; starts: number[] } | null = null;
  let undo: Kept["undo"] = null;
  /** The tab is on screen: a stream follows the position. */
  let live = false;
  let feed: StateStream | null = null;
  /** The segment the seek bar shows as playing, as drawn last. */
  let drawnLit: number | null | undefined;
  /** Counts the user's starts and stops of the chain: only the latest one seeks. */
  let intent = 0;
  let stopped = false;
  /**
   * The waits running now (pause). Each one leaves the set when it ends, so
   * nothing is kept per wait: a race against one long-lived promise would
   * hang a reaction on it at every wait, thousands in a long Repeat All run.
   */
  const waits = new Set<() => void>();
  /** Wakes a waiting jump early, to look again: the list, the switch or the file changed. */
  function poke() {
    for (const wake of [...waits]) wake();
  }
  plugin.onDispose(() => {
    if (fading) clearTimeout(fading);
    // Held nudges not settled yet are kept all the same.
    if (unsettled) {
      clearTimeout(unsettled);
      unsettled = null;
      save();
    }
    stopped = true;
    poke();
  });

  function keep() {
    void session
      .set("state", {
        on,
        file,
        chain,
        draft,
        selected,
        undo,
        stoppedAt,
      } satisfies Kept)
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
    // Held nudges of the file before are kept for that file.
    settleNow();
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
      draft = kept.draft?.sourceId === state.sourceId ? kept.draft : null;
      selected = typeof kept.selected === "number" ? kept.selected : null;
      stoppedAt =
        kept.stoppedAt?.sourceId === state.sourceId ? kept.stoppedAt : null;
    }
    if (state.phase === "ready" || state.phase === "ended")
      await load(state, same ? kept.file!.key : null);
    if (!segments.some((s) => s.id === selected)) selected = null;
    void readChapters(player.state);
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
    if (!here()) {
      layer.set([]);
      return layer.setRanges([]);
    }
    // The draft's points as markers, so a start set a while ago is still in sight on the seek bar.
    const marks = [];
    if (draft?.a != null)
      marks.push({
        time: draft.a,
        kind: "marker" as const,
        title: text("Start point (A)"),
      });
    if (draft?.b != null)
      marks.push({
        time: draft.b,
        kind: "marker" as const,
        title: text("End point (B)"),
      });
    layer.set(marks, { ifCurrent: player.state });
    // In the accent: the segment being edited, else the one playing.
    const lead = selected ?? shown;
    const length = player.state.duration;
    const last = length !== null && length > 0 ? length : Infinity;
    const ranges = [];
    for (const [i, s] of segments.entries()) {
      // The player refuses the whole list for one range past the end of the media: each is held inside it.
      const end = Math.min(s.b, last);
      if (!(end > s.a)) continue;
      // A deactivated segment is not drawn (the seek bar has two range styles only, so "off" could not be told
      // apart), unless it is the one being edited.
      if (!s.enabled && s.id !== selected) continue;
      ranges.push({
        start: s.a,
        end,
        // Two styles only: the edited or playing segment in the accent, the others shaded; a deactivated one says so in its title.
        style: s.id === lead ? ("selection" as const) : ("region" as const),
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
    if (on && here(state) && chain.done && enabled(segments).length) {
      resume.firesOn(when.playing);
      loopWatch.firesOn(when.looping);
    } else {
      resume.off();
      loopWatch.off();
    }
    const list =
      on && here(state) ? watchRanges(played(), chain, tailAt(rate)) : [];
    if (!list.length) {
      ends.off();
      speed.off();
      fileEnd.off();
      nextItem.off();
      return;
    }
    nextItem.firesOn(when.can("next"));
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
      atFileEnd(played(), chain, length, tailAt(rate))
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

  async function nextChanged() {
    await ready;
    if (!(await look())) return;
    arm();
    poke();
  }

  async function respeed() {
    await ready;
    await player.refresh();
    arm();
    // A jump being waited for is timed at the old speed: look again at the new one.
    poke();
  }

  // ------------------------------------------------------------------ jumping
  /**
   * The segments as the jumps use them. When the player would open the next
   * item of a playlist at the end of the file, an end at the end of the file
   * is moved a moment before it (heldBeforeEnd), so the chain keeps the file;
   * otherwise the end of the file counts as reaching it (endOfFile).
   */
  const played = () => {
    const state = player.state;
    return state.can.next
      ? heldBeforeEnd(segments, state.duration, state.rate)
      : segments;
  };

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
    new Promise<void>((resolve) => {
      const wake = () => {
        waits.delete(wake);
        resolve();
      };
      waits.add(wake);
      void timing.sleep(Math.max(5, ms)).then(wake);
    });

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
   * `base` is the first pin; `landed`: the plugin has just jumped to
   * `from`, which the player's state may not show yet.
   */
  async function crossingAfter(
    me: number,
    from: number,
    base: PlayerState,
    landed: boolean,
  ): Promise<{ b: number; base: PlayerState } | null> {
    let b = upcoming(played(), chain, from)?.b;
    for (let first = true; b !== undefined; first = false) {
      const now = await look();
      if (!now || me !== runner || !usable(now)) return null;
      let at = now.position!;
      if (first && landed && (at < from - 0.05 || at >= b)) at = from;
      if (at < b - 0.01 * now.rate) {
        base = now;
        b = upcoming(played(), chain, at)?.b;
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
      if (at >= b + tailAt(now.rate) || !endingAt(played(), chain, b))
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
  // A long run of jumps (a short segment with Repeat All) is not stopped as idle: the player has no notion of a handler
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
      const target = endingAt(played(), chain, found.b)!;
      const step = reach(played(), chain, target, settings.value.repeatAll);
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
      if (step.kind === "pause")
        stoppedAt = { sourceId: found.base.sourceId, at: found.b };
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
    const target = atFileEnd(played(), chain, state.duration, near);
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
    // saw playback on its way to it, and pinned to that state nobody has paused, moved the position or changed the
    // speed since.
    const seen = heading;
    if (
      !pin &&
      seen &&
      seen.sourceId === state.sourceId &&
      seen.phase === "ready" &&
      !seen.paused &&
      seen.position !== null &&
      seen.position < target.b &&
      upcoming(played(), chain, seen.position)?.b === target.b
    )
      pin = seen;
    if (!pin) return;
    const step = reach(played(), chain, target, settings.value.repeatAll);
    if (step.kind === "none") return;
    // Still at the end (the timer may have started the next round meanwhile), and nothing came since the pinned
    // state: checked on a state read now, which the seek is then pinned to.
    const now = await look();
    if (!now || !here(now) || now.phase !== "ended" || !player.isCurrent(pin))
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
    if (step.kind === "pause")
      stoppedAt = {
        sourceId: now.sourceId,
        at: now.position ?? state.duration,
      };
    changed();
  }

  /**
   * Playback started again after the chain ended (Play pressed at the pause
   * after the last segment, or after a seek): from inside an active segment
   * the chain continues with that one, as while it runs; from anywhere else it
   * starts again at the first active segment.
   */
  async function resumed(event: TriggerEvent) {
    await ready;
    const state = event.state;
    if (
      !on ||
      stopped ||
      !chain.done ||
      !here(state) ||
      state.loop ||
      state.position === null
    )
      return;
    const at = state.position;
    // Still where the chain left it: it starts again at the first active segment (not when the player's A-B loop
    // was cleared while playing: nothing jumps at that moment).
    if (
      !loopJustCleared &&
      stoppedAt?.sourceId === state.sourceId &&
      Math.abs(at - stoppedAt.at) <= RESUME_SLACK * Math.max(1, state.rate)
    )
      return begin();
    // Anywhere else playback goes on from there; inside an active segment the chain goes on with that one, else
    // with the segment whose end playback reaches first (with the ends as the jumps use them).
    const inside = played().find(
      (s) => s.enabled && at >= s.a - 0.05 && at < s.b - 0.05,
    );
    chain = inside ? { current: inside.id, done: false } : { ...IDLE };
    stoppedAt = null;
    changed();
    poke();
    if (!following) void follow(at, state, false);
  }

  /**
   * The player's A-B loop was cleared after the chain ended: while playing, the chain takes over again at the next
   * segment end reached (as after Play elsewhere), without a jump now.
   */
  let loopJustCleared = false;
  async function loopCleared(event: TriggerEvent) {
    await ready;
    if (event.state.paused) return;
    loopJustCleared = true;
    try {
      await resumed(event);
    } finally {
      loopJustCleared = false;
    }
  }

  /**
   * Start the chain at its first enabled segment (or at `from`), in the source
   * playing now; `play`: playback starts too (a double click on a row).
   */
  async function begin(from?: Segment, play = false) {
    const mine = ++intent;
    stoppedAt = null;
    poke();
    const first = from
      ? { to: from.a, chain: { current: from.id, done: false } }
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
      if (play) await unpause();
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
    rowAsked++;
    // The editor starts afresh in another file: a draft or a selection belonged to the file before.
    draft = null;
    selected = null;
    note = null;
    invalid = "";
    chain = { ...IDLE };
    poke();
    if (!(await load(state))) return;
    void readChapters(state);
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

  // ------------------------------------------------------------------ the point editor
  /** The segment loaded into the editor, if it is still in the list. */
  const edited = () =>
    selected === null ? undefined : segments.find((s) => s.id === selected);

  /** The points the editor shows: the edited segment's, else the draft's in this file. */
  function points(): Points {
    const s = edited();
    if (s) return { a: s.a, b: s.b };
    return draft && here() && draft.sourceId === file?.sourceId
      ? { a: draft.a, b: draft.b }
      : { a: null, b: null };
  }

  /** The draft as the mini timeline zooms on it: once both points are set. */
  function draftSpan(): { id: number; a: number; b: number } | undefined {
    if (edited()) return undefined;
    const p = points();
    return p.a !== null && p.b !== null
      ? { id: -1, a: p.a, b: p.b }
      : undefined;
  }

  /** The draft of the file playing (a new one when there is none). */
  function draftHere(): Draft | null {
    if (!here() || !file) return null;
    if (!draft || draft.sourceId !== file.sourceId)
      draft = { sourceId: file.sourceId, a: null, b: null };
    return draft;
  }

  /** Apply what the editor worked out: to the edited segment, or to the draft. */
  function apply(placed: Placed, which: "a" | "b" | null) {
    // A new result replaces the refusal shown: its timer (a button's refusal fading) goes with it; a typed refusal
    // stays until its field closes or a point is placed.
    if (fading) {
      clearTimeout(fading);
      fading = null;
    }
    note = placed.note;
    // A refusal marks its field (a red edge, the reason in its tooltip) and is said on the video too, as a command's
    // reason is; B cleared by an A at or after it is said there as well.
    invalid = placed.refused && which ? which : "";
    if (placed.note) sayNote(placed.note);
    if (!placed.refused) {
      const s = edited();
      if (s) {
        const { a, b } = placed.points;
        if (a !== null && b !== null)
          return edit(
            segments.map((x) => (x.id === s.id ? { ...x, a, b } : x)),
          );
      } else {
        const d = draftHere();
        if (d) {
          d.a = placed.points.a;
          d.b = placed.points.b;
        }
      }
    }
    keep();
    draw();
    plugin.update();
  }

  /** A reason not said in the last 2 s (the same refusal again says nothing new). */
  let lastSaid: { reason: string; at: number } | null = null;
  function fresh(reason: string) {
    const now = timing.now();
    if (lastSaid?.reason === reason && now - lastSaid.at < 2000) return false;
    lastSaid = { reason, at: now };
    return true;
  }

  /** A refusal by a button or key (no field open to keep it): its red edge goes after a while. */
  let fading: ReturnType<typeof setTimeout> | null = null;
  function fadeRefusal() {
    if (fading) clearTimeout(fading);
    const shown = invalid;
    fading = setTimeout(() => {
      fading = null;
      if (!invalid || invalid !== shown) return;
      invalid = "";
      note = null;
      plugin.update();
    }, REFUSAL_SHOWN);
  }

  /** The reason of a refusal (or a change the user did not ask for) on the video. */
  function sayNote(n: Note) {
    if (!fresh(n)) return;
    if (n === "b-early")
      say(osd.show("B must be at least {} s after A", [MIN_LENGTH]));
    else if (n === "a-late")
      say(osd.show("A must be at least {} s before B", [MIN_LENGTH]));
    else if (n === "b-cleared")
      say(osd.show("A was at or after B, so B was cleared"));
    else if (n === "format") say(osd.show("Type a time like 1:15.5"));
    else say(osd.show("Type a time inside the video, like 1:15.5"));
  }

  /** Set A here / Set B here: the point at the playing position. */
  async function setPoint(which: "a" | "b") {
    await ready;
    const now = await player.refresh();
    if (!here(now) || !file || now.position === null)
      return say(osd.show("Open a video to mark segments"));
    const at = now.position;
    const keepB = !!edited();
    apply(
      which === "a"
        ? placeA(points(), at, now.duration, keepB)
        : placeB(points(), at, now.duration),
      which,
    );
    if (invalid) fadeRefusal();
  }

  function typeTime(which: "a" | "b", typed: string) {
    if (!here()) return;
    const placed = typePoint(
      points(),
      which,
      parseTime(typed),
      duration(),
      !!edited(),
    );
    apply(placed, which);
    if (!placed.refused) done++;
    plugin.update();
  }

  function nudgeBy(which: "a" | "b", direction: number) {
    if (!here()) return;
    const before = points();
    const after = nudgePoint(
      before,
      which,
      Math.sign(direction) * 0.1,
      duration(),
    );
    if (after.a === before.a && after.b === before.b) return;
    const s = edited();
    if (!s || after.a === null || after.b === null)
      return apply({ points: after, refused: false, note: null }, which);
    // A held ‹ › steps every 60 ms: the fields and the small timeline follow each step, the rest (saving, the seek
    // bar, the watched ends) once the steps pause.
    note = null;
    invalid = "";
    const { a, b } = after;
    segments = segments.map((x) => (x.id === s.id ? { ...x, a, b } : x));
    plugin.update();
    settleLater();
  }

  /** The edit of held nudges, made once they pause for NUDGE_SETTLE ms (or the plugin stops). */
  let unsettled: ReturnType<typeof setTimeout> | null = null;
  function settleLater() {
    if (unsettled) clearTimeout(unsettled);
    unsettled = setTimeout(settleNow, NUDGE_SETTLE);
  }
  function settleNow() {
    if (!unsettled) return;
    clearTimeout(unsettled);
    unsettled = null;
    edit(segments);
  }

  /** × on a point of the draft: that point goes (a segment being edited keeps both). */
  function clearPoint(which: "a" | "b") {
    if (edited() || !draft || !here() || draft.sourceId !== file?.sourceId)
      return;
    draft[which] = null;
    if (draft.a === null && draft.b === null) draft = null;
    note = null;
    invalid = "";
    keep();
    draw();
    plugin.update();
  }

  /** Why Add Segment cannot run now, or `null` when it can. */
  function addBlocked(): string | Text | null {
    if (!here() || !file) return WHY.video;
    if (edited()) return WHY.editing;
    if (segments.length >= MAX_SEGMENTS)
      return text("A video can have up to {} segments", [MAX_SEGMENTS]);
    if (!complete(points())) return WHY.unset;
    return null;
  }

  /** Add Segment: the draft goes to the end of the list, and the editor is empty again. */
  async function add() {
    await ready;
    const blocked = addBlocked();
    if (blocked !== null) {
      // The reason on the video, as the palette gives it (not twice within 2 s).
      if (!fresh(String(blocked))) return;
      if (blocked === WHY.video) say(osd.show("Open a video to mark segments"));
      else if (blocked === WHY.editing)
        say(osd.show("Click Done to finish editing first"));
      else if (blocked === WHY.unset) say(osd.show("Set A and B first"));
      else say(osd.show("A video can have up to {} segments", [MAX_SEGMENTS]));
      return;
    }
    const { a, b } = points() as { a: number; b: number };
    draft = null;
    note = null;
    invalid = "";
    // Nothing to play before (switched on without active segments): the new one plays at once. After the chain
    // ended it does not: Play starts the chain again.
    const idle = on && !enabled(segments).length;
    segments = append(segments, { a, b });
    const added = segments[segments.length - 1]!;
    dropRow();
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

  /** A click on a row: that segment into the editor. */
  function select(id: number) {
    if (!segments.some((s) => s.id === id)) return;
    selected = id;
    note = null;
    invalid = "";
    keep();
    draw();
    plugin.update();
  }

  /** Done (or Esc): the editor drafts a new segment again. */
  function finish() {
    if (selected === null) return;
    selected = null;
    note = null;
    invalid = "";
    keep();
    draw();
    plugin.update();
  }

  /**
   * The zoom of the mini timeline while a segment is edited, or a draft has
   * both points (its id -1): worked out when it is selected, and kept while
   * the segment stays inside it, so a handle does not move under the pointer
   * after a drag.
   */
  let zoom: { id: number; start: number; end: number; zoomed: boolean } | null =
    null;
  function viewFor(
    length: number,
    s: { id: number; a: number; b: number } | undefined,
  ) {
    if (!s) return viewOf(length, null);
    if (
      !zoom ||
      zoom.id !== s.id ||
      zoom.end > length + 1e-9 ||
      s.a < zoom.start - 1e-9 ||
      s.b > zoom.end + 1e-9
    )
      zoom = { id: s.id, ...viewOf(length, { a: s.a, b: s.b }) };
    return zoom;
  }

  async function readChapters(state: PlayerState) {
    if (chapters?.sourceId === state.sourceId) return;
    try {
      const got = await player.chapters();
      if (got.sourceId !== player.state.sourceId) return;
      chapters = {
        sourceId: got.sourceId,
        starts: got.chapters.map((c) => c.start).filter(Number.isFinite),
      };
      plugin.update();
    } catch (error) {
      if (!stopped) log("chapters", error);
    }
  }

  /** A segment of the file playing, changed by the tab. */
  function edit(next: Segment[]) {
    dropRow();
    segments = next;
    if (!segments.some((s) => s.id === selected)) selected = null;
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
    // A double click plays: the editing of that row (a slow double click, the first click of which selected it) ends.
    if (selected === id) finish();
    if (on && segment.enabled) return begin(segment, true);
    const mine = ++intent;
    const now = await player.refresh();
    if (mine !== intent || !here(now) || !now.can.seek) return;
    // A deactivated row played with the switch on: the chain is no longer ended (Play would start it again over this
    // row); a segment reached later is picked up at its end.
    if (on && chain.done) {
      chain = { ...IDLE };
      stoppedAt = null;
      changed();
    }
    try {
      await player.seek(segment.a, { ifCurrent: now });
    } catch (error) {
      if ((error as PluginError).code !== "stale") log("seek", error);
      return;
    }
    await unpause();
  }

  /** Playback starts, if it is paused (a double click on a row plays it). */
  async function unpause() {
    const now = await look();
    if (!now || !here(now) || !now.paused) return;
    await player
      .setPaused(false, { ifCurrent: now })
      .catch((error: PluginError) => {
        if (error.code !== "stale") log("play", error);
      });
  }

  const duration = () => (here() ? player.state.duration : null);
  /** The list shows whole seconds for a file of an hour or more (the hours take the room of the tenths). */
  const whole = () => (duration() ?? 0) >= 3600;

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
  // The point editor's commands. Set A / Set B act on the segment being edited while one is, else on the draft.
  const noVideo = () => (here() && file ? null : WHY.video);
  const setA = plugin.commands.add({
    id: "set-a",
    title: "Set Segment Start (A)",
    category: "Loop Chain",
    home: "tab",
    enabled: () => noVideo() === null,
    reason: () => noVideo(),
    run: () => setPoint("a"),
  });
  const setB = plugin.commands.add({
    id: "set-b",
    title: "Set Segment End (B)",
    category: "Loop Chain",
    home: "tab",
    enabled: () => noVideo() === null,
    reason: () => noVideo(),
    run: () => setPoint("b"),
  });
  const addCommand = plugin.commands.add({
    id: "add",
    title: "Add Segment",
    category: "Loop Chain",
    home: "tab",
    enabled: () => addBlocked() === null,
    reason: () =>
      !here() || !file
        ? WHY.video
        : edited()
          ? WHY.editing
          : segments.length >= MAX_SEGMENTS
            ? text("A video can have up to {} segments", [MAX_SEGMENTS])
            : !complete(points())
              ? WHY.unset
              : null,
    run: () => add(),
  });
  /** Why a draft's point cannot be cleared, or `null`. */
  const clearBlocked = (which: "a" | "b") =>
    noVideo() ??
    (edited()
      ? WHY.keeps
      : points()[which] === null
        ? which === "a"
          ? WHY.noA
          : WHY.noB
        : null);
  plugin.commands.add({
    id: "clear-a",
    title: "Clear Segment Start (A)",
    category: "Loop Chain",
    home: "tab",
    enabled: () => clearBlocked("a") === null,
    reason: () => clearBlocked("a"),
    run: () => clearPoint("a"),
  });
  plugin.commands.add({
    id: "clear-b",
    title: "Clear Segment End (B)",
    category: "Loop Chain",
    home: "tab",
    enabled: () => clearBlocked("b") === null,
    reason: () => clearBlocked("b"),
    run: () => clearPoint("b"),
  });
  plugin.commands.add({
    id: "undo",
    title: "Undo Delete Segment",
    category: "Loop Chain",
    home: "tab",
    enabled: () => !!undo && undo.key === file?.key,
    reason: () => (!!undo && undo.key === file?.key ? null : WHY.noUndo),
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
    const ours = here(state) && !!file;
    const length =
      ours && state.duration && state.duration > 0 ? state.duration : 0;
    const position = showing && ours ? state.position : null;
    const shown = on && ours ? playing(segments, chain, position) : null;
    const long = whole();
    const s = ours ? edited() : undefined;
    const p = ours ? points() : { a: null, b: null };
    // The part of the file the mini timeline shows, and a time's place in it (0–1); -1 outside it.
    const view = viewFor(length, s ?? (ours ? draftSpan() : undefined));
    const span = view.end - view.start;
    const at = (t: number | null) =>
      t === null || !(span > 0) || t < view.start - 1e-9 || t > view.end + 1e-9
        ? -1
        : (t - view.start) / span;
    const inView = (t: number) =>
      span > 0 ? Math.max(0, Math.min(1, (t - view.start) / span)) : 0;
    const current =
      shown !== null ? segments.findIndex((x) => x.id === shown) : -1;
    const starts = chapters?.sourceId === state.sourceId ? chapters.starts : [];
    const ticks = new Set<number>();
    for (const t of starts)
      if (span > 0 && t > view.start && t < view.end)
        ticks.add(Math.round(((t - view.start) / span) * 1000));
    const key = (id: string) => plugin.commands.keys(id)[0] ?? "";
    return {
      usable: ours,
      on,
      repeatAll: settings.value.repeatAll,
      rows: ours
        ? segments.map((x, i) => ({
            id: x.id,
            number: i + 1,
            a: clock(x.a, long),
            b: clock(x.b, long),
            // Under a minute in seconds ("5.0", the tab adds the unit), else as a time.
            length:
              x.b - x.a < 60 ? (x.b - x.a).toFixed(1) : clock(x.b - x.a, long),
            seconds: x.b - x.a < 60,
            enabled: x.enabled,
            playing: x.id === shown,
            selected: x.id === selected,
          }))
        : [],
      // Inside the part shown: an address may report less than its saved segments reach, and a segment
      // that starts at or past the end shown has nothing to draw (its row still lists it).
      bars:
        span > 0
          ? segments
              .filter((x) => x.a < view.end && x.b > view.start)
              .map((x) => ({
                id: x.id,
                a: inView(x.a),
                b: inView(x.b),
                enabled: x.enabled,
                playing: x.id === shown,
                selected: x.id === selected,
              }))
          : [],
      head: position !== null ? at(position) : -1,
      ticks: [...ticks].map((x) => `M${x} 0V1`).join(""),
      zoomed: view.zoomed,
      viewStart: view.zoomed ? clock(view.start, long) : "",
      viewEnd: view.zoomed ? clock(view.end, long) : "",
      viewFrom: view.start,
      viewLength: span > 0 ? span : 0,
      whole: long,
      statusSegment: current + 1,
      // The player's A-B loop holds playback: the segments wait until it is cleared.
      loopWaiting: ours && on && !!state.loop,
      statusPosition:
        position !== null && current < 0 ? clock(position, long) : "",
      // The point editor.
      editing: !!s,
      editNumber: s ? segments.indexOf(s) + 1 : 0,
      pointA: p.a === null ? "" : clock(p.a),
      pointB: p.b === null ? "" : clock(p.b),
      aAt: at(p.a),
      bAt: at(p.b),
      draftSpan: !s && complete(p),
      canAdd: addBlocked() === null,
      full: ours && segments.length >= MAX_SEGMENTS,
      maxSegments: MAX_SEGMENTS,
      note: note ?? "",
      minLength: String(MIN_LENGTH),
      invalid,
      done,
      noEnabled: on && ours && !enabled(segments).length,
      keys: {
        seta: key("set-a"),
        setb: key("set-b"),
        add: key("add"),
        cleara: key("clear-a"),
        clearb: key("clear-b"),
        toggle: key("toggle"),
      },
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
  on_("setPoint", (which: string) => setPoint(which === "b" ? "b" : "a"));
  on_("clearPoint", (which: string) => clearPoint(which === "b" ? "b" : "a"));
  on_("nudge", (which: string, direction: number) =>
    nudgeBy(which === "b" ? "b" : "a", Number(direction)),
  );
  on_("typePoint", (which: string, typed: string) =>
    typeTime(which === "b" ? "b" : "a", String(typed)),
  );
  on_("add", () => add());
  on_("select", (id: number) => select(Number(id)));
  on_("finish", () => finish());
  on_("seekTo", (id: number) => seekTo(Number(id)));
  on_("setEnabled", (id: number, value: boolean) =>
    setActive(Number(id), value === true),
  );
  on_("remove", (id: number) => remove(Number(id)));
  on_("move", (id: number, to: number) =>
    edit(move(segments, Number(id), Number(to))),
  );
  // A handle of the segment being edited, dragged on the mini timeline to this place (0–1) of the part shown.
  on_("edgeMoved", (which: string, fraction: number) => {
    const s = edited();
    const length = duration();
    if (!length || !Number.isFinite(Number(fraction))) return;
    const end = which === "b" ? "b" : "a";
    if (!s) {
      // A flag of the draft: held MIN_LENGTH from the other point, as for a segment being edited (and as ‹ › do).
      const span = draftSpan();
      if (!span) return;
      const view = viewFor(length, span);
      const at = view.start + Number(fraction) * (view.end - view.start);
      const [moved] =
        setEnd([{ ...span, enabled: true }], span.id, end, at, length) ?? [];
      if (!moved) return;
      apply(
        { points: { a: moved.a, b: moved.b }, refused: false, note: null },
        end,
      );
      return;
    }
    const view = viewFor(length, s);
    const next = setEnd(
      segments,
      s.id,
      which === "b" ? "b" : "a",
      view.start + Number(fraction) * (view.end - view.start),
      length,
    );
    note = null;
    if (next) edit(next);
  });
  // A row: its own actions, then the tab's. Elsewhere in the tab: the tab's.
  on_("rowMenu", async (id: number, x: number, y: number) => {
    const items = await rowCommands(Number(id));
    if (items) menu([...items, null, toggle, repeatAll], Number(x), Number(y));
  });
  on_("contextMenu", (x: number, y: number) => {
    rowAsked++;
    dropRow();
    menu(
      [toggle, repeatAll, null, setA, setB, addCommand],
      Number(x),
      Number(y),
    );
  });
  on_("typingCancelled", () => {
    if (!invalid) return;
    invalid = "";
    note = null;
    plugin.update();
  });
  on_("focusChanged", (focused: boolean) =>
    panel.setInteraction({ focused: focused === true }),
  );
  on_("dragging", (dragging: boolean) =>
    panel.setInteraction({ dragging: dragging === true }),
  );
}
