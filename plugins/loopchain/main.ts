import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command, PanelState, Plugin, PlayerState, PluginError, StateStream, TriggerEvent } from "@vestra-player/sdk";
import {
  append,
  type Chain,
  clampRepeat,
  clock,
  currentOf,
  EMPTY_STORE,
  enabled,
  fromMarks,
  IDLE,
  isStore,
  LEAD,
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
  TAIL,
  upcoming,
  watchRanges,
} from "./chain.ts";

/** What the plugin keeps across player restarts besides the segments (`settings.json`). Play Segments is never kept. */
export interface Settings {
  repeatAll: boolean;
}

const isSettings = (v: unknown): v is Settings => typeof v === "object" && v !== null && typeof (v as Settings).repeatAll === "boolean";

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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
 */
export async function fileKey(state: PlayerState): Promise<string | null> {
  if (state.kind !== "media" || !state.source || state.duration === null || !(state.duration > 0)) return null;
  const path = localPath(state.source);
  let id: string;
  if (path) {
    const real = await realpath(path);
    const info = await stat(real);
    id = `file|${real}|${info.size}|${Math.trunc(info.mtimeMs)}`;
  } else if (/^[a-z][a-z0-9+.-]+:\/\//i.test(state.source)) id = `url|${state.source}`;
  else return null;
  return createHash("sha256").update(id).digest("hex");
}

/**
 * The tab counts as on screen while it is, and while it is the front tab of a
 * fullscreen sidebar collapsed at the edge (the player announces no pop-out).
 */
const followed = (state: PanelState | null) => !!state && (state.effective || (state.active && state.preferred && state.reason === "fullscreen"));

/**
 * Loop Chain (`zysilm.loopchain`): mark several A-B segments of a video in
 * the sidebar and play them one after another, each as many times as asked.
 *
 * The jumps are the plugin's own seeks, never the player's single A-B loop
 * (`player.setLoop`, which the built-in Basic Playback plugin owns). The
 * player watches the segment ends with one position trigger and wakes the
 * plugin {@link LEAD} seconds before one; the plugin then waits for the end
 * with a timer of its own and seeks, pinned to the state it read
 * (`ifCurrent`), so a pause, a seek, a speed change or another file in
 * between makes the seek do nothing. Between ends, with its tab in the
 * background, the plugin holds nothing and may be stopped.
 */
export default function activate(plugin: Plugin) {
  const { player, when, osd } = plugin;
  const { text } = plugin.i18n;
  const log = (...args: unknown[]) => console.error("loopchain:", ...args);
  const settings = plugin.storage.json<Settings>("settings", { defaults: { repeatAll: false }, validate: isSettings });
  const store = plugin.storage.json<Store>("segments", { defaults: EMPTY_STORE, validate: isStore });
  const session = plugin.storage.session;
  const layer = plugin.timeline.layer();
  /** Headless hosts refuse the OSD; that never fails the action itself. */
  const say = (showing: Promise<void>) => void showing.catch(() => {});

  // The player calls this when playback is about to reach a watched segment end (LEAD seconds before it), or at once
  // when a seek lands just before or just after one. Named: an update of the plugin keeps its condition.
  const ends = plugin.trigger("ends").enter((event) => reached(event));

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

  function keep() {
    void session.set("state", { on, file, chain, pending, undo } satisfies Kept).catch((error: unknown) => log("session", error));
  }

  /** The file's segments to disk (debounced by the store), the file marked as used now. */
  function save() {
    if (!file) return;
    store.save(remember(store.value, file.key, segments, Date.now()));
  }

  /** The playing source is the one the segments belong to. */
  const here = (state: PlayerState = player.state) => !!file && state.sourceId === file.sourceId;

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
    segments = key ? readSegments(store.value.files[key]?.segments) : [];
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
    if (state.phase === "ready" || state.phase === "ended") await load(state, same ? kept.file!.key : null);
    publish();
    plugin.update();
  }
  const ready = init().catch((error: unknown) => log("start", error));

  // ------------------------------------------------------------------ the seek bar and the trigger
  /** The segment shown as playing: with the tab on screen from the position, otherwise the chain's current one. */
  function lit(): number | null {
    if (!on || chain.done || !here()) return null;
    return live ? playing(segments, chain, player.state.position) : (currentOf(segments, chain)?.id ?? null);
  }

  function draw() {
    const shown = lit();
    drawnLit = shown;
    if (!here()) return layer.setRanges([]);
    layer.setRanges(
      segments.map((s, i) => ({
        start: s.a,
        end: s.b,
        // Two styles only: the playing segment in the accent, the others shaded; a deactivated one says so in its title.
        style: s.id === shown ? ("selection" as const) : ("region" as const),
        title: s.enabled ? text("Segment {}", [i + 1]) : text("Segment {} (off)", [i + 1]),
      })),
      { ifCurrent: player.state },
    );
  }

  function arm() {
    const list = on && here() ? watchRanges(segments, chain) : [];
    if (!list.length) return void ends.off();
    // Not while the player's own A-B loop is set: it owns the jumps then.
    ends.firesOn(when.playing.and(when.looping.not(), when.can("seek"), when.position.in(list, { lead: LEAD })));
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

  // ------------------------------------------------------------------ jumping
  /**
   * Playback is about to reach a watched end. Wait for it and act (a repeat,
   * the next segment, a pause after the last), then look again: the next
   * end may be just as near (short segments, ends close together), and the
   * player tells the plugin only when its condition turns true.
   */
  async function reached(event: TriggerEvent) {
    await ready;
    // The first look also takes an end just behind the playhead: a wake that came a little late.
    let late = !!event.range;
    for (let round = 0; round < 1000; round++) {
      if (!on || !file) return;
      const now = await player.refresh();
      if (!here(now) || now.phase !== "ready" || now.paused || now.loop || now.position === null || !now.can.seek) return;
      const target = upcoming(segments, chain, now.position, late);
      late = false;
      // Further away: the trigger wakes the plugin for it.
      if (!target || target.b - now.position > LEAD + TAIL + 0.25) return;
      const wait = ((target.b - now.position) / now.rate) * 1000;
      if (wait > 0) await sleep(wait);
      // The list may have changed meanwhile (an edit in the tab): act only on the segment as it is now.
      const fresh = segments.find((s) => s.id === target.id);
      if (!on || !here(now) || !fresh || fresh.b !== target.b || !fresh.enabled) continue;
      // The player's A-B loop set during the wait (it does not make the state stale): it owns the jumps now.
      if (wait > 0 && (await player.refresh()).loop) return;
      const step = reach(segments, chain, fresh, settings.value.repeatAll);
      try {
        // `stale`: the user paused, moved the playhead, changed the speed or opened something meanwhile; their action wins.
        if (step.kind === "seek") await player.seek(step.to, { ifCurrent: now });
        else if (step.kind === "pause") await player.setPaused(true, { ifCurrent: now });
        else return;
      } catch (error) {
        if ((error as PluginError).code === "stale") continue;
        log("jump", error);
        return;
      }
      chain = step.chain;
      changed();
      if (step.kind === "pause") return;
    }
  }

  /** Start the chain at its first enabled segment (or at `from`), in the source playing now. */
  async function begin(from?: Segment) {
    const first = from ? { to: from.a, chain: { current: from.id, pass: 1, done: false } } : start(segments);
    chain = first ? first.chain : { ...IDLE };
    changed();
    if (!first) return;
    const now = await player.refresh();
    if (!here(now) || !now.can.seek) return;
    await player.seek(first.to, { ifCurrent: now }).catch((error: PluginError) => {
      if (error.code !== "stale") log("seek", error);
    });
  }

  // ------------------------------------------------------------------ files
  player.on("source.ready", async ({ state }) => {
    await ready;
    pending = null;
    chain = { ...IDLE };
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
      chain = { ...IDLE };
      changed();
    }
    if (announce) say(osd.show(on ? "Play Segments: On" : "Play Segments: Off"));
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
    if (!here(now) || now.position === null) return say(osd.show("Open a video to mark segments"));
    if (!pending || pending.sourceId !== now.sourceId) {
      if (segments.length >= MAX_SEGMENTS) return say(osd.show("A video can have up to {} segments", [MAX_SEGMENTS]));
      pending = { sourceId: now.sourceId, at: now.position };
      keep();
      plugin.update();
      return say(osd.show("Segment start: {}", [clock(now.position)]));
    }
    const range = fromMarks(pending.at, now.position, now.duration);
    if (!range) return say(osd.show("A segment must be at least {} s long", [MIN_LENGTH]));
    pending = null;
    // Nothing to play before (switched on without enabled segments, or the chain ended): the new one plays at once.
    const idle = on && (chain.done || !enabled(segments).length);
    segments = append(segments, range);
    const added = segments.at(-1)!;
    save();
    say(osd.show("Segment {} added: {} – {}", [segments.length, clock(added.a), clock(added.b)]));
    if (idle) await begin(added);
    else changed();
  }

  /** A segment of the file playing, changed by the tab. */
  function edit(next: Segment[]) {
    segments = next;
    save();
    changed();
  }

  function remove(id: number) {
    const index = segments.findIndex((s) => s.id === id);
    if (index < 0 || !file) return;
    undo = { key: file.key, index, segment: segments[index]! };
    edit(segments.filter((s) => s.id !== id));
    say(osd.show("Segment {} deleted", [index + 1], { actions: [{ title: text("Undo"), command: "undo" }] }));
  }

  function restore() {
    if (!undo || !file || undo.key !== file.key || segments.length >= MAX_SEGMENTS) return;
    const segment = segments.some((s) => s.id === undo!.segment.id) ? { ...undo.segment, id: nextId(segments) } : undo.segment;
    const list = [...segments];
    list.splice(Math.min(undo.index, list.length), 0, segment);
    undo = null;
    edit(list);
  }

  /** Double-click on a row: play from its start; while the chain runs, it continues from there. */
  async function seekTo(id: number) {
    await ready;
    const segment = segments.find((s) => s.id === id);
    if (!segment) return;
    if (on && segment.enabled) return begin(segment);
    const now = await player.refresh();
    if (!here(now) || !now.can.seek) return;
    await player.seek(segment.a, { ifCurrent: now }).catch((error: PluginError) => {
      if (error.code !== "stale") log("seek", error);
    });
  }

  const duration = () => (here() ? player.state.duration : null);

  function editTime(id: number, which: string, typed: string) {
    const seconds = parseTime(typed);
    if (seconds === null) return say(osd.show("Type a time like 1:15.5"));
    const next = setEnd(segments, id, which === "b" ? "b" : "a", seconds, duration());
    if (next) edit(next);
  }

  function editRepeat(id: number, typed: string) {
    const n = Number(typed.trim().replace(/^[×x]/i, ""));
    if (!Number.isFinite(n) || n < 1) return say(osd.show("Type how many times the segment plays, 1 to 99"));
    edit(segments.map((s) => (s.id === id ? { ...s, repeat: clampRepeat(n) } : s)));
  }

  // ------------------------------------------------------------------ commands (the palette and the tab's menu; no default keys)
  const toggle = plugin.commands.add({ id: "toggle", title: "Play Segments", category: "Loop Chain", home: "tab", checked: () => on, run: () => setOn(!on, true) });
  const repeatAll = plugin.commands.add({
    id: "repeat-all",
    title: "Repeat All",
    category: "Loop Chain",
    home: "tab",
    checked: () => settings.value.repeatAll,
    run: () => setRepeatAll(!settings.value.repeatAll, true),
  });
  const markCommand = plugin.commands.add({ id: "mark", title: "Mark Segment Start or End", category: "Loop Chain", home: "tab", run: () => mark() });
  plugin.commands.add({ id: "undo", title: "Undo Delete Segment", category: "Loop Chain", home: "tab", enabled: () => !!undo && undo.key === file?.key, run: () => restore() });

  // ------------------------------------------------------------------ the tab
  const panel = plugin.panels.mount("sidebar", "ui/tab.slint", { title: "Loops" });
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
    if (showing !== live) queueMicrotask(() => follow(panel.state));
    const state = player.state;
    const ours = here(state);
    const length = ours && state.duration && state.duration > 0 ? state.duration : 0;
    const position = showing && ours ? state.position : null;
    const shown = on && ours ? playing(segments, chain, position) : null;
    return {
      on,
      repeatAll: settings.value.repeatAll,
      rows: ours
        ? segments.map((s, i) => ({ id: s.id, number: i + 1, a: clock(s.a), b: clock(s.b), repeat: s.repeat, enabled: s.enabled, playing: s.id === shown }))
        : [],
      bars: length > 0 ? segments.map((s) => ({ id: s.id, a: s.a / length, b: s.b / length, enabled: s.enabled, playing: s.id === shown })) : [],
      head: position !== null && length > 0 ? Math.min(1, Math.max(0, position / length)) : -1,
      duration: length,
      marking: !!pending && pending.sourceId === state.sourceId,
      canMark: ours,
      noEnabled: on && ours && !enabled(segments).length,
      markKey: plugin.commands.keys("mark")[0] ?? "",
    };
  });

  /** The tab came on screen or went: the position is followed only while it shows. */
  function follow(state: PanelState | null) {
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
  // Not `panel.onChange`: a listener of the panel would keep the plugin running. The layout event starts it from
  // standby and keeps nothing running.
  player.on("layout.changed", () => follow(panel.state));
  void panel.ready.then(
    () => follow(panel.state),
    (error: unknown) => log("the tab did not mount", error),
  );

  const on_ = <T extends unknown[]>(name: string, run: (...args: T) => unknown) => panel.on(name, run as (...args: unknown[]) => unknown);
  on_("setOn", (value: boolean) => setOn(value === true, false));
  on_("setRepeatAll", (value: boolean) => setRepeatAll(value === true, false));
  on_("mark", () => mark());
  on_("seekTo", (id: number) => seekTo(Number(id)));
  on_("setEnabled", (id: number, value: boolean) => edit(segments.map((s) => (s.id === Number(id) ? { ...s, enabled: value === true } : s))));
  on_("remove", (id: number) => remove(Number(id)));
  on_("move", (id: number, to: number) => edit(move(segments, Number(id), Number(to))));
  on_("editTime", (id: number, which: string, typed: string) => editTime(Number(id), String(which), String(typed)));
  on_("editRepeat", (id: number, typed: string) => editRepeat(Number(id), String(typed)));
  on_("edgeMoved", (id: number, which: string, fraction: number) => {
    const length = duration();
    if (!length || !Number.isFinite(Number(fraction))) return;
    const next = setEnd(segments, Number(id), which === "b" ? "b" : "a", Number(fraction) * length, length);
    if (next) edit(next);
  });
  on_("contextMenu", (x: number, y: number) =>
    panel.showMenu([toggle, repeatAll, null, markCommand] as (Command | null)[], { x: Number(x), y: Number(y) }).catch((error: unknown) => log("menu", error)),
  );
  on_("focusChanged", (focused: boolean) => panel.setInteraction({ focused: focused === true }));
  on_("dragging", (dragging: boolean) => panel.setInteraction({ dragging: dragging === true }));
}
