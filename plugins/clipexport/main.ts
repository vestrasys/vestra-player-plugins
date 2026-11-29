import { access, constants, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandOptions, ExportCheck, ExportPart, ImageRef, Panel, PanelState, Plugin, PlayerState, Scrub, StateStream, Text } from "@vestra-player/sdk";
import {
  abRange, animatedOf, animatedOutput, AUDIO_RATES, codecArgs, crfOf, defaultRange, effectiveMethod, estimate, exportEncoding, fastContainer, HEIGHTS, keyframeArgs, LAST_SECONDS, lastRange, lastSeconds,
  METHODS, methodOf, NO_TIMELINE, OUTPUTS, parseCodec, parseKeyframes, PRESET_ENCODE, presetOf, PRESETS, RATES, snapStart, SPEEDS, timeline, timelineWindow,
} from "./clip.ts";
import type { Animated, Encode, Method, Output } from "./clip.ts";
import { ANIMATED, encoderProbe, extensionOf, MAX_ANIMATED_SECONDS } from "./animated.ts";
import { AGAIN_MS, blockingNote, Collection, copyNote, exportParts, lengthClock, listKey, partStates, partTicks, rangeIn, retryDelay, targetNote, totalLength, UNDO_MS } from "./collection.ts";
import type { FileKey, Part } from "./collection.ts";
import { finisher, inflightStore, sweepWork } from "./finish.ts";
import {
  analyse, audioStreamArgs, audioStreamCount, averageOf, bandAt, bandsPath, COUNTS, curveOf, curvePath, curveScale, HighlightStore, LINE_RANGE, levelAt, lineY, listOf, nextAfter, pick, rangesAbove, RATE, scanLoudness, scanSounds, short, shortTerm, stepFrom, thumbName, timeAt,
  total as lengthText,
} from "./highlights.ts";
import type { Candidate, HighlightScan } from "./highlights.ts";
import { capturer } from "./form.ts";
import { checkFailed, DownloadError, MODEL_MB, SoundModel } from "./soundmodel.ts";
import { loudStrength, ranked, strengthOf } from "./sounds.ts";
import type { Tag } from "./sounds.ts";
import { ModelError, startTagger } from "./tagger.ts";
import type { Tagger } from "./tagger.ts";
import { anyTransition, capOf, CUT, DIRECTIONS, FIRST_DURATION, junctionTicks, KINDS, mergeEncode, PRESET_DURATIONS, sourceBitrate, timing, typedDuration } from "./transitions.ts";
import type { Direction, Kind, Plan, Transition } from "./transitions.ts";
import { audioChoices, clippable, clock, Failure, isLocal, message, notClippable, parseRange, parseTime, problemOf, REASON, tabMode, withExtension } from "./model.ts";
import type { Problem, Reason, Spec } from "./model.ts";
import { COLLECTION_TEMPLATE, DEFAULT_TEMPLATE, insertVariable, normalTemplate, renderName } from "./names.ts";
import { makeThumb, PART_THUMB, Results, scaleThumb, sizeOf } from "./results.ts";
import type { Saved } from "./results.ts";
import { hostSupport, rangeMarker, showDone } from "./seams.ts";
import type { HostSupport, OsdAction } from "./seams.ts";
import { openSettings, PAGES } from "./settings.ts";
import type { Page } from "./settings.ts";
import { Tasks, terminal, timeLeft } from "./tasks.ts";
import type { Task } from "./tasks.ts";

/**
 * An OSD line is at most 200 characters as shown: a path argument leaves room
 * for the words of the template (in any language) and falls back to the file
 * name when long; other arguments are cut.
 */
const ROOM = 160;
const fit = (path: string) => (path.length <= ROOM ? path : basename(path).slice(0, ROOM));
const cut = (text: string) => text.slice(0, ROOM);

/** A status line of the tab, as data; ui/parts.slint `Words.status` puts it into words. */
type Status = Problem<string> & { kind: string; name: string };
const status = (kind = "", fields: Partial<Status> = {}): Status => ({ kind, reason: "", raw: "", name: "", ...fields });
const errorStatus = (error: unknown): Status => status("error", problemOf(error));

/** The titles of the commands, by id. Export Clip… is the menu item (Video ▸); the rest are in the command palette. */
const TITLE = {
  "clip.open": "Export Clip…",
  "clip.panel": "Clip Export Tab",
  "clip.export": "Export Clip Range",
  "clip.start": "Set Clip Start",
  "clip.end": "Set Clip End",
  "clip.tasks": "Export Tasks…",
  "clip.settings": "Clip Export Settings…",
  "clip.folder": "Clip Folder…",
  "clip.openFolder": "Open Clip Folder",
  "clip.revealLast": "Show Last Clip in Folder",
  "clip.collectionAdd": "Add Range to Collection",
  "clip.collection": "Show Collection",
  "clip.collectionExport": "Export Collection",
  "clip.collectionClear": "Clear Collection",
  "clip.collectionUndo": "Undo Clear Collection",
  "clip.collectionRemove": "Remove from Collection",
  "clip.collectionUndoApply": "Undo Apply to All",
  "clip.collectionAddAgain": "Add Range Again",
  "clip.highlights": "Find Highlights",
  "clip.highlightAdd": "Add Highlight to Collection",
  "clip.highlightDismiss": "Dismiss Highlight",
  "clip.highlightsShow": "Show Highlights",
} as const;
type CommandId = keyof typeof TITLE;

/** What stops a merged export, said on screen when a key asked for it (the tab says the same with `Words.blocking`). */
const BLOCKING = {
  missing: "Part {} is missing: locate it or remove it",
  changed: "Part {} has changed: locate it or remove it",
  unknown: "The player forgot part {}'s file: remove the part and add its range again",
  noVideo: "Part {} has no video: remove it",
  range: "Part {} is outside its file: remove it",
} as const;

/**
 * A refusal of `plugin.media.sources` or of a check as one of the plugin's
 * reasons; `unsupported` means what the call was about (a stream to add, a
 * file the player cannot read).
 */
function sourceError(error: unknown, unsupported: Reason = "addLocal") {
  const code = (error as { code?: string }).code;
  const reason: Partial<Record<string, Reason>> = {
    unsupported, stale: "changed", busy: "busy", limit: "tooManyFiles", unavailable: "unavailable", "builtin-only": "notAllowed",
    "source-missing": "partMissing", "source-changed": "partChanged", missing: "partUnknown",
  };
  const known = code ? reason[code] : undefined;
  if (known) return new Failure(known);
  return error;
}

/** What a field typed in the tab holds (the tab owns the text while it shows; the plugin keeps a copy). */
interface Form {
  start: string;
  end: string;
  /** The range the plugin itself last filled in (Export Clip…, Last N s): a range still equal to it was not typed by the user. */
  autoStart: string;
  autoEnd: string;
  audioIndex: number;
  processed: boolean;
  burn: boolean;
  /** The source the marks were set on (`PlayerState.sourceId`); 0 before any. */
  sourceId: number;
}

export interface Options {
  /** Pretend the player offers less than it does (tests of the tab's views; seams.ts). */
  support: Partial<HostSupport>;
  /** The free space beside a file, in bytes (tests; the system's otherwise). */
  freeSpace: (folder: string) => Promise<number>;
  /** The sound model's files (tests: another folder, a fake download). */
  soundModel: SoundModel;
  /** Start the sound model (tests: a fake one; the model's thread otherwise). */
  tagger: (wasm: Uint8Array, model: Uint8Array, signal: AbortSignal) => Promise<Tagger>;
}

/** The frame rate a clip's intermediate MP4 is planned with (the animated presets' ceiling); the image has its own (animated.ts). */
const ANIMATED_FPS = 30;

/** Megabytes as a number for the tab ("8.1", "71"); the tab adds the unit in the user's language. "" when unknown. */
const mb = (bytes: number) => (bytes <= 0 ? "" : bytes < 10e6 ? (bytes / 1e6).toFixed(1) : String(Math.round(bytes / 1e6)));
const minutesSince = (time: number) => Math.max(0, Math.floor((Date.now() - time) / 60_000));
const elapsed = (from: number | undefined) => {
  const seconds = from ? Math.max(0, Math.floor((Date.now() - from) / 1000)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * The tab counts as on screen while it is, and while it is the front tab of a fullscreen sidebar collapsed at the
 * edge (`reason: "fullscreen"`), which the pointer pops out. The player announces no pop-out: `layout.changed`
 * compares a collapsed fullscreen column as shown. A position read while the sidebar was collapsed would otherwise
 * never learn that the tab came on screen (the tab then said "Nothing to export").
 */
const followed = (state: PanelState | null) =>
  !!state && (state.effective || (state.active && state.preferred && state.reason === "fullscreen"));

/**
 * Clip Export: one sidebar tab with Clip, Results and Settings pages. Fast
 * (stream copy) and Precise (re-encoded MP4) exports of a range of the local
 * video playing, Last N s, the running tasks and the finished clips. Every
 * text is English source text (locales/ has the translations); the tab gets
 * data and says it in its Slint files.
 */
export default async function activate(plugin: Plugin, options: Partial<Options> = {}) {
  await plugin.player.read(); // the player's state and timeline, read once
  const { player, osd } = plugin;
  const { text } = plugin.i18n;
  const support = hostSupport(plugin, options.support);
  const { settings, save: store } = openSettings(plugin);
  const results = new Results(plugin);
  let thumbFolder: string | null = null;
  try {
    thumbFolder = join(plugin.dataDirectory, "thumbs");
  } catch {
    // no data directory: rows show their icon only
  }
  /**
   * `picker`: the part whose junction's picker is open ("" closed); `pickerSerial`: counts the opens (the tab shows the
   * popup on a new one, so the popup only ever shows a picker the plugin opened); `switched`: a transition picked in
   * Fast switched the method to Precise (the footer says so until the user picks a method); `listFocus`: counts
   * Show Collection (the tab focuses the list and scrolls it into view); `reveal`: a part to bring into view, the list's
   * row `row` (the tab scrolls to it when `serial` changes: an add from the tab or a key, a click on Added).
   */
  const ui = {
    clipBusy: false, clipStatus: status(), resultsStatus: status(), adding: false, collectionBusy: false, picker: "", pickerSerial: 0, switched: false, listFocus: 0,
    reveal: { serial: 0, row: -1 },
  };
  const collection = new Collection(plugin);
  let partFolder: string | null = null;
  try {
    partFolder = join(plugin.dataDirectory, "parts");
  } catch {
    // no data directory: parts show their icon only
  }
  const form: Form = { start: "", end: "", autoStart: "", autoEnd: "", audioIndex: 1, processed: false, burn: false, sourceId: 0 };
  /** Finished clips since the Results page was last on screen: the badge on its sub-tab. */
  let unseen = 0;
  // Headless hosts refuse the display; that never fails the action itself.
  const shown = (showing: Promise<void>) => void showing.catch(() => {});
  /** A reason on its own, or the player's or system's own message as it is. */
  function sayProblem({ reason, raw }: Problem) {
    if (reason) return shown(osd.show(REASON[reason]));
    // i18n-ignore: the player's or system's own message
    shown(osd.show(raw.slice(0, 200)));
  }
  /** "Export failed: …" with the reason, or the player's or system's own message. */
  const sayFailed = ({ reason, raw }: Problem) => shown(osd.show("Export failed: {}", [reason ? text(REASON[reason]) : cut(raw)]));
  // A failure while reporting a finished task goes to the log (it would otherwise be lost: no message, no result row).
  const tasks = new Tasks(plugin, (task) => void finished(task).catch((error) => console.error(`[clipexport] finishing task ${task.id}: ${message(error)}`)));
  // A merged export with transitions: the player's merge goes into the work folder, the plugin's ffmpeg writes the file.
  let workFolder: string | null = null;
  try {
    workFolder = join(plugin.dataDirectory, "work");
  } catch {
    // no data directory: merged exports join with cuts
  }
  // Half files beside the user's videos are recorded while they are written; what a crash left goes now, before any task runs.
  const inflight = inflightStore(plugin);
  const swept = workFolder ? sweepWork(workFolder, inflight).catch((error) => console.error(`[clipexport] work folder: ${message(error)}`)) : Promise.resolve();
  const exporter = capturer(plugin, tasks, workFolder ? finisher(plugin, workFolder, { inflight, ...(options.freeSpace ? { freeSpace: options.freeSpace } : {}) }) : undefined);
  const marker = rangeMarker(plugin, text("Clip"), text("Highlights"));
  /** The encoder of an animated image in the player's ffmpeg (asked once). */
  const findEncoder = encoderProbe(plugin);
  let sequence = 0;
  const nextNumber = () => ++sequence;

  // ---------------------------------------------------------------- results
  const thumbs = new Map<string, ImageRef>();
  const thumbOf = (item: Saved) => {
    if (!item.thumb || !thumbFolder) return null;
    let ref = thumbs.get(item.id);
    if (!ref) thumbs.set(item.id, (ref = plugin.ui.image(join(thumbFolder, item.thumb), { maxSide: 128 })));
    return ref;
  };
  const dropThumb = (item: Saved) => {
    thumbs.delete(item.id);
    if (item.thumb && thumbFolder) void rm(join(thumbFolder, item.thumb), { force: true });
  };
  async function thumbnail(item: Saved) {
    const name = await makeThumb(plugin, thumbFolder, item);
    if (!name || !results.find(item.id)) return;
    results.update(item, { thumb: name });
    // Past ffmpeg's await: the row's picture changed outside SDK-invoked code.
    plugin.update();
  }
  void results.check().then((changed) => changed && plugin.update());

  /** A task reached its end: a finished one becomes a result (kept across restarts); report it on screen and in the tab. */
  async function finished(task: Task) {
    // A clip reports on the Clip page's status line; a merged export on screen only (a part's file that went or changed shows on its row).
    const setStatus = (next: Status) => void (task.parts || (ui.clipStatus = next));
    if (task.parts && task.status === "failed") void recheck();
    if (task.status === "completed") {
      const path = task.output ?? task.destination;
      const actual = task.actual ?? { start: task.spec.start, end: task.spec.end };
      if (task.spec.method !== "fast" && task.started && task.ended && actual.end > actual.start)
        settings.preciseSpeed = Math.max(0.01, (task.ended - task.started) / 1000 / (actual.end - actual.start));
      store();
      // R2: the row states the range the file holds (a Fast cut's keyframe start).
      const { saved, dropped } = results.add({
        path, method: task.spec.method, bytes: await sizeOf(path), start: actual.start, end: actual.end, finished: task.ended ?? Date.now(), thumb: "",
      });
      dropped.forEach(dropThumb);
      // The Results sub-tab counts what finished while it was not in front (its badge).
      if (!(tabShown() && settings.page === "results")) unseen++;
      // R5: the buttons run commands that act on the newest result, which this now is.
      const actions: OsdAction[] = [
        { title: text("Show in Folder"), command: "clip.revealLast" },
        { title: text("Show in Tab"), command: "clip.tasks" },
      ];
      showDone(plugin, [fit(path)], actions);
      setStatus(status("exported", { name: basename(path) }));
      await tasks.forget(task);
      plugin.update();
      void thumbnail(saved);
    } else if (task.status === "failed") {
      const problem = task.error ?? { reason: "", raw: "" };
      sayFailed(problem);
      setStatus(status("clip-failed", problem));
    }
  }

  /** The Results rows: tasks still running, queued, failed or cancelled first (newest first), then the finished clips. */
  function resultRows() {
    const taskRows = tasks.list
      .filter((task) => task.status !== "completed")
      .reverse()
      .map((task) => {
        const { spec } = task;
        const { reason, raw } = task.error ?? { reason: "", raw: "" };
        const share = task.progress && task.progress.total > 0 ? task.progress.done / task.progress.total : null;
        return {
          id: `t${task.id}`,
          name: basename(task.destination),
          state: task.status,
          reason,
          raw,
          method: spec.method,
          size: "",
          // A number for the tab (its words add "s").
          badge: (spec.end - spec.start).toFixed(1),
          ago: -1,
          percent: share === null ? -1 : Math.round(share * 100),
          left: timeLeft(task),
          elapsed: elapsed(task.started),
          range: `${clock(spec.start)}–${clock(spec.end)}`,
          thumb: null,
          cancellable: !terminal(task),
          retryable: terminal(task),
          openable: false,
          revealable: false,
        };
      });
    const savedRows = results.list.map((item) => {
      const gone = results.gone.has(item.id);
      return {
        id: item.id,
        name: basename(item.path),
        state: gone ? "gone" : "completed",
        reason: "",
        raw: "",
        method: item.method,
        size: mb(item.bytes),
        badge: (item.end - item.start).toFixed(1),
        ago: minutesSince(item.finished),
        percent: -1,
        left: -1,
        elapsed: "",
        range: `${clock(item.start)}–${clock(item.end)}`,
        thumb: thumbOf(item),
        cancellable: false,
        retryable: false,
        openable: !gone,
        revealable: !gone,
      };
    });
    return [...taskRows, ...savedRows];
  }

  /** The progress card at the top of the Clip page: the running task and how many wait. */
  function card() {
    const task = tasks.running();
    if (!task) return { shown: false, id: "", name: "", method: "", preset: "", percent: -1, left: -1, elapsed: "", queued: 0, part: 0, parts: 0, transition: 0, transitions: 0, ticks: "" };
    const share = task.progress && task.progress.total > 0 ? task.progress.done / task.progress.total : null;
    const { spec } = task;
    return {
      // A merged export: which part is being written, and thin ticks at the joins.
      part: task.progress?.part ?? 0,
      parts: task.parts?.length ?? 0,
      // The plugin's step: which transition ffmpeg has reached.
      transition: task.progress?.transition ?? 0,
      transitions: task.progress?.transitions ?? 0,
      // The junctions where the output has them: with transitions, the overlaps already taken off.
      ticks: task.finish ? junctionTicks(task.finish.plan as Plan) : task.parts ? partTicks(task.parts.map((part) => part.end - part.start)) : "",
      shown: true,
      id: task.id,
      name: basename(task.destination),
      // GIF and WebP name their Output; Precise adds its quality.
      method: animatedOf(spec.encode) ?? spec.method,
      preset: spec.method === "fast" || animatedOf(spec.encode) ? "" : spec.encode ? presetOf(spec.encode) : "high",
      percent: share === null ? -1 : Math.round(share * 100),
      left: timeLeft(task),
      elapsed: elapsed(task.started),
      queued: tasks.queued(),
    };
  }

  // ---------------------------------------------------------------- folders
  /** The playing file's folder when "Save to the media folder" is on and the source is local; the clip folder otherwise. */
  const shownFolder = (source: string | null) => (settings.besideMedia && isLocal(source) ? dirname(source) : settings.folder);
  /** The folder clips go to now: falls back to the clip folder when the media folder cannot be written. */
  async function targetFolder(source: string | null) {
    const beside = settings.besideMedia && isLocal(source) ? dirname(source) : null;
    if (beside && (await access(beside, constants.W_OK).then(() => true, () => false))) return beside;
    await mkdir(settings.folder, { recursive: true }).catch(() => {
      throw new Failure("folderUnavailable");
    });
    return settings.folder;
  }
  type Flag = "besideMedia" | "advancedOpen";
  const setFlag = (field: Flag, value: boolean) => {
    if (settings[field] === value) return;
    settings[field] = value;
    store();
  };
  async function chooseFolder() {
    const chosen = await plugin.dialogs.openDirectory({ title: "Choose Clip Folder" });
    if (!chosen) return;
    if (!(await stat(chosen).catch(() => null))?.isDirectory()) return shown(osd.show("Please choose an existing folder."));
    settings.folder = chosen;
    store();
    shown(osd.show("Clip folder: {}", [fit(chosen)]));
  }
  /** The folder clips go to now, created when missing, opened in the file manager. */
  const openFolder = async () => {
    // Read now: the key and the palette run it while the tab (and its stream) may be hidden.
    const folder = await targetFolder((await player.refresh()).source);
    await plugin.system.openPath(folder).catch(() => {
      throw new Failure("cannotOpen");
    });
  };

  // ---------------------------------------------------------------- clip
  /** What the tab knows of the source for a Fast cut: keyframes around the range, the video codec (ffprobe). */
  const probe = { source: "", from: 0, to: 0, keyframes: [] as number[], video: null as string | null, offset: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined, abort: null as AbortController | null };
  plugin.onDispose(() => {
    clearTimeout(probe.timer);
    probe.abort?.abort();
  });
  const method = (): Method => effectiveMethod(methodOf(settings.method), support.fastCut);
  /** The range typed in the tab, or the reason it is none. */
  function typedRange(): { start: number; end: number } | { error: "time" | "endBeforeStart"; field: "start" | "end" } {
    const start = parseTime(form.start);
    const end = parseTime(form.end);
    if (start === null) return { error: "time", field: "start" };
    if (end === null) return { error: "time", field: "end" };
    if (end <= start) return { error: "endBeforeStart", field: "end" };
    return { start, end };
  }
  /** The audio track's codec (`AudioTrack.codec`), for the Fast container. */
  const audioCodec = (state: PlayerState) => {
    const value = audioChoices(state, text).values[form.audioIndex] ?? "none";
    if (value === "none") return null;
    const track = value === "selected" ? state.audioTracks?.find((t) => t.selected) : state.audioTracks?.find((t) => String(t.id) === value);
    return (track as { codec?: string } | undefined)?.codec ?? null;
  };
  /** Ask ffprobe for the keyframes around the range 200 ms after the typing stops (Fast only; no decoding). */
  function probeSoon() {
    clearTimeout(probe.timer);
    if (method() !== "fast") return;
    probe.timer = setTimeout(() => void probeNow(), 200);
    probe.timer.unref?.();
  }
  async function probeNow() {
    const state = player.state;
    const range = typedRange();
    if (!clippable(state) || "error" in range) return;
    const source = state.source!;
    const window = timelineWindow(range.start, range.end, state.duration);
    // Ten seconds more before the start: the keyframe a cut starts on can be that far back.
    const from = Math.max(0, window.from - 10);
    if (probe.source === source && probe.from <= from && probe.to >= window.to) return;
    probe.abort?.abort();
    const abort = (probe.abort = new AbortController());
    try {
      if (!(await plugin.tools.available("ffprobe"))) return;
      if (probe.source !== source) {
        Object.assign(probe, { video: null, offset: 0 });
        const codec = await plugin.tools.run("ffprobe", codecArgs(source), { timeoutMs: 5000, maxOutput: 4096, signal: abort.signal });
        Object.assign(probe, parseCodec(Buffer.from(codec.stdout).toString("utf8")));
      }
      // ffprobe reads container timestamps: the window moves by the file's start time, the keyframes come back by it.
      const result = await plugin.tools.run("ffprobe", keyframeArgs(source, from + probe.offset, window.to + probe.offset), { timeoutMs: 10_000, maxOutput: 4 << 20, signal: abort.signal });
      Object.assign(probe, { source, from, to: window.to, keyframes: parseKeyframes(Buffer.from(result.stdout).toString("utf8"), probe.offset) });
      // Past ffprobe's await: the note and the small timeline changed outside SDK-invoked code.
      plugin.update();
    } catch (error) {
      if (!abort.signal.aborted) console.error(`[clipexport] keyframes: ${message(error)}`);
    }
  }
  /** The Clip page's derived values: field errors, the note, the small timeline, the estimate, the file name. */
  function clipView(state: PlayerState) {
    const range = typedRange();
    const chosen = method();
    const empty = { error: "", field: "", note: { method: chosen, start: "", end: "", early: "", snapped: false, container: "" }, timeline: NO_TIMELINE, estimate: { length: "", size: "", timelow: 0, timehigh: 0 }, name: "", span: null as { start: number; end: number } | null };
    // Nothing typed yet: no complaint, the fields show their placeholders.
    if (!clippable(state) || (!form.start.trim() && !form.end.trim())) return empty;
    if ("error" in range) return { ...empty, error: range.error, field: range.field };
    const sameSource = probe.source === state.source;
    const keyframes = sameSource ? probe.keyframes : [];
    const snapped = chosen === "fast" ? snapStart(keyframes, range.start) : null;
    const start = snapped ?? range.start;
    const container = chosen === "fast" ? fastContainer(sameSource ? probe.video : null, audioCodec(state)) : "mp4";
    const length = range.end - start;
    const fileBytes = isLocal(state.source) ? fileSize(state.source) : null;
    const guess = estimate({ method: chosen, length, fileBytes, duration: state.duration, encode: outputEncode(), secondsPerSecond: settings.preciseSpeed, height: null });
    const sizeText = guess.sizehigh <= 0 ? "" : guess.sizelow === guess.sizehigh ? `${guess.sizelow}` : `${Math.round(guess.sizelow)}–${Math.round(guess.sizehigh)}`;
    const extension = container === "mkv" ? ".mkv" : extensionOf(animatedNow());
    return {
      error: "",
      field: "",
      note: { method: chosen, start: clock(start), end: clock(range.end), early: snapped !== null && range.start - snapped >= 0.0005 ? (range.start - snapped).toFixed(1) : "", snapped: snapped !== null, container },
      timeline: timeline(range, { start, end: range.end }, chosen === "fast" ? keyframes : [], state.position, state.duration, snapped),
      estimate: { length: length.toFixed(1), size: sizeText, timelow: guess.timelow, timehigh: guess.timehigh },
      name: `${renderName(settings.template, { source: state.source, start, end: range.end, now: new Date(), n: sequence + 1 })}${extension}`,
      // What the file will hold: a Fast cut from its keyframe.
      span: { start, end: range.end },
    };
  }
  /** The playing file's size (the estimates), read once per source. */
  const sizes = new Map<string, number | null>();
  function fileSize(path: string) {
    if (!sizes.has(path)) {
      sizes.set(path, null);
      void stat(path).then(
        (info) => {
          sizes.set(path, info.size);
          plugin.update();
        },
        () => {},
      );
    }
    return sizes.get(path) ?? null;
  }

  /** Export a range: into the clip folder, or (`ask`) where the user picks. */
  async function exportRange(range: { start: number; end: number }, ask: boolean) {
    const seen = await player.refresh();
    if (!clippable(seen)) throw new Failure(notClippable(seen));
    const chosen = method();
    const precise = chosen === "precise";
    const animated = animatedNow();
    // An animated image: checked before the save dialog (its length, the encoder), written by the plugin's step.
    const plan = animated ? await animatedPlan(animated, [range.end - range.start], [CUT], ANIMATED_FPS, range.end - range.start) : undefined;
    const spec: Spec = {
      start: range.start, end: range.end,
      processed: precise && form.processed, subtitles: precise && form.processed && form.burn,
      // An animated image has no sound: the clip is read without it.
      track: animated ? "none" : (audioChoices(seen, text).values[form.audioIndex] ?? "none"),
      method: chosen,
      // R6: the tab's encoder settings.
      encode: precise && support.encodeOptions ? { ...outputEncode() } : undefined,
    };
    const snapped = chosen === "fast" && probe.source === seen.source ? snapStart(probe.keyframes, range.start) : null;
    const container = chosen === "fast" ? fastContainer(probe.source === seen.source ? probe.video : null, audioCodec(seen)) : "mp4";
    const extension = container === "mkv" ? ".mkv" : extensionOf(animated);
    const name = `${renderName(settings.template, { source: seen.source, start: snapped ?? range.start, end: range.end, now: new Date(), n: nextNumber() })}${extension}`;
    let destination: string;
    if (ask) {
      const picked = await plugin.dialogs.saveFile({ title: "Export Clip", fileName: name });
      if (!picked) return void (ui.clipStatus = status("no-destination"));
      // The container follows the format (LosslessCut's rule): Precise writes MP4 whatever the typed extension said.
      destination = withExtension(picked, extension);
    } else destination = join(await targetFolder(seen.source), name);
    // What a crash left in the work folder is gone first.
    if (plan) await swept;
    await exporter.start(spec, seen, destination, undefined, plan);
    ui.clipStatus = status("clip-started");
  }
  /** The fields hold a range the user chose: not empty and not what the plugin last filled in. */
  const typedByUser = () =>
    !!(form.start.trim() || form.end.trim()) && !(form.start === form.autoStart && form.end === form.autoEnd);
  /** Export the typed range; `say`: a failure also goes on screen (a key, not the tab's button). */
  async function exportClip(start: string, end: string, ask: boolean, say = false) {
    if (ui.clipBusy) return;
    ui.clipBusy = true; // exclusion before the first await
    try {
      Object.assign(form, { start, end, sourceId: player.state.sourceId });
      await exportRange(parseRange(start, end), ask);
    } catch (error) {
      ui.clipStatus = errorStatus(error);
      if (say) sayFailed(problemOf(error));
    } finally {
      ui.clipBusy = false;
    }
  }
  /** "Last N s" (Ctrl+Shift+R): the seconds before the position, into the clip folder, with the tab's method. */
  async function exportLast() {
    if (ui.clipBusy) return;
    ui.clipBusy = true;
    try {
      const seen = await player.refresh();
      if (marksFor(seen)) panel.set({ clipStart: form.start, clipEnd: form.end });
      if (!clippable(seen)) throw new Failure(notClippable(seen));
      const range = lastRange(seen.position, settings.lastSeconds);
      // A range the user typed (or set with Now or A-B) stays; empty or filled in by the plugin, it shows what was exported.
      if (!typedByUser()) setRange(range, true);
      await exportRange(range, false);
      if (ui.clipStatus.kind === "clip-started") shown(osd.show("Exporting the last {} seconds", [settings.lastSeconds]));
    } catch (error) {
      ui.clipStatus = errorStatus(error);
      sayFailed(problemOf(error));
    } finally {
      ui.clipBusy = false;
    }
  }
  /**
   * Put a range into the tab's fields: the user's own (Now, A-B), or one the
   * plugin fills in (`automatic`: Export Clip… on an untouched range, Last N s),
   * which a later automatic fill may replace.
   */
  function setRange(range: { start?: number; end?: number }, automatic = false) {
    // The range is the source's playing now: a half of another file's range never stays beside it.
    marksFor(player.state);
    if (range.start !== undefined) form.start = clock(range.start);
    if (range.end !== undefined) form.end = clock(range.end);
    if (automatic) Object.assign(form, { autoStart: form.start, autoEnd: form.end });
    panel.set({ clipStart: form.start, clipEnd: form.end });
    rememberForm();
    probeSoon();
    // The selected suggestion is the Range: Now, Set Clip Start / End and the like move its edges.
    if (!automatic) followRange();
  }
  /**
   * Start and End belong to the file they were set on, as LosslessCut keeps
   * cut points per file (design §2: each file is marked on its own): another
   * source starts with none, the fields show their placeholders until the user
   * sets marks. True when marks of another source were cleared.
   */
  function marksFor(state: PlayerState) {
    if (form.sourceId === state.sourceId) return false;
    const stale = !!(form.start || form.end);
    Object.assign(form, { start: "", end: "", autoStart: "", autoEnd: "", sourceId: state.sourceId });
    if (stale) rememberForm();
    return stale;
  }
  const setOutput = (next: Output) => {
    if (!OUTPUTS.includes(next) || settings.method === next) return;
    const before = JSON.stringify(outputEncode());
    settings.method = next;
    store();
    probeSoon();
    // The check's re-encode follows the Output: the image's intermediate for GIF and WebP, the Quality's MP4 otherwise.
    if (live && JSON.stringify(outputEncode()) !== before) void recheck();
  };
  /** The animated image the Output writes now (GIF or WebP); null for Fast and Precise, and without the player's encoder settings. */
  const animatedNow = (): Animated | null => (support.encodeOptions ? animatedOutput(settings.method) : null);
  /**
   * What a re-encode writes (the clip, the check and a merged export): the
   * image's fixed intermediate for GIF and WebP, else the Quality's MP4 (also
   * when Fast falls back to Precise for parts it cannot copy: an MP4, never a
   * silent GIF).
   */
  const outputEncode = (): Encode => {
    const animated = animatedNow();
    return animated ? { ...PRESET_ENCODE[animated] } : settings.encode;
  };
  /**
   * The Output the tab shows: Precise for Fast while the player cannot copy
   * streams, and for GIF and WebP without its encoder settings (what an
   * export then writes).
   */
  const outputNow = (): Output => (methodOf(settings.method) !== method() || (animatedOutput(settings.method) && !animatedNow()) ? "precise" : settings.method);
  /**
   * What the plugin's step needs for an animated image, checked before
   * anything starts: the written length (at most a minute, animated.ts), the
   * work folder, and an encoder in the player's ffmpeg.
   */
  async function animatedPlan(format: Animated, lengths: number[], transitions: Transition[], fps: number, written: number): Promise<Plan> {
    if (written > MAX_ANIMATED_SECONDS + 0.0005) throw new Failure("animatedTooLong");
    if (!workFolder) throw new Failure("animatedFailed");
    const encoder = await findEncoder(format);
    return { output: format, encoder, transitions, lengths, fps, audio: false, encode: { ...PRESET_ENCODE[format] }, merge: { ...PRESET_ENCODE[format] } };
  }
  const setEncode = (next: Encode) => {
    settings.encode = next;
    store();
    // The check's re-encode size follows the resolution and frame-rate ceilings.
    if (live) void recheck();
  };

  // ---------------------------------------------------------------- collection
  /** The last check of the list (`media.exportCheck`), and the list it answered for. */
  let check: ExportCheck | null = null;
  let checkKey = "";
  /** The check running now (one at a time), whether the list changed meanwhile, and the last check's refusal. */
  let flight: Promise<void> | null = null;
  let checkAgain = false;
  let checkError: unknown = null;
  /** `busy` answers in a row; the automatic retry backs off and stops after five (`retryDelay`). */
  let busyTries = 0;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  /** The row selected in the list (Delete removes it); cleared when another page shows. */
  let selected: string | null = null;
  /** The parts a Clear took away, while Undo can bring them back. */
  let undo: { parts: Part[]; timer: ReturnType<typeof setTimeout> } | null = null;
  /** The tokens and thumbnails nothing uses were tidied this session (once, when the tab first shows). */
  let tidied = false;
  plugin.onDispose(() => {
    clearTimeout(checkTimer);
    if (undo) clearTimeout(undo.timer);
  });
  /**
   * One queue for everything that gets or lets go of a token: `remember` with
   * the part it makes, and each `forget`. `remember` gives the same token again
   * for the same file, so a forget decided before a new part of that file was
   * added would take the new part's file away: each forget looks at the parts
   * again inside the queue, right before it asks.
   */
  let sourceQueue: Promise<unknown> = Promise.resolve();
  /**
   * The token of each source played this session (`PlayerState.sourceId`), once the plugin has one: from an add
   * (`remember`) or a double-click on a part (`open`). Never asked for just to draw the page (`remember` writes a
   * reference into the profile): until it is known, whether a range is a part is judged by the file's name.
   */
  const tokenBySource = new Map<number, string>();
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = sourceQueue.then(run, run);
    sourceQueue = next.catch(() => {});
    return next;
  }
  const encodingOption = () => (support.encodeOptions ? { encoding: exportEncoding(outputEncode()) } : undefined);
  /** The check, when it answered for the list as it is now. */
  const freshCheck = () => (check && checkKey === listKey(exportParts(collection.parts)) ? check : null);
  /**
   * Check the list again (cheap: nothing is decoded): after every change, when
   * the tab shows, after Locate… and a failed merge, and before an export. One
   * check at a time; a change meanwhile asks again once it answered. `busy`
   * (the plugin's four requests) retries after 0.3, 0.6, 1.2, 2.4 and 4.8 s,
   * then stops until the next change.
   */
  function recheck(): Promise<void> {
    clearTimeout(checkTimer);
    if (!collection.parts.length) {
      check = null;
      checkKey = "";
      checkError = null;
      return Promise.resolve();
    }
    if (flight) {
      checkAgain = true;
      return flight;
    }
    flight = (async () => {
      try {
        do {
          checkAgain = false;
          const parts = exportParts(collection.parts);
          try {
            const answer = await plugin.media.exportCheck(parts, encodingOption());
            check = answer;
            checkKey = listKey(parts);
            checkError = null;
            busyTries = 0;
          } catch (error) {
            checkError = error;
            const delay = (error as { code?: string }).code === "busy" ? retryDelay(busyTries++) : null;
            if (delay !== null) {
              checkTimer = setTimeout(() => void recheck(), delay);
              checkTimer.unref?.();
            } else console.error(`[clipexport] collection check: ${message(error)}`);
            break;
          }
        } while (checkAgain);
      } finally {
        flight = null;
        // Past the check's await: the rows and the footer changed outside SDK-invoked code.
        plugin.update();
      }
    })();
    return flight;
  }
  /** A check of the list as it is now, through the same single check (an export waits for it). */
  async function currentCheck(): Promise<ExportCheck> {
    for (let i = 0; i < 2; i++) {
      await recheck();
      const fresh = freshCheck();
      if (fresh) return fresh;
      if (checkError) throw sourceError(checkError);
    }
    throw new Failure("busy");
  }
  /** Fast for the Collection: the user's choice when a copy can write the parts (or no check answered yet); Precise otherwise. */
  function collectionMethod(): Method {
    const fresh = freshCheck();
    return method() === "fast" && (!fresh || fresh.copy.ok) ? "fast" : "precise";
  }
  /** The parts of merged exports being started (a save dialog, a free name): not yet a task, already the export's. */
  const pendingParts = new Set<ExportPart[]>();
  /** Tokens still needed: the parts', those a Clear can bring back, those of merged exports (queued, running or to retry) and of exports being started. */
  function usedTokens() {
    const used = collection.tokens();
    for (const part of undo?.parts ?? []) used.add(part.token);
    for (const task of tasks.list) for (const part of task.parts ?? []) used.add(part.source);
    for (const parts of pendingParts) for (const part of parts) used.add(part.source);
    return used;
  }
  /** Let the player forget files no part names any more (each frees one of the plugin's 500 references), one at a time in the queue. */
  function forgetUnused(tokens: Iterable<string>) {
    return Promise.all(
      [...new Set(tokens)].map((token) =>
        serial(async () => {
          if (usedTokens().has(token)) return;
          await plugin.media.sources.forget(token).catch((error) => console.error(`[clipexport] forget: ${message(error)}`));
          // A forgotten file gets a new token when it is remembered again.
          for (const [source, known] of tokenBySource) if (known === token) tokenBySource.delete(source);
        }),
      ),
    );
  }
  /** Once a session, when the tab shows: tokens and thumbnails that a lost list or an ended session left behind go. */
  async function tidy() {
    if (tidied) return;
    tidied = true;
    try {
      const files = await serial(() => plugin.media.sources.list());
      await forgetUnused(files.map((file) => file.token));
    } catch (error) {
      console.error(`[clipexport] tidy references: ${message(error)}`);
    }
    if (!partFolder) return;
    const sweep = Date.now();
    for (const name of await readdir(partFolder).catch(() => [] as string[])) {
      const file = join(partFolder, name);
      // Written since the sweep began (a part added meanwhile): kept. A thumbnail is named after its part (`<part id>-…`).
      const info = await stat(file).catch(() => null);
      if (!info || info.mtimeMs >= sweep - 1000) continue;
      const kept = new Set([...collection.parts, ...(undo?.parts ?? [])].map((part) => part.id));
      if (!kept.has(name.split("-")[0]!)) await rm(file, { force: true }).catch(() => {});
    }
  }

  // Thumbnails: a frame captured at the part's start while its file plays (there is no thumbnail API), scaled down into the data directory.
  const partThumbs = new Map<string, ImageRef>();
  const partThumbOf = (part: Part) => {
    if (!part.thumb || !partFolder) return null;
    const key = `${part.id}/${part.thumb}`;
    let ref = partThumbs.get(key);
    if (!ref) partThumbs.set(key, (ref = plugin.ui.image(join(partFolder, part.thumb), { maxSide: 128 })));
    return ref;
  };
  const dropPartThumb = (part: Part) => {
    for (const key of partThumbs.keys()) if (key.startsWith(`${part.id}/`)) partThumbs.delete(key);
    if (part.thumb && partFolder) void rm(join(partFolder, part.thumb), { force: true }).catch(() => {});
  };
  /**
   * Capture the part's first frame from the file it was added from (`added`: the state then) as a full frame, then
   * scale it with ffmpeg (the Results thumbnails' path) to twice the row's size; the full frame is deleted. Without
   * ffmpeg, or on a failure, the row keeps its icon.
   */
  async function partThumbnail(part: Part, added: PlayerState) {
    if (!partFolder || !(await plugin.tools.available("ffmpeg").catch(() => false))) return;
    let snapshot: Awaited<ReturnType<typeof plugin.media.capture>> | undefined;
    // The frame as asked for, and as the player wrote it (its outcome); only files in the plugin's own folder are deleted.
    let asked = "";
    let frame = "";
    try {
      // On the state as it is now: a pause or a seek since the part was added (or since the queue's last capture)
      // changes the player's stamp, and a capture on an older state is refused as stale; such a refusal is retried
      // once on a fresh read. Another file opened since the part was added: no frame of it is the part's.
      for (let retried = false; ; retried = true) {
        const now = await player.refresh();
        if (now.sourceId !== added.sourceId || now.source !== added.source || !collection.find(part.id)) return;
        try {
          snapshot = await plugin.media.capture({ ifCurrent: now, at: part.start });
          break;
        } catch (error) {
          if (retried || (error as { code?: string }).code !== "stale") throw error;
        }
      }
      await mkdir(partFolder, { recursive: true });
      // A new name each time: an export never overwrites a file.
      const stamp = Date.now();
      frame = asked = join(partFolder, `${part.id}-${stamp}.frame.jpg`);
      const end = await (await snapshot.export({ format: "jpeg", destination: asked, quality: 90 })).done;
      if (end.status !== "completed") return;
      if (end.outcome && "destination" in end.outcome) frame = end.outcome.destination;
      const name = await scaleThumb(plugin, frame, join(partFolder, `${part.id}-${stamp}.jpg`), PART_THUMB);
      if (!name) return;
      if (!collection.find(part.id)) return void rm(join(partFolder, name), { force: true }).catch(() => {});
      collection.update(part, { thumb: name });
      // Past the export's await: the row's picture changed outside SDK-invoked code.
      plugin.update();
    } catch (error) {
      console.error(`[clipexport] part thumbnail: ${message(error)}`);
    } finally {
      for (const file of new Set([asked, frame])) if (file && dirname(file) === partFolder) void rm(file, { force: true }).catch(() => {});
      await snapshot?.dispose().catch(() => {});
    }
  }

  /** The video bit rate of the part's source (it is playing: `source` is its path), for a "Same as source" export with transitions. */
  async function partBitrate(part: Part, source: string | null) {
    if (!source || !(await plugin.tools.available("ffprobe").catch(() => false))) return;
    try {
      const { stdout } = await plugin.tools.run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=bit_rate:format=bit_rate", "-of", "default=nw=1", source], { timeoutMs: 15_000, maxOutput: 4096 });
      const values = [...new TextDecoder().decode(stdout).matchAll(/bit_rate=(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > 0);
      if (values[0] && collection.find(part.id)) collection.update(part, { bitrate: values[0] });
    } catch (error) {
      console.error(`[clipexport] part bit rate: ${message(error)}`);
    }
  }
  /** Add the marked range (the Clip page's Start and End) of the file playing as the last part. `say`: from a key, success on screen too. */
  async function addPart(say = false, typed?: { start: string; end: string }) {
    if (ui.adding) return;
    ui.adding = true; // exclusion before the first await
    try {
      const seen = await player.refresh();
      // Pressed in the tab: the times it shows are this file's. From a key: marks of another file are not this file's range.
      if (typed) Object.assign(form, { ...typed, sourceId: seen.sourceId });
      else if (marksFor(seen)) panel.set({ clipStart: form.start, clipEnd: form.end });
      if (!clippable(seen)) throw new Failure(tabMode(seen) === "local" ? "needDuration" : "addLocal");
      const range = parseRange(form.start, form.end);
      if (range.end > seen.duration! + 0.0005) throw new Failure("outOfRange");
      await addRange(seen, range, say, false);
    } catch (error) {
      // The Collection has no status line (its red line is for what blocks the export): the message says it.
      sayProblem(problemOf(error));
    } finally {
      ui.adding = false;
    }
  }
  /** The file playing as the page knows it without asking the player: its token once known, else its name. */
  const fileKey = (state: PlayerState): FileKey => ({ token: tokenBySource.get(state.sourceId) ?? null, name: isLocal(state.source) ? basename(state.source) : "" });
  /**
   * Add `range` of the file playing (`seen`) as the last part, and show it in the list. A range that is a part already
   * (the same file, by its token) is not added again unless `again` (Add Again): that part is shown instead, and the
   * message offers Add Again (design clipexport-collection, option A).
   */
  async function addRange(seen: PlayerState, range: { start: number; end: number }, say: boolean, again: boolean) {
    // Full: only a range that looks like a part already goes on (to be shown); for the rest no reference is asked for.
    if (collection.full() && (again || !rangeIn(collection.parts, fileKey(seen), range.start, range.end, seen.duration).added)) throw new Failure("collectionFull");
    // In the token queue: no forget can come between the token and the part that uses it.
    const { token, part, existing } = await serial(async () => {
      const file = await plugin.media.sources.remember({ ifCurrent: seen }).catch((error) => {
        throw sourceError(error);
      });
      tokenBySource.set(seen.sourceId, file.token);
      // The token decides: a file of the same name in another folder is another file.
      const { added } = again ? { added: 0 } : rangeIn(collection.parts, { token: file.token, name: file.name }, range.start, range.end, file.duration);
      if (added) return { token: file.token, part: null, existing: collection.parts[added - 1]! };
      if (collection.full()) return { token: file.token, part: null, existing: null };
      // The player's own name: the file as the token stands for it.
      // The part before it joins it with the default for new parts: Cut, until Apply to All sets another (Q3 a).
      const made = collection.add({ token: file.token, name: file.name, start: range.start, end: Math.min(range.end, file.duration || range.end) }, settings.newTransition);
      return { token: file.token, part: made, existing: null };
    });
    if (!part) {
      // A file no part names keeps no reference.
      void forgetUnused([token]);
      if (!existing) throw new Failure("collectionFull");
      revealPart(existing.id);
      offerAgain(seen.sourceId, range, collection.indexOf(existing.id) + 1);
      plugin.update();
      return;
    }
    revealPart(part.id);
    if (say) shown(osd.show("Added as part {}", [collection.parts.length]));
    plugin.update();
    void recheck();
    void partThumbnail(part, seen);
    void partBitrate(part, seen.source);
  }
  /** Select a part and bring its row into view (the list scrolls to it, the page to the list where it is out of view). */
  function revealPart(id: string) {
    const row = collection.indexOf(id);
    if (row < 0) return;
    selected = id;
    ui.reveal = { serial: ui.reveal.serial + 1, row };
  }
  /** Add Again: the range a key, a click or a suggestion did not add again, while the message offers it. */
  let offered: { sourceId: number; range: { start: number; end: number }; timer: ReturnType<typeof setTimeout> } | null = null;
  plugin.onDispose(() => void (offered && clearTimeout(offered.timer)));
  /** "Already in the Collection as part N" with Add Again (an OSD button runs a command, as Undo does). */
  function offerAgain(sourceId: number, range: { start: number; end: number }, number: number) {
    expireAgain();
    const timer = setTimeout(expireAgain, AGAIN_MS);
    timer.unref?.();
    offered = { sourceId, range: { start: range.start, end: range.end }, timer };
    // TRANSLATORS: the button of "Already in the Collection as part N": it adds the range once more, as the last part.
    const actions = [{ title: text("Add Again"), command: "clip.collectionAddAgain" }];
    // TRANSLATORS: {} is the number of the part in the Collection that is this range (it was not added again).
    shown(osd.show("Already in the Collection as part {}", [number], { actions }));
  }
  function expireAgain() {
    if (!offered) return;
    clearTimeout(offered.timer);
    offered = null;
    plugin.update();
  }
  /** Add Again (the message's button, or the palette while it is offered): the duplicate as the last part. */
  async function addAgain() {
    const offer = offered;
    if (!offer || ui.adding) return;
    expireAgain();
    ui.adding = true; // exclusion before the first await
    try {
      const seen = await player.refresh();
      // The range is of the file it was offered for: another file playing now is not that file.
      if (seen.sourceId !== offer.sourceId || !clippable(seen)) throw new Failure("changed");
      await addRange(seen, offer.range, true, true);
    } catch (error) {
      sayProblem(problemOf(error));
    } finally {
      ui.adding = false;
    }
  }
  function removePart(id: string) {
    const part = collection.remove(id);
    if (!part) return;
    if (selected === id) selected = null;
    if (!collection.parts.length) ui.switched = false;
    dropPartThumb(part);
    void forgetUnused([part.token]);
    void recheck();
  }
  /** The Clip page, with the Collection, is the one on screen (Delete acts on its selection only then). */
  const collectionShown = () => tabShown() && settings.page === "clip";
  /** Delete (while the list has the focus): the selected part. */
  const removeSelected = () => selected && collectionShown() && removePart(selected);
  /** Clear Collection: empty at once, with Undo on the message for a while (no confirmation dialog). */
  function clearCollection() {
    if (!collection.parts.length) return;
    expireUndo();
    ui.switched = false;
    const parts = collection.clear();
    const timer = setTimeout(expireUndo, UNDO_MS);
    timer.unref?.();
    undo = { parts, timer };
    selected = null;
    void recheck();
    void osd.show("Collection cleared.", [], { actions: [{ title: text("Undo"), command: "clip.collectionUndo" }] }).catch(() => {});
  }
  /** Undo is no longer offered: the cleared parts' thumbnails and files go. */
  function expireUndo() {
    if (!undo) return;
    clearTimeout(undo.timer);
    const { parts } = undo;
    undo = null;
    parts.forEach(dropPartThumb);
    void forgetUnused(parts.map((part) => part.token));
    plugin.update();
  }
  /** Undo Clear: the parts come back before those added since; refused (Undo stays offered) when they would not fit. */
  function undoClear() {
    if (!undo) return;
    if (!collection.restore(undo.parts)) return sayProblem({ reason: "undoFull", raw: "" });
    clearTimeout(undo.timer);
    undo = null;
    void recheck();
  }
  /** Locate…: the player's own file dialog; the file the user picks stands for the part's file from then on. */
  async function locatePart(id: string) {
    const part = collection.find(id);
    if (!part) return;
    const found = await plugin.media.sources.locate(part.token).catch((error) => {
      throw sourceError(error, "cannotRead");
    });
    if (!found) return;
    collection.rename(part.token, found.name);
    await recheck();
  }
  /** Double-click: play the part's file from the part's start, and mark the part as Start and End. */
  async function previewPart(id: string) {
    const part = collection.find(id);
    if (!part) return;
    selected = id;
    try {
      await plugin.media.sources.open(part.token, { start: part.start });
    } catch (error) {
      void recheck();
      throw sourceError(error, "cannotRead");
    }
    // The part's file is the source now: its marks are the part (read the new source first, so they are not cleared as stale).
    // Its token is the part's: whether the Range is a part is then exact for this file.
    tokenBySource.set((await player.refresh()).sourceId, part.token);
    setRange({ start: part.start, end: part.end });
  }
  /** Export Merged (the clip folder, named by the Collection template) or Export As… (a save dialog). */
  async function exportCollection(ask: boolean, say = false) {
    if (ui.collectionBusy) return;
    ui.collectionBusy = true; // exclusion before the first await
    let input: ExportPart[] | null = null;
    try {
      if (!collection.parts.length) throw new Failure("emptyCollection");
      if (tasks.full()) throw new Failure("queueFull");
      const answer = await currentCheck();
      // The export works on the list it checked; later edits apply to the next one.
      const parts = collection.parts.map((part) => ({ ...part }));
      // Its files are the export's from here on (no await before): a part removed during the save dialog keeps its token.
      input = exportParts(parts);
      pendingParts.add(input);
      const first = answer.blocking[0];
      // The red line under the buttons says it (from the same check); a key says it on screen.
      if (first) return void (say && shown(osd.show(BLOCKING[first.problem], [first.part + 1])));
      const chosen: Method = method() === "fast" && answer.copy.ok ? "fast" : "precise";
      // The image only when the user chose GIF or WebP: Fast falling back to Precise writes an MP4 (the Quality's).
      const animated = animatedNow();
      const encode = outputEncode();
      const transitions = parts.map((part) => part.transition);
      const lengths = parts.map((part) => part.end - part.start);
      // An animated image: its written length (the overlaps taken off) and the encoder are checked before the save dialog.
      const fps = answer.encode?.fps ?? ANIMATED_FPS;
      const animatedStep = animated ? await animatedPlan(animated, lengths, transitions, fps, timing(lengths, transitions, fps).written / fps) : undefined;
      // The container follows the format: a re-encode is MP4 (or the animated image), a copy what the check says the player writes.
      const extension = chosen === "fast" && answer.copy.ok ? `.${answer.copy.container}` : extensionOf(animated);
      const head = parts[0]!;
      const name = `${renderName(settings.collectionTemplate, { source: head.name, start: head.start, end: parts.at(-1)!.end, now: new Date(), n: nextNumber() }, COLLECTION_TEMPLATE)}${extension}`;
      let destination: string;
      if (ask) {
        const picked = await plugin.dialogs.saveFile({ title: "Export Collection", fileName: name });
        if (!picked) return;
        destination = withExtension(picked, extension);
      } else destination = join(await targetFolder(null), name);
      const spec: Spec = {
        start: 0, end: totalLength(parts), processed: false, subtitles: false, track: "selected", method: chosen,
        encode: chosen === "precise" && support.encodeOptions ? { ...encode } : undefined,
      };
      // Precise with a transition: the plain merge, then the plugin writes the transitions (Fast joins with cuts, Q2 a).
      // An animated image: the plain merge, then the plugin writes the image (with the transitions, if any).
      const plan: Plan | undefined = animatedStep ?? (chosen === "precise" && workFolder && anyTransition(transitions) && answer.encode
        ? {
          transitions, lengths, fps: answer.encode.fps, audio: !!answer.encode.audio,
          encode, merge: mergeEncode(encode),
          bitrate: encode.rate === "source" ? sourceBitrate(parts) : null,
        }
        : undefined);
      // "Same as source" with transitions aims at the parts' own bit rate: unknown, it asks for another quality.
      if (plan && plan.encode.rate === "source" && !plan.bitrate) throw new Failure("noSourceBitrate");
      // What a crash left in the work folder is gone first.
      await swept;
      await exporter.startParts(spec, input, destination, plan);
    } catch (error) {
      sayFailed(problemOf(error));
    } finally {
      ui.collectionBusy = false;
      // The task holds the tokens now, or the export did not start: either way the pending hold ends.
      if (input) {
        pendingParts.delete(input);
        if (!tasks.list.some((task) => task.parts && listKey(task.parts) === listKey(input!))) void forgetUnused(input.map((part) => part.source));
      }
    }
  }
  /** The Collection's rows: number, file, range, length, thumbnail, the state of its file. */
  function partRows() {
    const states = partStates(freshCheck(), collection.parts.length);
    // Fast joins with cuts: the transitions are kept, greyed and struck (Q2 a).
    const fastNow = collectionMethod() === "fast";
    const playing = lastSource ? basename(lastSource) : null;
    return collection.parts.map((part, index) => ({
      id: part.id,
      number: index + 1,
      name: part.name,
      range: `${clock(part.start)} – ${clock(part.end)}`,
      badge: (part.end - part.start).toFixed(1),
      thumb: partThumbOf(part),
      current: playing !== null && part.name === playing,
      state: states[index]!,
      selected: part.id === selected,
      // The junction below the part: its transition into the next one (none below the last part).
      join: index < collection.parts.length - 1,
      kind: part.transition.kind,
      dir: part.transition.dir,
      duration: part.transition.duration.toFixed(1),
      // Fast joins with cuts: a transition is kept, greyed and struck (a Cut has nothing to strike); its chip still opens the picker.
      off: fastNow && part.transition.kind !== "cut",
    }));
  }
  /** The footer's sum: the written length (overlaps taken off, unless Fast joins with cuts) and the transitions. */
  function collectionInfo(checked: boolean) {
    const fastNow = collectionMethod() === "fast";
    const junctions = collection.parts.slice(0, -1).filter((part) => part.transition.kind !== "cut");
    // "Switched to Precise" stays only while it explains something: a transition is set and the method is still the
    // Precise it switched to. Once every junction is a Cut again (picked, Undo of Apply to All, removed, cleared) or
    // the method is Fast, the note is done and does not come back by itself.
    if (ui.switched && (fastNow || junctions.length === 0)) ui.switched = false;
    // What the export takes off: each overlap on whole frames, held to half the shorter part, at the merge's frame rate.
    const fps = freshCheck()?.encode?.fps ?? 30;
    const t = timing(collection.parts.map((part) => part.end - part.start), collection.parts.map((part) => part.transition), fps);
    const saved = t.overlaps.reduce((sum, frames) => sum + frames, 0) / fps;
    const length = totalLength(collection.parts) - (fastNow ? 0 : saved);
    return {
      count: collection.parts.length, total: lengthClock(length), checked, undo: !!undo,
      transitions: junctions.length, saved: saved.toFixed(1), off: fastNow && junctions.length > 0,
      switched: ui.switched,
    };
  }
  /** The picker of the junction below part `ui.picker`, while it is open: its kind, direction, duration, the limit, the two parts' pictures. */
  function pickerView() {
    const index = ui.picker ? collection.indexOf(ui.picker) : -1;
    const part = collection.parts[index];
    const next = collection.parts[index + 1];
    // Closed (or its junction gone: removed, moved last): the tab closes the popup; it never shows this empty one.
    if (!part || !next) return { shown: false, serial: ui.pickerSerial, id: "", from: 0, to: 0, kind: "cut", dir: "left", duration: "1.0", cap: "", custom: false, joins: 0 };
    const tr = part.transition;
    return {
      shown: true, serial: ui.pickerSerial, id: part.id, from: index + 1, to: index + 2, kind: tr.kind, dir: tr.dir,
      duration: tr.duration.toFixed(1), cap: capOf(part, next).toFixed(1),
      custom: !(PRESET_DURATIONS as readonly number[]).includes(tr.duration),
      joins: collection.parts.length - 1,
    };
  }
  function pickerPictures() {
    const index = ui.picker ? collection.indexOf(ui.picker) : -1;
    const part = collection.parts[index];
    const next = collection.parts[index + 1];
    return part && next ? [partThumbOf(part), partThumbOf(next)] : [];
  }
  /** Pick a kind, a direction or a duration for the junction below part `id`: at once (no OK). */
  function setTransition(id: string, kind: string, dir: string, duration: string) {
    const index = collection.indexOf(id);
    const part = collection.parts[index];
    const next = collection.parts[index + 1];
    if (!part || !next) return;
    const before = part.transition;
    const k = KINDS.includes(kind as Kind) ? (kind as Kind) : before.kind;
    const d = DIRECTIONS.includes(dir as Direction) ? (dir as Direction) : before.dir;
    const cap = capOf(part, next);
    // The first kind picked on a Cut gets 1 s (Q5 a); a typed value over the limit is set to the limit.
    const typed = typedDuration(duration, cap);
    const seconds = before.kind === "cut" && k !== "cut" ? Math.min(cap, FIRST_DURATION) : typed ?? before.duration;
    collection.setTransition(id, { kind: k, dir: d, duration: seconds });
    if (k !== "cut") preciseForTransitions();
  }
  /**
   * A transition picked while Fast would join the parts: the method becomes Precise (a transition needs re-encoding),
   * and the footer says so. A Cut keeps Fast. Parts Fast cannot join are Precise already: nothing changes.
   */
  function preciseForTransitions() {
    if (collectionMethod() !== "fast") return;
    setOutput("precise");
    ui.switched = true;
  }
  /** Apply to All: this junction's transition on every junction and as the default for new parts; Undo on the message. */
  function applyToAll(id: string) {
    const part = collection.find(id);
    if (!part) return;
    expireApplyUndo();
    const transition = { ...part.transition };
    const before = collection.applyAll(transition);
    if (transition.kind !== "cut") preciseForTransitions();
    const timer = setTimeout(expireApplyUndo, UNDO_MS);
    timer.unref?.();
    applyUndo = { before, defaultBefore: { ...settings.newTransition }, timer };
    settings.newTransition = transition;
    store();
    void osd.show("Transition applied to every join.", [], { actions: [{ title: text("Undo"), command: "clip.collectionUndoApply" }] }).catch(() => {});
  }
  let applyUndo: { before: Map<string, Transition>; defaultBefore: Transition; timer: ReturnType<typeof setTimeout> } | null = null;
  plugin.onDispose(() => void (applyUndo && clearTimeout(applyUndo.timer)));
  function expireApplyUndo() {
    if (!applyUndo) return;
    clearTimeout(applyUndo.timer);
    applyUndo = null;
    plugin.update();
  }
  function undoApply() {
    if (!applyUndo) return;
    clearTimeout(applyUndo.timer);
    collection.restoreTransitions(applyUndo.before);
    settings.newTransition = applyUndo.defaultBefore;
    store();
    applyUndo = null;
  }
  /** The Collection section and its footer: rows, sum, notes, the picker. */
  function collectionView() {
    const fresh = freshCheck();
    return {
      parts: partRows(),
      collectionInfo: collectionInfo(!!fresh),
      picker: pickerView(),
      // The two parts' thumbnails for the tiles: a property of its own (a missing one is null, which only a list takes).
      pickerPictures: pickerPictures(),
      blocking: blockingNote(fresh),
      copy: copyNote(fresh),
      target: targetNote(fresh),
      collectionMethodIndex: METHODS.indexOf(collectionMethod()),
      collectionBusy: ui.collectionBusy,
    };
  }

  // ---------------------------------------------------------------- highlights
  // Design clipexport-highlights, step 1: the loudness of the sound (ffmpeg) gives suggested ranges; the selected one
  // is the Range, + adds it to the Collection, × dismisses it. A scan runs only when the user asks for it.
  let highlightFolder: string | null = null;
  try {
    highlightFolder = join(plugin.dataDirectory, "highlights");
  } catch {
    // no data directory: a scan is kept while its file stays open
  }
  const kept = new HighlightStore(highlightFolder);
  // The sound model (design step 3): its two files, downloaded on Download and Scan (the click is the consent), checked
  // against their pinned SHA-256; a scan runs it on a thread of its own. Without it, Loudness Only scans as step 1 did.
  const soundModel = options.soundModel ?? new SoundModel({ folder: highlightFolder ? join(dirname(highlightFolder), "sound-model") : null });
  const startModel = options.tagger ?? startTagger;
  /** "installed", "none" (F1), the download (F2) and how it ended (F3 failed, F4 checksum, F5 offline). */
  type ModelState = "none" | "installed" | "downloading" | "failed" | "checksum" | "offline";
  const model = { state: "none" as ModelState, reason: "", received: 0, total: 0, started: 0 };
  void soundModel.installed().then(async (yes) => {
    // A load found a file that failed its check (it was deleted): F4 again, also after a restart.
    const failed = !yes && (await checkFailed(soundModel.folder));
    if ((!yes && !failed) || model.state !== "none") return;
    model.state = yes ? "installed" : "checksum";
    // Past the file reads: the page changed outside SDK-invoked code.
    plugin.update();
  });
  /** The download running (`downloadModel`): the plugin stopping cancels it and waits for its partial files to go. */
  let downloading: Promise<void> | null = null;
  let modelStopped = false;
  /**
   * Download and Scan (F1), Retry (F3, F5), Download Again (F4): the model's files, with progress and Cancel; the scan
   * of the page's file starts when it finishes (unless the file has a result or a scan is running).
   */
  async function downloadModel() {
    if (model.state === "installed" || model.state === "downloading" || modelStopped) return;
    Object.assign(model, { state: "downloading", reason: "", received: 0, total: MODEL_MB * 1e6, started: Date.now() });
    plugin.update();
    let shownAt = 0;
    try {
      downloading = soundModel.download((progress) => {
        Object.assign(model, { received: progress.received, total: progress.total });
        if (Date.now() - shownAt < 250 || modelStopped) return;
        shownAt = Date.now();
        plugin.update();
      });
      await downloading;
    } catch (error) {
      // Stopped meanwhile: the download was cancelled and its partial files went; nothing to show.
      if (modelStopped) return;
      const kind = error instanceof DownloadError ? error.kind : "failed";
      // Cancel goes back to F1 (to F4 while a failed check is still unresolved: its mark stays); the partial file is gone.
      const back = kind === "cancelled" ? ((await checkFailed(soundModel.folder)) ? "checksum" : "none") : kind;
      if (modelStopped) return;
      Object.assign(model, { state: back, reason: kind === "failed" ? message(error).slice(0, 120) : "" });
      if (kind !== "cancelled") console.error(`[clipexport] sound model download: ${message(error)}`);
      plugin.update();
      return;
    } finally {
      downloading = null;
    }
    if (modelStopped) return;
    model.state = "installed";
    if (settings.highlightLoudness) {
      settings.highlightLoudness = false;
      store();
    }
    plugin.update();
    if (hl.key && ["ready", "changed", "error"].includes(hl.status) && !scan) await findHighlights();
  }
  // The plugin stopping (deactivated, idle, disabled) ends a download: it is cancelled and its partial files deleted
  // before the stop completes, never left to finish (or to leave a part behind) in a plugin that no longer runs.
  plugin.onDispose(async () => {
    modelStopped = true;
    if (!downloading) return;
    const ended = downloading.catch(() => {});
    // At most a few seconds (a connection that ignores the abort): a part left then goes at the next download.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((done) => (timer = setTimeout(done, 3000)));
    await Promise.race([Promise.all([soundModel.cancel(), ended]), late]);
    clearTimeout(timer);
  });
  /**
   * The page after a scan found the model's files missing or failing their check (F1, or F4 with Download Again):
   * the offer above the file, never a scan by loudness alone that the user did not choose.
   */
  function offerModel(key: string) {
    if (hl.key !== key) return;
    Object.assign(hl, { status: hl.status === "changed" ? "changed" : "ready", problem: { reason: "", raw: "" }, selected: "" });
  }
  /** Settings ▸ Remove: the model's files go; the Highlights page offers the download again. */
  async function removeModel() {
    await soundModel.remove();
    Object.assign(model, { state: "none", reason: "" });
    plugin.update();
  }
  /** The page's model fields: its state, the download's size and progress (MB) and time left (s; -1 unknown). */
  function modelView() {
    const spent = (Date.now() - model.started) / 1000;
    const left = model.state === "downloading" && model.received > 0 && spent >= 1 ? Math.max(1, Math.round(((model.total - model.received) * spent) / model.received)) : -1;
    return { model: model.state, "model-mb": MODEL_MB, "dl-done": Math.floor(model.received / 1e6), "dl-total": Math.round(model.total / 1e6) || MODEL_MB, "dl-left": left, "dl-reason": model.reason };
  }
  type HighlightStatus = "loading" | "ready" | "noSound" | "changed" | "done" | "error";
  /**
   * The page's file: `key` is the source and its sound track (another track is another scan), `status` what
   * the page shows (a scan running for it shows instead), `saved` its scan, `selected` the suggestion that
   * is the Range.
   */
  const hl = {
    key: "", path: "", stream: 0, sourceId: 0, status: "loading" as HighlightStatus, problem: { reason: "", raw: "" } as Problem<string>, saved: null as HighlightScan | null, selected: "",
    /** The track playing is not the file's own (an external one): the file's first track is scanned instead. */
    first: false,
    /** The read of the kept scan for this file (Find Highlights waits for it). */
    loading: Promise.resolve() as Promise<void>,
    /** The row thumbnails made for this file (file names in its scan's thumbnail folder). */
    thumbs: new Set<string>(),
  };
  /** The scan running (one at a time): its file, how far it got, the curve so far, the status to go back to on Cancel. */
  type Scan = { key: string; path: string; sourceId: number; duration: number; abort: AbortController; started: number; done: number; curve: number[]; average: number | null; before: HighlightStatus };
  let scan: Scan | null = null;
  plugin.onDispose(() => scan?.abort.abort());
  /** The strip's curve of a kept scan, made once. */
  let curveFor: { saved: HighlightScan; path: string } | null = null;
  /**
   * The file's own audio tracks (the player's tracks inside the file, in its order: ffmpeg's `0:a:N`). The track
   * playing is scanned; an external track (another file) cannot be, so the file's first track is, and the page says so.
   */
  const ownTracks = (state: PlayerState) => (state.audioTracks ?? []).filter((track) => !track.external && track.exportable !== false);
  const streamOf = (state: PlayerState) => {
    const index = ownTracks(state).findIndex((track) => track.selected);
    return { stream: Math.max(0, index), first: index < 0 && (state.audioTracks ?? []).some((track) => track.selected) };
  };
  /** The player lists the tracks and the file has none of its own: no sound to scan (S3). */
  const silentFile = (state: PlayerState) => state.phase === "ready" && Array.isArray(state.audioTracks) && !ownTracks(state).length;

  /** The page's file for this state (its kept scan is read when the file or track changed); `null` without a local file (S6). */
  function highlightsFor(state: PlayerState) {
    if (!clippable(state) || !state.source) return null;
    const { stream, first } = streamOf(state);
    const key = `${state.sourceId}:${stream}`;
    if (key !== hl.key) {
      // Another file opened during a scan: the scan stops (D12).
      if (scan && scan.sourceId !== state.sourceId) cancelScan();
      // What the last file's page still had to write goes now (its timer would write the next file's scan otherwise).
      flushKeep();
      Object.assign(hl, { key, path: state.source, stream, first, sourceId: state.sourceId, status: "loading", problem: { reason: "", raw: "" }, saved: null, selected: "", thumbs: new Set<string>() });
      hlThumbRefs.clear();
      hlThumbWork.clear();
      hlThumbsOff = false;
      hlThumbAbort.abort();
      hlThumbAbort = new AbortController();
      hl.loading = loadHighlights(key, state.source, stream, silentFile(state));
    } else {
      hl.first = first;
      if (hl.status === "ready" && silentFile(state)) hl.status = "noSound";
    }
    return hl;
  }
  async function loadHighlights(key: string, path: string, stream: number, silent: boolean) {
    const stamp = await kept.stamp(path, stream);
    const found = stamp ? await kept.load(stamp) : null;
    // Its thumbnails are known before its rows show (a row without one asks for one).
    const thumbs = found && found !== "changed" ? await keptThumbs(found) : null;
    if (hl.key !== key || hl.status !== "loading") return;
    if (found === "changed") hl.status = "changed";
    else if (found) Object.assign(hl, { saved: found, status: "done", thumbs });
    else hl.status = silent ? "noSound" : "ready";
    // Past the file reads: the page changed outside SDK-invoked code.
    plugin.update();
  }
  /** The thumbnails kept for a scan; those no suggestion of either list shows any more (scanned again, a start moved) go. */
  const keptThumbs = (saved: HighlightScan) =>
    kept.thumbs(
      saved.path,
      saved.stream,
      new Set([saved, ...(saved.above ? [saved.above] : [])].flatMap((list) => list.candidates.map((candidate) => thumbName(candidate.id, list.edits[candidate.id]?.start ?? candidate.start)))),
    );
  /** Writes of the page's scan (what was added, dismissed, moved), gathered for half a second; `flushKeep` writes them now. */
  let pendingKeep: { saved: HighlightScan; timer: ReturnType<typeof setTimeout> } | null = null;
  function keepSoon(saved: HighlightScan) {
    if (pendingKeep && pendingKeep.saved !== saved) flushKeep();
    if (pendingKeep) clearTimeout(pendingKeep.timer);
    const timer = setTimeout(flushKeep, 500);
    timer.unref?.();
    pendingKeep = { saved, timer };
  }
  function flushKeep() {
    if (!pendingKeep) return;
    clearTimeout(pendingKeep.timer);
    const { saved } = pendingKeep;
    pendingKeep = null;
    void kept.save(saved);
  }
  plugin.onDispose(flushKeep);

  /** How many audio streams the file has (ffprobe); `null` when ffprobe cannot say. */
  async function audioStreams(path: string, signal: AbortSignal) {
    if (!(await plugin.tools.available("ffprobe").catch(() => false))) return null;
    try {
      const { stdout } = await plugin.tools.run("ffprobe", audioStreamArgs(path), { timeoutMs: 15_000, maxOutput: 64 << 10, signal });
      return audioStreamCount(new TextDecoder().decode(stdout));
    } catch (error) {
      if (!signal.aborted) console.error(`[clipexport] highlights: audio streams: ${message(error)}`);
      return null;
    }
  }

  /**
   * Find Highlights (the button, Scan Again, the command): scan the sound of the file playing, with the sound model
   * when it is there; `loudness` (Loudness Only, or no model) measures loudness alone.
   */
  async function findHighlights(how: "auto" | "loudness" = "auto") {
    const seen = await player.refresh();
    const view = highlightsFor(seen);
    if (!view || !seen.duration) return;
    if (scan?.key === view.key) return;
    // Without the model, a scan asked for never measures loudness alone unless Loudness Only is the user's choice
    // (the button, or that choice saved): it shows the offer instead (F1 Download and Scan, F2 the download running,
    // F3 Retry, F4 Download Again, F5 Retry; each with Loudness Only). That is Scan Again above a scanned file, in
    // every one of these states (never downloaded, removed in Settings, a download that failed or found no
    // connection), and any request after a failed check. Above a file not scanned the page already shows the offer
    // and no Find Highlights button.
    if (how === "auto" && model.state !== "installed" && !settings.highlightLoudness && (model.state === "checksum" || view.status === "done")) {
      offerModel(view.key);
      return void plugin.update();
    }
    cancelScan();
    if (silentFile(seen)) return void (hl.status = "noSound");
    const key = view.key;
    const fail = (problem: Problem<string>) => {
      if (hl.key !== key) return;
      Object.assign(hl, { status: "error", problem });
      plugin.update();
    };
    if (!(await plugin.tools.available("ffmpeg").catch(() => false))) return fail({ reason: "noScanFfmpeg", raw: "" });
    const stamp = await kept.stamp(view.path, view.stream);
    if (!stamp) return fail({ reason: "cannotRead", raw: "" });
    if (hl.key !== key || scan) return;
    const job: Scan = {
      key, path: view.path, sourceId: view.sourceId, duration: seen.duration, abort: new AbortController(),
      started: Date.now(), done: 0, curve: [], average: null, before: hl.status === "loading" ? "ready" : hl.status,
    };
    scan = job;
    hl.selected = "";
    plugin.update();
    let tagger: Tagger | null = null;
    try {
      // The stream asked for must be in the file: ffmpeg's own refusal (exit 127, "Invalid argument") says nothing useful.
      const streams = await audioStreams(job.path, job.abort.signal);
      job.abort.signal.throwIfAborted();
      if (streams !== null && streams <= view.stream) {
        if (hl.key === key) hl.status = "noSound";
        return;
      }
      const run = (args: string[], options: { timeoutMs: number; maxOutput?: number; signal?: AbortSignal }) => plugin.tools.run("ffmpeg", args, options);
      const between = async (done: number, values: Float32Array) => {
        // The strip fills in from the left: the curve of what was measured so far.
        const upTo = Math.ceil(done * RATE);
        Object.assign(job, { done, curve: curveOf(shortTerm(values, upTo)), average: averageOf(values, upTo) });
        plugin.update();
        // Another file opened while the tab was hidden: the scan stops (D12).
        if ((await player.refresh()).sourceId !== job.sourceId) job.abort.abort();
      };
      let values: Float32Array;
      let tags: Tag[] | undefined;
      if (how === "auto" && model.state === "installed") {
        // The files are checked against their pinned SHA-256 before the model reads them; a file that fails is
        // deleted and the page shows F4 (the checksum, Download Again), a missing one F1: never loudness alone.
        const files = await soundModel.load();
        if (!files) {
          model.state = (await checkFailed(soundModel.folder)) ? "checksum" : "none";
          if (scan === job) offerModel(key);
          return;
        }
        job.abort.signal.throwIfAborted();
        tagger = await startModel(files.wasm, files.model, job.abort.signal);
        const running = tagger;
        const found = await scanSounds(run, (samples, t) => running.tag(samples, t), job.path, view.stream, job.duration, { signal: job.abort.signal, between });
        values = found.values;
        tags = found.tags;
      } else values = await scanLoudness(run, job.path, view.stream, job.duration, { signal: job.abort.signal, between });
      const result = analyse(values, job.duration, tags);
      const saved: HighlightScan = {
        version: 1, ...stamp, scanned: Date.now(), mode: tags ? "sounds" : "loudness", duration: job.duration, average: result.average, curve: result.curve, candidates: result.candidates, handled: {}, edits: {},
      };
      await kept.save(saved);
      // Scanned again: the pictures of suggestions found again stay, the others go.
      const thumbs = await keptThumbs(saved);
      // A Cancel at the very end (or another file) discards it: the page went back to what it showed, no message.
      if (hl.key === key && scan === job && !job.abort.signal.aborted) {
        Object.assign(hl, { saved, status: "done", selected: "", thumbs });
        // Finished while the page is not on screen (D13): one line on the video, its Show opens the page.
        if (!highlightsShown()) foundSaid(suggestions(saved).rows.length);
      }
    } catch (error) {
      if (job.abort.signal.aborted) {
        if (hl.key === key && scan === job) hl.status = job.before;
      } else if (/matches no streams|does not contain any stream/i.test(message(error))) {
        if (hl.key === key) hl.status = "noSound";
      } else if ((error as { code?: string }).code === "unavailable") {
        fail({ reason: "noScanFfmpeg", raw: "" });
      } else if (error instanceof ModelError) {
        // The model would not start (or stopped): the page says so and offers Loudness Only.
        console.error(`[clipexport] sound model: ${message(error)}`);
        fail({ reason: "modelFailed", raw: "" });
      } else {
        console.error(`[clipexport] highlights scan: ${message(error)}`);
        fail(problemOf(error));
      }
    } finally {
      void tagger?.close();
      if (scan === job) scan = null;
      plugin.update();
    }
  }
  /** Cancel: the partial result is discarded; the page shows what it showed before. */
  function cancelScan() {
    const job = scan;
    if (!job) return;
    scan = null;
    job.abort.abort();
    if (hl.key === job.key) hl.status = job.before;
  }

  /** The suggestions listed: the chosen number of the strongest, those added or dismissed left out, with the user's edges, in time order. */
  function suggestions(saved: HighlightScan) {
    const list = listOf(saved);
    const { left, total: picked, dismissed } = pick(list.candidates, settings.highlightCount, list.handled);
    const rows = left.map((candidate) => ({ ...candidate, ...list.edits[candidate.id] })).sort((a, b) => a.start - b.start);
    return { rows, picked, dismissed };
  }
  const suggestionOf = (id: string) => (hl.saved ? suggestions(hl.saved).rows.find((row) => row.id === id) : undefined);
  /** The selected suggestion follows the Range (Now, Set Clip Start / End, typing on the Clip page): its row shows the new edges. */
  function followRange() {
    const saved = hl.saved;
    if (!hl.selected || !saved || form.sourceId !== hl.sourceId) return;
    const range = typedRange();
    const row = suggestionOf(hl.selected);
    if ("error" in range || !row || (row.start === range.start && row.end === range.end)) return;
    listOf(saved).edits[hl.selected] = { start: range.start, end: range.end };
    keepSoon(saved);
  }
  /**
   * A seek the user asked for on the page's file, conditional on the state just read. Refused as stale (another
   * request came between the read and the seek: the click's own seek before a double click's, a seek of another
   * plugin), it is sent once more on a fresh read while the same file plays, as the player's A-B loop does. Returns
   * the state it was sent on, or null when the file changed.
   */
  async function seekHere(seconds: number, seen: PlayerState): Promise<PlayerState | null> {
    try {
      await player.seek(seconds, { ifCurrent: seen });
      return seen;
    } catch (error) {
      if ((error as { code?: string }).code !== "stale") throw error;
      const now = await player.refresh();
      if (now.sourceId !== seen.sourceId) return null;
      await player.seek(seconds, { ifCurrent: now });
      return now;
    }
  }
  /** A click on a row (or its band on the strip): it is selected, the player jumps to its start, it becomes the Range. */
  async function selectHighlight(id: string, play = false) {
    const row = suggestionOf(id);
    if (!row) return;
    hl.selected = id;
    const seen = await player.refresh();
    if (seen.sourceId !== hl.sourceId) return;
    setRange({ start: row.start, end: row.end });
    try {
      // Playing stays playing, paused stays paused; a double click plays.
      const now = await seekHere(row.start, seen);
      // On the state after that seek: conditional on the read before it, the seek itself made it stale (0.7.x: "Stale",
      // and a double click did not play).
      if (play && now) {
        const after = await player.refresh();
        if (after.sourceId === now.sourceId) await player.setPaused(false, { ifCurrent: after });
      }
    } catch (error) {
      console.error(`[clipexport] highlights: ${message(error)}`);
    }
  }
  /** + and Add All: the suggestions as the last parts of the Collection (as many as fit); they leave the list. */
  /** `all`: Add All, a batch even with one suggestion left (no Add Again for a batch). */
  async function addHighlights(ids: string[], all = false) {
    const saved = hl.saved;
    if (!saved) return;
    const rows = suggestions(saved).rows.filter((row) => ids.includes(row.id));
    // Those in the Collection already leave the list as added too: they are in it.
    const handled = await addRanges(rows, rows.length === 1, !all);
    if (hl.saved !== saved || !handled.length) return;
    const list = listOf(saved);
    for (const row of handled) list.handled[row.id] = "added";
    if (handled.some((row) => row.id === hl.selected)) hl.selected = "";
    keepSoon(saved);
  }
  function dismissHighlight(id: string) {
    const saved = hl.saved;
    if (!saved || !suggestionOf(id)) return;
    listOf(saved).handled[id] = "dismissed";
    if (hl.selected === id) hl.selected = "";
    keepSoon(saved);
  }
  /** Restore N dismissed: the dismissed ones among those picked come back to the list. */
  function restoreHighlights() {
    const saved = hl.saved;
    if (!saved) return;
    const { dismissed } = suggestions(saved);
    if (!dismissed.length) return;
    const list = listOf(saved);
    for (const id of dismissed) delete list.handled[id];
    keepSoon(saved);
  }
  /** The Highlights page is the one on screen. */
  const highlightsShown = () => tabShown() && settings.page === "highlights";
  /** The page shows its list (the review), not a scan: the list keys act on it. */
  const reviewing = () => highlightsShown() && hl.status === "done" && !!hl.saved && scan?.key !== hl.key;
  /** Up and Down in the list: the row above or below is selected (and jumped to). */
  function stepHighlight(step: number) {
    if (!reviewing() || !step) return;
    const id = stepFrom(suggestions(hl.saved!).rows.map((row) => row.id), hl.selected, Math.sign(step));
    if (id && id !== hl.selected) return selectHighlight(id);
  }
  /**
   * Enter (Add Highlight to Collection) and Delete (Dismiss Highlight) while the list has the focus: the selected
   * suggestion is added or dismissed, and the next one is selected (and jumped to), so a review goes on from the keys.
   */
  async function handleSelected(how: "add" | "dismiss") {
    const saved = hl.saved;
    const id = hl.selected;
    if (!reviewing() || !saved || !id) return;
    const next = nextAfter(suggestions(saved).rows.map((row) => row.id), id);
    if (how === "add") await addHighlights([id]);
    else dismissHighlight(id);
    if (hl.saved === saved && listOf(saved).handled[id] && next && !hl.selected) await selectHighlight(next);
  }
  /**
   * "N highlights found" on the video, with Show (Show Highlights, which opens the page and never scans: another file
   * opened while the message showed is not scanned by it; the page shows that file as it is).
   */
  function foundSaid(count: number) {
    // TRANSLATORS: the button of "N highlights found" on the video: it opens the Highlights page.
    const options = { actions: [{ title: text("Show"), command: "clip.highlightsShow" }] };
    if (count === 0) return shown(osd.show("Nothing stood out in this video.", [], options));
    if (count === 1) return shown(osd.show("1 highlight found", [], options));
    // TRANSLATORS: {} is a number of suggested ranges (2 or more).
    shown(osd.show("{} highlights found", [count], options));
  }

  // Row thumbnails (design step 2, §11): the first keyframe of each suggestion on screen, made by ffmpeg from the file
  // (the player does not seek), one at a time in the queue the Collection's frame captures use, one thread, only while
  // the page shows. They are kept beside the scan (`highlights/<hash>/`) and go with it.
  const hlThumbRefs = new Map<string, ImageRef>();
  /**
   * The rows of the list on screen, as the tab reports them (`highlightsSeen`: the first row in view and how many
   * fit, in whole rows, so a scroll within a row reports nothing); a list not reported yet shows its first eight.
   */
  let hlSeen = { first: 0, count: 8 };
  /** Rows just outside the list's view get their pictures too: the two above it, the four below it. */
  const inView = (index: number) => index >= hlSeen.first - 2 && index < hlSeen.first + hlSeen.count + 4;
  const rowIndex = (id: string) => (hl.saved ? suggestions(hl.saved).rows.findIndex((row) => row.id === id) : -1);
  /** Thumbnails asked for this file (queued, or failed twice: not asked again until another file). */
  const hlThumbWork = new Set<string>();
  /**
   * No more pictures are asked for this file (until another file): FFmpeg is missing, or the first picture failed
   * both ways while none had worked (no picture in the file, an audio file). A row failing once others worked is that
   * row's failure only.
   */
  let hlThumbsOff = false;
  /** Stops the picture being made when another file opens or the plugin is deactivated. */
  let hlThumbAbort = new AbortController();
  plugin.onDispose(() => hlThumbAbort.abort());
  /** A row's picture: made, or asked for now (`ask`: the page shows) while the row keeps its icon. */
  function highlightThumb(row: { id: string; start: number }, ask: boolean) {
    const folder = kept.thumbFolder(hl.path, hl.stream);
    if (!folder) return null;
    const name = thumbName(row.id, row.start);
    if (hl.thumbs.has(name)) {
      const file = join(folder, name);
      let ref = hlThumbRefs.get(file);
      if (!ref) hlThumbRefs.set(file, (ref = plugin.ui.image(file, { maxSide: 128 })));
      return ref;
    }
    if (ask && !hlThumbsOff && !hlThumbWork.has(name)) {
      hlThumbWork.add(name);
      const key = hl.key;
      thumbQueue = thumbQueue.then(() => (disposed ? undefined : makeHighlightThumb(key, row.id, row.start, folder, name)));
    }
    return null;
  }
  async function makeHighlightThumb(key: string, id: string, start: number, folder: string, name: string) {
    // Still wanted: the same file, the row listed with this start and in view, the page on screen (else it is asked
    // for again when it is): a row scrolled away meanwhile leaves its turn to what is queued behind it.
    if (hl.key !== key || hlThumbsOff || suggestionOf(id)?.start !== start || !reviewing() || !inView(rowIndex(id))) {
      if (hl.key === key) hlThumbWork.delete(name);
      return;
    }
    if (!(await plugin.tools.available("ffmpeg").catch(() => false))) return void (hl.key === key && (hlThumbsOff = true));
    const { signal } = hlThumbAbort;
    // The first keyframe from the start; when there is none after it (a start in the last keyframe interval: ffmpeg
    // gives nothing) or the run failed, the keyframe at or before the start, once.
    let made = await scaleThumb(plugin, hl.path, join(folder, name), PART_THUMB, { at: start, signal });
    if (!made && hl.key === key && !signal.aborted) made = await scaleThumb(plugin, hl.path, join(folder, name), PART_THUMB, { at: start, before: true, signal });
    if (hl.key !== key || signal.aborted) return;
    // Failed both ways: this row keeps its icon (it stays in `hlThumbWork`); with no picture of the file made yet, the file has none.
    if (!made) return void (hl.thumbs.size === 0 && (hlThumbsOff = true));
    hl.thumbs.add(made);
    // Past ffmpeg's await: the row's picture changed outside SDK-invoked code.
    plugin.update();
  }
  /** The strip: a click on a band selects its suggestion; elsewhere it seeks. While the loudness line shows, a press moves the line instead. */
  async function heatClicked(ratio: number) {
    if (lineShown()) return;
    const seen = await player.refresh();
    if (!clippable(seen) || !seen.duration || !Number.isFinite(ratio)) return;
    const band = hl.saved && hl.status === "done" && !scan ? bandAt(suggestions(hl.saved).rows, ratio, seen.duration) : null;
    if (band) return selectHighlight(band.id);
    await seekHere(timeAt(ratio, seen.duration), seen).catch((error) => console.error(`[clipexport] highlights: ${message(error)}`));
  }
  /**
   * A drag on the strip seeks as the pointer moves, as the player's seek bar does: a gesture (`player.scrub`) from
   * the drag's first move, each seek conditional on the one before, only the newest target sent while one runs (a fast
   * drag never queues seeks), exact seeks (the player's keyframe-only switch is not available to plugins). A gesture
   * lost to an outside change (another file, a pause elsewhere) ignores the drag's later moves until the next press,
   * as the seek bar does. An open gesture follows the player's state, so it ends as soon as it is no longer needed:
   * after the release once its last seek settled (a bare `end()` would drop that target), when the tab hides and
   * when the plugin stops. Nothing runs between drags.
   */
  let scrubbing: { scrub: Scrub; last: Promise<unknown> } | null = null;
  /** A released drag's gesture, waiting for its last seek: a new press, a hidden tab or the plugin stopping ends it now. */
  let ending: Scrub | null = null;
  function heatScrubbed(ratio: number, first: boolean) {
    if (first) {
      endScrub();
      const state = player.state;
      if (lineShown() || !clippable(state) || !state.duration) return;
      scrubbing = { scrub: player.scrub(), last: Promise.resolve() };
    }
    // The line appeared during the drag (a scan finished, the session's toggle read late): the drag stops seeking.
    if (lineShown()) return endScrub();
    const gesture = scrubbing;
    const duration = player.state.duration;
    if (!gesture || !Number.isFinite(ratio) || !duration) return;
    // Lost (or ended): the drag's later moves do nothing; the next press starts again.
    if (!gesture.scrub.active) return void (scrubbing = null);
    gesture.last = gesture.scrub.seek(timeAt(ratio, duration)).catch((error) => console.error(`[clipexport] highlights: ${message(error)}`));
  }
  /** The drag let go (or its press lost): the gesture ends once its newest seek has landed or was refused. */
  function heatReleased() {
    const gesture = scrubbing;
    scrubbing = null;
    if (!gesture) return;
    ending?.end();
    ending = gesture.scrub;
    void gesture.last.then(() => {
      gesture.scrub.end();
      if (ending === gesture.scrub) ending = null;
    });
  }
  /** A new press, the tab hid, the line shows, or the plugin stops: the gestures, open or ending, end now. */
  function endScrub() {
    scrubbing?.scrub.end();
    scrubbing = null;
    ending?.end();
    ending = null;
  }
  plugin.onDispose(endScrub);

  /**
   * The loudness line (the toggle beside "Scanned …"): on for this session (`plugin.storage.session`, as the typed
   * fields: an idle stop and wake keeps it; a restart of the player turns it off, so the strip seeks by default);
   * where it sits is a setting (`highlightLine`, LU over the average), the same for every video.
   */
  let lineOn = false;
  /** The toggle was used in this run: the session's value, read later, does not override it. */
  let lineSet = false;
  function setLine(on: boolean) {
    lineSet = true;
    if (on === lineOn) return;
    lineOn = on;
    if (on) endScrub();
    void plugin.storage.session.set("lineOn", on).catch(() => {});
  }
  void plugin.storage.session.get<boolean>("lineOn").then(
    (kept) => {
      if (kept !== true || lineSet) return;
      lineOn = true;
      // A drag started before this read stops seeking now that the line shows.
      endScrub();
      plugin.update();
    },
    () => {},
  );
  /** The scan the line is drawn on: the page's kept result with sound, not while a scan runs. */
  const lineScan = () => (lineOn && hl.saved && hl.status === "done" && scan?.key !== hl.key && hl.saved.average !== null ? hl.saved : null);
  const lineShown = () => !!lineScan();
  /**
   * The line let go at this height of the curve's view box (0 top – 100 bottom; the tab holds it to the curve's
   * range, so a press above or below the curve keeps the curve's top or bottom): kept as LU over the average, in tenths.
   */
  function lineReleased(y: number) {
    const saved = lineScan();
    if (!saved || !Number.isFinite(y)) return;
    const lu = Math.round((levelAt(y, curveScale(saved.curve, saved.average!)) - saved.average!) * 10) / 10;
    const next = Math.max(LINE_RANGE.low, Math.min(LINE_RANGE.high, lu));
    if (next === settings.highlightLine) return;
    settings.highlightLine = next;
    store();
  }
  /** The parts of the page's scan louder than the line as drawn (held to the curve's range: a line kept from a louder video sits at this one's top). */
  function lineParts(saved: HighlightScan) {
    const average = saved.average!;
    const scale = curveScale(saved.curve, average);
    return rangesAbove(saved.curve, average, Math.max(scale.low, Math.min(scale.top, average + settings.highlightLine)), saved.duration);
  }
  /** Suggest Parts Above the Line. None over the line: the list stays as it is and the video says so. */
  async function suggestAbove() {
    const saved = lineScan();
    if (!saved) return;
    const parts = lineParts(saved);
    if (!parts.length) return void shown(osd.show("Nothing is louder than the line."));
    await partsAsSuggestions(saved, parts);
  }
  /**
   * The parts become the page's list of parts over the line, shown, beside the scan's own suggestions, which stay
   * (with their added, dismissed and moved marks) for the switch above the list. Made again, the parts replace the
   * last ones and their marks start over; the pictures of parts no longer listed go. Each part is added to the
   * Collection one by one (+, Enter) or with Add All, as a scan's suggestions are.
   */
  async function partsAsSuggestions(saved: HighlightScan, candidates: Candidate[]) {
    const next: HighlightScan = { ...saved, above: { line: settings.highlightLine, candidates, handled: {}, edits: {} }, shown: "above" };
    // What the old object still had to write is in the new one (the scan's marks are carried over).
    if (pendingKeep?.saved === saved) {
      clearTimeout(pendingKeep.timer);
      pendingKeep = null;
    }
    Object.assign(hl, { saved: next, selected: "" });
    await kept.save(next);
    const thumbs = await keptThumbs(next);
    if (hl.saved === next) hl.thumbs = thumbs;
    // Past the file writes: the page changed outside SDK-invoked code.
    plugin.update();
  }
  /** The switch above the list: the scan's own suggestions (false) or the parts over the line (true), each with its marks. */
  function showList(above: boolean) {
    const saved = hl.saved;
    if (!saved?.above || (saved.shown === "above") === above) return;
    if (above) saved.shown = "above";
    else delete saved.shown;
    hl.selected = "";
    keepSoon(saved);
  }
  /**
   * Ranges of the file playing as the last parts of the Collection, in order, as many as fit (the rest is said
   * with the Collection's limit); one file reference for all. `say`: "Added as part N". A range that is a part
   * already is not added again: one alone (`single`: + or Enter) is said with Add Again; Add All says them without it,
   * one by its number, several counted (design clipexport-collection).
   * The ranges handled come back: those added and those in the Collection already.
   */
  async function addRanges<T extends { start: number; end: number }>(ranges: T[], say: boolean, single: boolean): Promise<T[]> {
    if (ui.adding || !ranges.length) return [];
    ui.adding = true; // exclusion before the first await
    try {
      const seen = await player.refresh();
      if (!clippable(seen)) throw new Failure(tabMode(seen) === "local" ? "needDuration" : "addLocal");
      // The suggestions are the page's file's: another file playing now is not theirs.
      if (seen.sourceId !== hl.sourceId) throw new Failure("changed");
      // Full: only ranges that look like parts already go on (they are handled); for the rest no reference is asked for.
      const known = fileKey(seen);
      if (collection.full() && !ranges.some((range) => rangeIn(collection.parts, known, range.start, range.end, seen.duration).added)) throw new Failure("collectionFull");
      const { token, added, already } = await serial(async () => {
        const file = await plugin.media.sources.remember({ ifCurrent: seen }).catch((error) => {
          throw sourceError(error);
        });
        tokenBySource.set(seen.sourceId, file.token);
        const made: { range: T; part: Part }[] = [];
        const there: { range: T; number: number }[] = [];
        for (const range of ranges) {
          const { added: number } = rangeIn(collection.parts, { token: file.token, name: file.name }, range.start, range.end, file.duration);
          if (number) there.push({ range, number });
          else if (!collection.full()) made.push({ range, part: collection.add({ token: file.token, name: file.name, start: range.start, end: Math.min(range.end, file.duration || range.end) }, settings.newTransition) });
        }
        return { token: file.token, added: made, already: there };
      });
      if (say && added.length) shown(osd.show("Added as part {}", [collection.parts.length]));
      if (single && ranges.length === 1 && already.length === 1) offerAgain(seen.sourceId, already[0]!.range, already[0]!.number);
      else if (already.length) {
        // Add All (a batch, also of one): no Add Again; one of them is said as one.
        if (already.length === 1) shown(osd.show("Already in the Collection as part {}", [already[0]!.number]));
        else {
          // TRANSLATORS: {} is how many suggestions (2 or more) Add All did not add because they were parts already.
          shown(osd.show("{} were already in the Collection", [already.length]));
        }
      }
      if (added.length + already.length < ranges.length) sayProblem({ reason: "collectionFull", raw: "" });
      // A file no part names keeps no reference.
      if (!added.length) void forgetUnused([token]);
      plugin.update();
      void recheck();
      // One frame capture at a time; the file's bit rate is read once for all its parts.
      for (const { part } of added) thumbQueue = thumbQueue.then(() => (disposed ? undefined : partThumbnail(part, seen)));
      const first = added[0]?.part;
      if (first) {
        void partBitrate(first, seen.source).then(() => {
          const bitrate = collection.find(first.id)?.bitrate;
          if (bitrate) for (const { part } of added.slice(1)) if (collection.find(part.id)) collection.update(part, { bitrate });
        });
      }
      return [...added, ...already].map(({ range }) => range);
    } catch (error) {
      sayProblem(problemOf(error));
      return [];
    } finally {
      ui.adding = false;
    }
  }
  let thumbQueue: Promise<void> = Promise.resolve();
  /** Deactivated: frame captures still queued do not start. */
  let disposed = false;
  plugin.onDispose(() => void (disposed = true));
  /** The strip's paths as last sent: the same object while they are the same, so a playhead tick sends only the playhead. */
  let heatSent = { curve: "", bands: "", picked: "", seconds: 0 };
  const heatOf = (next: typeof heatSent) => (Object.entries(next).every(([key, value]) => heatSent[key as keyof typeof heatSent] === value) ? heatSent : (heatSent = next));

  /**
   * A row's kind (its strongest sound, "loud" for a loud moment alone) and second sound ("Laughter + applause"), the
   * meter's bars (1–3) and each named sound's strength (the tooltip's words).
   */
  function kindsOf(row: Candidate) {
    const [first, second] = ranked(row.sounds);
    if (!first) return { kind: "loud", kind2: "", level: loudStrength(row.peak), level1: 0, level2: 0 };
    const level1 = strengthOf(row.sounds![first]!);
    return { kind: first, kind2: second ?? "", level: level1, level1, level2: second ? strengthOf(row.sounds![second]!) : 0 };
  }
  /** The Highlights page: its state, the strip, the rows; the sub-tab's count. */
  function highlightView(state: PlayerState) {
    const view = highlightsFor(state);
    const empty = {
      state: "none", name: "", duration: "", percent: 0, left: -1, scanned: 0, loudness: true, first: false, reason: "", raw: "", count: COUNTS.indexOf(settings.highlightCount as never), remaining: 0, total: 0, length: "", picked: -1,
      "only-loud": false, lines: false, above: false, ...modelView(),
    };
    if (!view || !state.duration) return { highlights: empty, heat: heatOf({ curve: "", bands: "", picked: "", seconds: 0 }), head: -1, line: -1, highlightRows: [], regions: [] as Candidate[] };
    const duration = state.duration;
    const head = state.position !== null ? Math.max(0, Math.min(1, state.position / duration)) : -1;
    const running = scan && scan.key === view.key ? scan : null;
    const saved = view.status === "done" ? view.saved : null;
    const { rows, picked, dismissed } = saved ? suggestions(saved) : { rows: [] as Candidate[], picked: 0, dismissed: [] as string[] };
    let curve = "";
    if (running) curve = curvePath(running.curve, running.average, duration, running.done);
    else if (saved) {
      if (curveFor?.saved !== saved) curveFor = { saved, path: curvePath(saved.curve, saved.average, saved.duration) };
      curve = curveFor.path;
    }
    const selected = rows.find((row) => row.id === view.selected);
    const others = rows.filter((row) => row !== selected);
    // Time left from the measured rate (as the export card), once a window is done.
    const spent = running ? (Date.now() - running.started) / 1000 : 0;
    const left = running && running.done > 0 && spent >= 1.5 ? Math.max(1, Math.round(((running.duration - running.done) * spent) / running.done / 60)) : -1;
    const narrowTimes = (row: Candidate) => `${short(row.start, false)} – ${short(row.end, false)}`;
    return {
      highlights: {
        ...empty,
        state: running ? "scanning" : saved && !listOf(saved).candidates.length ? "nothing" : view.status,
        // The parts over the line were made (the switch shows), and they are the list shown.
        lines: !running && !!saved?.above,
        above: !running && !!saved && listOf(saved) === saved.above,
        name: basename(view.path),
        // As the Range card shows it.
        duration: clock(duration),
        percent: running ? Math.min(100, Math.floor((running.done / running.duration) * 100)) : 0,
        left,
        scanned: saved ? minutesSince(saved.scanned) : 0,
        loudness: saved?.mode !== "sounds",
        // R4: the model found no sound that stands out, only loud moments.
        "only-loud": saved?.mode === "sounds" && listOf(saved) === saved && rows.length > 0 && !saved.candidates.some((candidate) => candidate.sounds),
        first: view.first,
        reason: view.problem.reason,
        raw: view.problem.raw.slice(0, 200),
        remaining: rows.length,
        total: picked,
        length: lengthText(rows.reduce((sum, row) => sum + (row.end - row.start), 0)),
        // The selected row's place in the list (Up and Down keep it in view); -1 none.
        picked: selected && !running ? rows.indexOf(selected) : -1,
      },
      heat: heatOf({ curve, bands: running ? "" : bandsPath(others, duration), picked: selected && !running ? bandsPath([selected], duration) : "", seconds: Math.round(duration) }),
      // Its own property: a position tick sends this number, not the strip's paths.
      head,
      highlightRows: running ? [] : [
        ...rows.map((row, index) => ({
          id: row.id,
          range: `${short(row.start)} – ${short(row.end)}`,
          brief: narrowTimes(row),
          badge: (row.end - row.start).toFixed(1),
          ...kindsOf(row),
          lu: String(Math.round(row.peak)),
          selected: row === selected,
          // Asked for only while the page shows and the row is in view (one ffmpeg run at a time); the icon meanwhile.
          thumb: highlightThumb(row, settings.page === "highlights" && inView(index)),
          restore: 0,
        })),
        // Restore N dismissed: the list's last row (a row of the same ListView), while any is dismissed.
        ...(dismissed.length ? [{ id: "restore", range: "", brief: "", badge: "", kind: "", kind2: "", level: 0, level1: 0, level2: 0, lu: "", selected: false, thumb: null, restore: dismissed.length }] : []),
      ],
      regions: running ? [] : others,
      // The loudness line's height in the curve's view box (0 top – 100 bottom); -1 while it is off.
      line: (() => {
        const lined = lineScan();
        return lined ? lineY(lined.average! + settings.highlightLine, curveScale(lined.curve, lined.average!)) : -1;
      })(),
    };
  }

  // ---------------------------------------------------------------- the tab
  // A short title: the default sidebar width shows it whole beside Playlist and Chapters.
  const panel: Panel = plugin.panels.mount("sidebar", "ui/tab.slint", { title: "Clip Export" });
  const keyOf = (id: CommandId | "clip.last") => plugin.commands.keys(id)[0] ?? "";
  /** The source the example name uses: the playing file while the tab shows (read then only), else a sample name. */
  let lastSource: string | null = null;
  const shownSource = () => lastSource ?? "video.mp4";
  /** Whether the tab was on screen at the last pass; a timer refreshes the rows meanwhile. */
  let live = false;
  let ticker: ReturnType<typeof setInterval> | undefined;
  /** The player's state followed while the tab shows (`follow`). */
  let feed: StateStream | null = null;
  plugin.onDispose(() => clearInterval(ticker));
  /**
   * The tab's values. What it shows of the player's state is read only while
   * the tab is on screen (lazy activation): a background tab reads no player
   * state, so nothing keeps the plugin running while idle. The rest reads no
   * player state (cheap; no subscription).
   */
  panel.bind(() => {
    // A passive read (the player mirrors the layout to a running plugin; nothing is held): the tab came or went.
    const state = panel.state;
    const showing = followed(state);
    if (showing !== live) queueMicrotask(() => follow(panel.state));
    return {
      ...(showing ? liveProps() : {}),
      keys: {
        clip: keyOf("clip.export"), last: keyOf("clip.last"), panel: keyOf("clip.panel"),
        start: keyOf("clip.start"), end: keyOf("clip.end"), add: keyOf("clip.collectionAdd"), merge: keyOf("clip.collectionExport"), remove: keyOf("clip.collectionRemove"),
        highlights: keyOf("clip.highlights"),
      },
      ...collectionView(),
      collectionPreview: `${renderName(settings.collectionTemplate, { source: shownSource(), start: 242.3, end: 259, now: new Date(), n: sequence + 1 }, COLLECTION_TEMPLATE)}${extensionOf(animatedNow())}`,
      support: { fast: support.fastCut, encode: support.encodeOptions, progress: support.progress },
      // The Output: 0 Fast, 1 Precise, 2 GIF, 3 WebP.
      methodIndex: OUTPUTS.indexOf(outputNow()),
      audioIndex: form.audioIndex,
      processed: form.processed,
      burn: form.burn,
      presetIndex: (() => {
        const preset = presetOf(settings.encode);
        // Custom comes after the presets in the Quality chooser.
        return preset === "custom" ? PRESETS.length : PRESETS.indexOf(preset);
      })(),
      // The line under the Output while GIF or WebP is chosen: the encoder's own numbers.
      gifSpec: { ...ANIMATED.gif, seconds: MAX_ANIMATED_SECONDS },
      webpSpec: { ...ANIMATED.webp, seconds: MAX_ANIMATED_SECONDS },
      encCrf: settings.encode.crf,
      encSource: settings.encode.rate === "source",
      encSpeed: SPEEDS.indexOf(settings.encode.speed),
      encHeight: HEIGHTS.indexOf(settings.encode.height),
      encFps: RATES.indexOf(settings.encode.fps),
      encAudio: AUDIO_RATES.indexOf(settings.encode.audio),
      advancedOpen: settings.advancedOpen,
      lastSeconds: settings.lastSeconds,
      lastIndex: (LAST_SECONDS as readonly number[]).indexOf(settings.lastSeconds),
      clipBusy: ui.clipBusy,
      queueFull: tasks.full(),
      clipStatus: ui.clipStatus,
      card: card(),
      results: resultRows(),
      resultsStatus: ui.resultsStatus,
      folder: settings.folder,
      besideMedia: settings.besideMedia,
      preview: `${renderName(settings.template, { source: shownSource(), start: 242.3, end: 259, now: new Date(), n: sequence + 1 })}${extensionOf(animatedNow())}`,
      page: PAGES.indexOf(settings.page),
      listFocus: ui.listFocus,
      reveal: ui.reveal,
      unseen,
    };
  });

  /** The part of the tab that reads the player's state; read only while the tab shows. */
  function liveProps() {
    const state = player.state;
    // A new source while the tab shows: the old file's marks go (written to the tab's own fields after this pass).
    if (marksFor(state)) queueMicrotask(() => panel.set({ clipStart: form.start, clipEnd: form.end }));
    lastSource = isLocal(state.source) ? state.source : null;
    const ab = abRange(state);
    const view = clipView(state);
    const found = highlightView(state);
    // R3: the clip's range on the seek bar while the tab shows (taken away when it goes, in `follow`); the
    // suggestions left as dim bands while the Highlights page shows.
    marker.set(view.span, settings.page === "highlights" ? found.regions : []);
    return {
      highlights: found.highlights,
      heat: found.heat,
      heatHead: found.head,
      heatLine: found.line,
      lineOn,
      highlightRows: found.highlightRows,
      mode: tabMode(state),
      canClip: clippable(state),
      audioLabels: audioChoices(state, text).labels,
      ab: { shown: !!ab, a: ab ? clock(ab.start) : "", b: ab ? clock(ab.end) : "" },
      canLast: clippable(state) && (state.position ?? 0) >= 0.1,
      folderShown: shownFolder(state.source),
      fieldError: view.error,
      errorField: view.field,
      note: view.note,
      timeline: view.timeline,
      estimate: view.estimate,
      clipName: view.name,
      addFrom: addFrom(state),
    };
  }
  /**
   * The Range card's file and + Add: the file playing, its duration, the marked range's length, whether it can be
   * added; whether it is a part already (`added`, the part's number) or overlaps one (`overlaps`). Worked out from the
   * file playing, the Range and the parts on every pass: nothing is kept, so a removal, Clear and Undo, a reorder,
   * another file or a restart show at once.
   */
  function addFrom(state: PlayerState) {
    const range = typedRange();
    const can = clippable(state);
    const where = can && !("error" in range) ? rangeIn(collection.parts, fileKey(state), range.start, range.end, state.duration) : { added: 0, overlaps: 0 };
    return {
      ...where,
      can,
      // A stream's name too (shown greyed beside why it cannot be added); a plugin's picture has none.
      // The file's name; a stream has no title in the public API (its address's last segment says nothing, "watch"), so none.
      name: can && lastSource ? basename(lastSource) : "",
      duration: state.duration && Number.isFinite(state.duration) ? clock(state.duration) : "",
      length: can && !("error" in range) ? (range.end - range.start).toFixed(1) : "",
      next: collection.parts.length + 1,
      full: collection.full(),
    };
  }
  /** The tab came on screen or went: what only matters while it shows starts or stops. */
  function follow(state: PanelState | null) {
    const on = followed(state);
    if (on === live) return;
    live = on;
    clearInterval(ticker);
    // What the tab shows of the player's state follows it while the tab shows, and only then: a stream (each of
    // its calls brings the state and an update pass), stopped when the tab goes.
    feed?.stop();
    feed = on ? player.stream(() => {}) : null;
    if (on) {
      if (settings.page === "results") unseen = 0;
      void recheck();
      void tidy();
      // Rows say "1 min ago" and the card counts seconds: refresh them while the tab shows.
      ticker = setInterval(() => plugin.update(), 1000);
      ticker.unref?.();
      void results.check().then((changed) => changed && plugin.update());
      probeSoon();
    } else {
      marker.set(null);
      ui.picker = "";
      // A drag cannot go on in a hidden tab; its gesture would keep the player's state followed.
      endScrub();
      // What the user typed, written back for the next build of the tab (the player may rebuild it from the last values).
      panel.set({ clipStart: form.start, clipEnd: form.end });
    }
  }
  // Not `panel.onChange`: a listener of the panel would keep the plugin running while idle (lazy activation). The
  // layout event keeps nothing running (the SDK takes it into `panel.state` first) and starts the plugin from standby.
  player.on("layout.changed", () => follow(panel.state));
  void panel.ready.then(
    () => follow(panel.state),
    (error) => console.error(`[clipexport] the tab did not mount: ${message(error)}`),
  );
  /** The sub-tab shown, remembered; showing Results clears its badge. */
  function setPage(index: number) {
    const page = PAGES[index];
    if (!Number.isInteger(index) || !page) return;
    if (page === "results") unseen = 0;
    if (settings.page === page) return;
    // A selection is the Clip page's (its Collection): another page in front leaves nothing for Delete to remove.
    selected = null;
    settings.page = page;
    // The picker belongs to the Clip page's Collection.
    ui.picker = "";
    store();
  }
  /** Show the tab at a page; when it cannot open, the keys keep working. */
  async function showTab(page: Page) {
    setPage(PAGES.indexOf(page));
    try {
      await panel.show();
    } catch (error) {
      console.error(`[clipexport] the tab could not open: ${message(error)}`);
      shown(osd.show("The Clip Export tab could not open."));
    }
  }
  const tabShown = () => followed(panel.state);

  // The fields the tab owns are written by the plugin only on these actions.
  panel.set({ clipStart: form.start, clipEnd: form.end, template: settings.template, collectionTemplate: settings.collectionTemplate });
  /** The typed fields survive standby (session storage), as the tab's view must. */
  let formTimer: ReturnType<typeof setTimeout> | undefined;
  function rememberForm() {
    clearTimeout(formTimer);
    formTimer = setTimeout(() => void plugin.storage.session.set("form", { ...form }).catch(() => {}), 500);
    formTimer.unref?.();
  }
  plugin.onDispose(() => clearTimeout(formTimer));
  void plugin.storage.session.get<Partial<Form>>("form").then(
    (kept) => {
      if (!kept || typeof kept !== "object") return;
      for (const key of ["start", "end", "autoStart", "autoEnd"] as const) if (typeof kept[key] === "string") form[key] = kept[key];
      if (Number.isInteger(kept.audioIndex)) form.audioIndex = kept.audioIndex!;
      for (const key of ["processed", "burn"] as const) if (typeof kept[key] === "boolean") form[key] = kept[key];
      if (Number.isInteger(kept.sourceId)) form.sourceId = kept.sourceId!;
      panel.set({ clipStart: form.start, clipEnd: form.end });
      plugin.update();
    },
    () => {},
  );

  const on = (name: string, run: (...args: never[]) => unknown) => panel.on(name, run as (...args: unknown[]) => unknown);
  on("setPage", (index: number) => setPage(Number(index)));
  // Clip
  on("setMethod", (index: number) => {
    // The user's own pick: the note that a transition switched the method goes.
    ui.switched = false;
    setOutput(OUTPUTS[Number(index)]!);
  });
  on("clipEdited", (start: string, end: string) => {
    // Typed while the tab shows the source playing: the marks are its.
    Object.assign(form, { start: String(start), end: String(end), sourceId: player.state.sourceId });
    rememberForm();
    probeSoon();
    followRange();
  });
  on("clipNow", async (field: string) => {
    const position = (await player.refresh()).position ?? 0;
    setRange(field === "end" ? { end: position } : { start: position });
  });
  on("useAb", () => {
    const ab = abRange(player.state);
    if (!ab) return void (ui.clipStatus = status("error", { reason: "noLoop" }));
    setRange(ab);
  });
  on("last", () => exportLast());
  on("setAudio", (index: number) => {
    form.audioIndex = Math.max(0, Math.round(Number(index)));
    rememberForm();
  });
  on("setProcessed", (value: boolean) => {
    form.processed = value === true;
    rememberForm();
  });
  on("setBurn", (value: boolean) => {
    form.burn = value === true;
    rememberForm();
  });
  on("setPreset", (index: number) => {
    const preset = PRESETS[Number(index)];
    if (preset) setEncode({ ...PRESET_ENCODE[preset] });
  });
  on("setEncode", (field: string, value: number) => {
    // GIF and WebP have a fixed encoding: the tab hides these rows for them, so an event now is a stale one.
    if (animatedNow()) return;
    const next = { ...settings.encode };
    const n = Math.round(Number(value));
    // Moving the quality number leaves "Same as source" for a quality level.
    if (field === "crf") Object.assign(next, { crf: crfOf(n), rate: "crf" });
    else if (field === "speed" && SPEEDS[n]) next.speed = SPEEDS[n]!;
    else if (field === "height" && HEIGHTS[n] !== undefined) next.height = HEIGHTS[n]!;
    else if (field === "fps" && RATES[n] !== undefined) next.fps = RATES[n]!;
    else if (field === "audio" && AUDIO_RATES[n] !== undefined) next.audio = AUDIO_RATES[n]!;
    else return;
    setEncode(next);
  });
  on("resetEncode", () => setEncode({ ...PRESET_ENCODE.high }));
  on("setAdvancedOpen", (open: boolean) => setFlag("advancedOpen", open === true));
  on("exportClip", (start: string, end: string) => exportClip(String(start), String(end), false));
  on("exportAs", (start: string, end: string) => exportClip(String(start), String(end), true));
  // Results
  const onRow = (name: string, action: (id: string) => unknown) =>
    on(name, async (id: string) => {
      try {
        ui.resultsStatus = status();
        await action(String(id));
      } catch (error) {
        ui.resultsStatus = errorStatus(error);
      }
    });
  const taskOf = (id: string) => (id.startsWith("t") ? tasks.find(id.slice(1)) : undefined);
  /** A result's file, or the reason it cannot be used. */
  async function existing(id: string) {
    const item = results.find(id);
    if (!item) throw new Failure("noOutput");
    if (!(await stat(item.path).catch(() => null))) {
      results.gone.add(item.id);
      throw new Failure("folderGone");
    }
    return item;
  }
  onRow("cancelTask", async (id) => {
    const task = taskOf(id);
    if (task) await tasks.cancel(task);
  });
  onRow("retryTask", async (id) => {
    const task = taskOf(id);
    if (!task || !terminal(task) || task.status === "completed") return;
    await exporter.retry(task);
    await tasks.forget(task);
    ui.resultsStatus = status("restarted");
  });
  onRow("openResult", async (id) => {
    const item = await existing(id);
    await plugin.system.openPath(item.path).catch(() => {
      throw new Failure("cannotOpen");
    });
  });
  onRow("revealResult", async (id) => {
    const item = await existing(id);
    await plugin.system.reveal(item.path);
  });
  onRow("removeResult", async (id) => {
    const task = taskOf(id);
    if (task) return tasks.forget(task);
    const item = results.remove(id);
    if (item) dropThumb(item);
  });
  on("clearFinished", async () => {
    for (const task of tasks.list.filter(terminal)) await tasks.forget(task);
    results.clear().forEach(dropThumb);
  });
  on("openFolder", () => openFolder().catch((error) => (ui.resultsStatus = errorStatus(error))));
  // Settings
  on("pickFolder", chooseFolder);
  on("setBesideMedia", (value: boolean) => setFlag("besideMedia", value === true));
  on("templateEdited", (value: string) => {
    // An empty template is kept empty in the field while typing; names use the default meanwhile.
    settings.template = normalTemplate(value);
    store();
  });
  on("insertVariable", (variable: string) => {
    settings.template = insertVariable(settings.template, String(variable));
    store();
    panel.set({ template: settings.template });
  });
  on("resetTemplate", () => {
    settings.template = DEFAULT_TEMPLATE;
    store();
    panel.set({ template: settings.template });
  });
  on("setLastSeconds", (index: number) => {
    const next = lastSeconds(LAST_SECONDS[Number(index)]);
    if (next === settings.lastSeconds) return;
    settings.lastSeconds = next;
    store();
    void retitleLast();
  });
  // Collection
  /** A Collection action from the tab: its problem is said on screen (the page's red line is for what blocks the export). */
  const onPart = (name: string, action: (...args: string[]) => unknown) =>
    on(name, async (...args: unknown[]) => {
      try {
        await action(...args.map(String));
      } catch (error) {
        sayProblem(problemOf(error));
      }
    });
  on("addPart", (start: string, end: string) => addPart(false, { start: String(start), end: String(end) }));
  onPart("removePart", (id) => removePart(id));
  onPart("movePart", (id, to) => {
    if (collection.move(id, Number(to))) void recheck();
  });
  on("selectPart", (id: string) => {
    selected = collection.find(String(id)) ? String(id) : null;
  });
  on("clearParts", () => clearCollection());
  onPart("locatePart", (id) => locatePart(id));
  onPart("previewPart", (id) => previewPart(id));
  on("exportMerged", () => exportCollection(false));
  on("exportMergedAs", () => exportCollection(true));
  // Transitions: the picker of a junction opens and closes; a pick applies at once.
  on("openJoin", (id: string) => {
    // Any junction above the last part, in Fast too (a transition picked there switches to Precise); the tab shows
    // the popup when the serial changes, so a refused open shows nothing.
    const index = collection.indexOf(String(id));
    if (index < 0 || index >= collection.parts.length - 1) return;
    ui.picker = String(id);
    ui.pickerSerial++;
  });
  on("closeJoin", () => void (ui.picker = ""));
  on("setTransition", (id: string, kind: string, dir: string, duration: string) => setTransition(String(id), String(kind), String(dir), String(duration)));
  on("applyAll", (id: string) => applyToAll(String(id)));
  on("collectionTemplateEdited", (value: string) => {
    settings.collectionTemplate = normalTemplate(value, COLLECTION_TEMPLATE);
    store();
  });
  on("insertCollectionVariable", (variable: string) => {
    settings.collectionTemplate = insertVariable(settings.collectionTemplate, String(variable));
    store();
    panel.set({ collectionTemplate: settings.collectionTemplate });
  });
  on("resetCollectionTemplate", () => {
    settings.collectionTemplate = COLLECTION_TEMPLATE;
    store();
    panel.set({ collectionTemplate: settings.collectionTemplate });
  });
  // Highlights
  on("findHighlights", () => findHighlights());
  // Loudness Only (F1, F3–F5, the model failing): a scan without the model; Find Highlights (the command) then does the same.
  on("loudnessOnly", () => {
    if (!settings.highlightLoudness) {
      settings.highlightLoudness = true;
      store();
    }
    return findHighlights("loudness");
  });
  on("downloadModel", () => downloadModel());
  on("cancelDownload", () => soundModel.cancel());
  on("removeModel", () => removeModel());
  on("cancelScan", () => cancelScan());
  on("setHighlightCount", (index: number) => {
    const count = COUNTS[Number(index)];
    if (!count || settings.highlightCount === count) return;
    settings.highlightCount = count;
    store();
  });
  on("selectHighlight", (id: string) => selectHighlight(String(id)));
  on("playHighlight", (id: string) => selectHighlight(String(id), true));
  on("addHighlight", (id: string) => addHighlights([String(id)]));
  on("dismissHighlight", (id: string) => dismissHighlight(String(id)));
  on("addAllHighlights", () => addHighlights(hl.saved ? suggestions(hl.saved).rows.map((row) => row.id) : [], true));
  on("restoreHighlights", () => restoreHighlights());
  // Delete while the list has the focus.
  on("dismissSelected", () => handleSelected("dismiss"));
  // Up and Down while the list has the focus (the tab's own keys: -1 or 1).
  on("stepHighlight", (step: number) => stepHighlight(Number(step)));
  on("heatClicked", (ratio: number) => heatClicked(Number(ratio)));
  on("heatScrubbed", (ratio: number, first: boolean) => heatScrubbed(Number(ratio), first === true));
  on("heatReleased", () => heatReleased());
  // The loudness line: the toggle, the line let go, Suggest Parts Above the Line.
  on("setLine", (on: boolean) => setLine(on === true));
  on("lineReleased", (y: number) => lineReleased(Number(y)));
  on("suggestAbove", () => suggestAbove());
  on("showList", (above: boolean) => showList(above === true));
  // The list's rows on screen changed (a scroll past a row, another height): the rows come in view ask for pictures.
  on("highlightsSeen", (first: number, count: number) => {
    const next = { first: Math.max(0, Math.floor(Number(first)) || 0), count: Math.max(1, Math.min(40, Math.ceil(Number(count)) || 1)) };
    if (next.first !== hlSeen.first || next.count !== hlSeen.count) hlSeen = next;
  });
  on("focusChanged", (focused: boolean) => panel.setInteraction({ focused: focused === true }));
  plugin.onError((error) => {
    console.error(`[clipexport] ${error.message}`);
    ui.resultsStatus = errorStatus(error);
  });

  // ---------------------------------------------------------------- commands
  /**
   * A video to export as a condition the player evaluates (`plugin.when`):
   * the menu and the keys follow playback without this plugin running. The
   * player shows the reason only while the condition is false.
   */
  const { when } = plugin;
  const canExport = { enabled: when.can("snapshot").and(when.phase("ready", "ended"), when.stream.not()), reason: "Nothing to export" as const };
  /** The options besides id, path, title, order and run; `reason` is typed so that extract finds its text. */
  type Extra = Omit<CommandOptions, "id" | "path" | "title" | "order" | "run" | "reason" | "category"> & { reason?: "Nothing to export" };
  /** Where an option's control lives now: the tab. */
  const inTab = { home: "clip.panel" };
  const inSettings = { home: "clip.settings" };
  // The command palette shows "Category: Title"; every command of this plugin is an export.
  const entry = (id: CommandId, order: number, run: () => unknown, extra: Extra = {}) =>
    id === "clip.open"
      ? plugin.commands.add({ id, path: ["@video", TITLE[id]], order, run, category: "Export", ...extra })
      : plugin.commands.add({ id, title: TITLE[id], order, run, category: "Export", ...extra });
  /**
   * Export Clip… (Video ▸): opens the tab at its Clip page and never exports.
   * A range the user has not typed is set to the position → +10 s.
   */
  async function openClip() {
    const seen = await player.refresh();
    marksFor(seen);
    // Cleared above when they were another file's; the user's own range stays as typed (nothing written over it).
    if (!typedByUser()) setRange(defaultRange(seen.position, seen.duration), true);
    await showTab("clip");
  }
  entry("clip.open", 470, openClip, { group: "clip-export" });
  /**
   * Export Clip Range (Ctrl+Shift+E, the Export button's key): exports the
   * tab's range into the clip folder; a failure is said on screen. With no
   * range yet it opens the Clip page instead.
   */
  entry("clip.export", 471, async () => {
    // Another file's marks are not this one's: with none for this file the key opens the Clip page.
    if (marksFor(await player.refresh())) panel.set({ clipStart: form.start, clipEnd: form.end });
    if (!form.start.trim() && !form.end.trim()) return openClip();
    await exportClip(form.start, form.end, false, true);
  }, { bindings: ["Ctrl+Shift+E"], ...inTab, ...canExport });
  // Shows the tab, or hides the sidebar when the tab is in front (as F6 does for the playlist). No default key.
  entry("clip.panel", 472, async () => {
    try {
      await panel.toggle();
    } catch (error) {
      console.error(`[clipexport] the tab could not open: ${message(error)}`);
      shown(osd.show("The Clip Export tab could not open."));
    }
  }, { checked: () => (panel.state?.preferred ?? false) && (panel.state?.active ?? false) });
  entry("clip.tasks", 473, () => showTab("results"));
  entry("clip.settings", 474, () => showTab("settings"));
  entry("clip.folder", 475, chooseFolder, inSettings);
  entry("clip.openFolder", 476, () => openFolder().catch((error) => sayProblem(problemOf(error))));
  /**
   * The button of a finished export's message (R5) and a palette command: it
   * acts on the newest result. The same is in the tab's Results.
   */
  entry("clip.revealLast", 477, async () => {
    try {
      const item = results.list[0];
      if (!item) throw new Failure("noOutput");
      await plugin.system.reveal((await existing(item.id)).path);
    } catch (error) {
      sayProblem(problemOf(error));
    }
  }, { home: "clip.tasks" });
  entry("clip.start", 478, async () => {
    const position = (await player.refresh()).position ?? 0;
    setRange({ start: position });
    shown(osd.show("Clip start: {}", [clock(position)]));
  }, { ...inTab, ...canExport });
  entry("clip.end", 479, async () => {
    const position = (await player.refresh()).position ?? 0;
    setRange({ end: position });
    shown(osd.show("Clip end: {}", [clock(position)]));
  }, { ...inTab, ...canExport });
  // The Collection (no default keys yet: design question Q1; the key caps follow the user's own bindings).
  const inCollection = { home: "clip.collection" };
  /** Add Range to Collection: the Clip page's Start and End of the file playing, as the last part; playback does not change. */
  entry("clip.collectionAdd", 481, () => addPart(true), { ...inCollection, ...canExport });
  /** Show Collection: the Clip page, its list focused and scrolled into view (the Collection is a section of that page). */
  entry("clip.collection", 482, async () => {
    await showTab("clip");
    // After the tab is shown: a tab built by this show gets the new value as a change, which is what scrolls.
    ui.listFocus++;
    plugin.update();
  });
  /** Export Collection: Export Merged, into the clip folder; a problem is said on screen. */
  entry("clip.collectionExport", 483, () => exportCollection(false, true), inCollection);
  entry("clip.collectionClear", 484, clearCollection, inCollection);
  /** The Undo button of the "Collection cleared" message (an OSD button runs a command), while Undo is offered. */
  entry("clip.collectionUndo", 485, undoClear, { ...inCollection, enabled: () => !!undo });
  /** Delete while the list has the keyboard focus (a key of the panel's content, `focus: "panel"`). */
  /** The Undo button of the "applied to every join" message (an OSD button runs a command), while Undo is offered. */
  entry("clip.collectionUndoApply", 487, undoApply, { ...inCollection, enabled: () => !!applyUndo });
  /** The Add Again button of "Already in the Collection as part N" (an OSD button runs a command), while it is offered. */
  entry("clip.collectionAddAgain", 492, addAgain, { ...inCollection, enabled: () => !!offered });
  entry("clip.collectionRemove", 486, removeSelected, { ...inCollection, bindings: ["Delete"], focus: "panel", enabled: () => !!selected && collectionShown() });
  /**
   * Find Highlights: the Highlights page; a file not scanned yet (or changed since) is scanned. A scan
   * starts only on this command or the page's button, never by itself.
   */
  entry("clip.highlights", 488, async () => {
    await showTab("highlights");
    const seen = await player.refresh();
    const view = highlightsFor(seen);
    if (!view || scan?.key === view.key) return;
    // The read of its kept scan that showing the page started.
    await view.loading;
    // Without the model (and no Loudness Only chosen) the page shows the download (F1): the command never downloads.
    if (model.state !== "installed" && !settings.highlightLoudness) return;
    if (hl.key === view.key && ["ready", "changed", "error"].includes(hl.status)) await findHighlights();
  }, inTab);
  /**
   * Enter while the Highlights list has the keyboard focus (a key of the panel's content, `focus: "panel"`, as Delete
   * in the Collection). Delete is the list's own key (the tab calls `dismissSelected`): a second default Delete in the
   * panel would be a binding conflict with Remove from Collection; Dismiss Highlight takes a key the user gives it.
   */
  const inHighlights = { home: "clip.highlights", focus: "panel" as const, enabled: () => !!hl.selected && reviewing() };
  entry("clip.highlightAdd", 489, () => handleSelected("add"), { ...inHighlights, bindings: ["Enter"] });
  entry("clip.highlightDismiss", 490, () => handleSelected("dismiss"), inHighlights);
  /**
   * Show Highlights: the Highlights page of the file playing, as it is; nothing is scanned. The Show button of
   * "N highlights found" runs it: the scanned file's results while it plays, and no scan of a file opened since.
   */
  entry("clip.highlightsShow", 491, () => showTab("highlights"), { home: "clip.highlights" });
  /**
   * Export Last N Seconds (Ctrl+Shift+R): its title states the length the
   * user chose in Settings, so the command is declared again when it changes
   * (same id: the user's keys stay).
   */
  const addLast = () =>
    plugin.commands.add({
      id: "clip.last",
      // TRANSLATORS: {} is 10, 30, 60 or 120.
      title: text("Export Last {} Seconds", [settings.lastSeconds]),
      category: "Export",
      order: 480,
      bindings: ["Ctrl+Shift+R"],
      home: "clip.panel",
      run: () => exportLast(),
      ...canExport,
    });
  let lastCommand = addLast();
  async function retitleLast() {
    await lastCommand.dispose();
    lastCommand = addLast();
  }

  // Leaving the tab keeps tasks running; deactivation cancels them (the SDK releases jobs and snapshots).
  plugin.onDispose(async () => {
    exporter.stop();
    await tasks.stop();
  });
}
