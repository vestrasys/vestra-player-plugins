import { fileURLToPath } from "node:url";
import type { ImageRef, Plugin, StateStream, TextValue } from "@vestra-player/sdk";
import { Background, type Checks } from "./checks.ts";
import { type Channel, keyOf } from "./data.ts";
import type { Health } from "./health.ts";
import { categoryNames, type Country, countryNames, countryOf, englishCountryNames, findCountries } from "./names.ts";
import { FAVOURITES, type Filter, select } from "./search.ts";
import type { ChannelStore } from "./store.ts";

/** Logos kept for the rows around the view: row `i` looks in slot `i mod LOGO_SLOTS` (sidebar.slint has the same number). */
export const LOGO_SLOTS = 96;
/** About twice the drawn width (40 px), decoded. */
export const LOGO_SIDE = 96;
/** Downloads at once, and pictures kept ready to be shown again. */
const LOGOS_AT_ONCE = 4;
const LOGOS_KEPT = 400;
/** The picture of an empty slot: transparent, never drawn. */
const BLANK = fileURLToPath(new URL("./assets/blank.png", import.meta.url));
const MAX_FAVOURITES = 5000;

/** Times of the panel, in ms. */
export const PANEL = {
  /** The list follows the search box this long after the last key. */
  search: 120,
  /** The box's text is written back (for the next time the player makes the panel) once typing has ended. */
  echo: 800,
  /** Rows must stay in view this long before their logos are fetched. */
  logos: 200,
};

/** One row, plain values only: the player updates a changed row in place, so a double-click in progress survives. */
export type Row = {
  readonly key: string;
  readonly name: string;
  /** Shown in the place of a logo. */
  readonly letter: string;
  /** Country and quality. */
  readonly detail: string;
  readonly favourite: boolean;
  /** Its sources failed repeatedly: dimmed. */
  readonly failed: boolean;
};

/** What the tab shows, kept through standby (session storage). */
interface Kept extends Filter {
  selected: string;
  scroll: number;
}
const isKept = (value: unknown): value is Kept => {
  const kept = value as Kept | null;
  return (
    typeof kept === "object" &&
    kept !== null &&
    [kept.query, kept.country, kept.category, kept.selected].every((item) => typeof item === "string") &&
    Number.isFinite(kept.scroll)
  );
};

type Favourites = { channels: string[] };
const isFavourites = (value: unknown): value is Favourites =>
  Array.isArray((value as Favourites | null)?.channels) &&
  (value as Favourites).channels.every((key) => typeof key === "string");

/** The sidebar tab: search, the two filters, the channels. */
export function mountPanel(
  plugin: Plugin,
  options: {
    store: ChannelStore;
    health: Health;
    checks: Checks;
    now: () => number;
    kept: unknown;
    /** The channel watched last when the player started, "" for none: first in the whole list, and selected at the start. */
    last: string;
    play: (channel: Channel) => Promise<void>;
  },
) {
  const { store, health } = options;
  const { text, locale } = plugin.i18n;
  const countryName = countryNames(locale);
  const categoryName = categoryNames(plugin.i18n);
  const favourites = plugin.storage.json<Favourites>("favourites", {
    defaults: { channels: [] },
    validate: isFavourites,
  });
  let starred: ReadonlySet<string> = new Set(favourites.value.channels);

  const kept: Kept = isKept(options.kept)
    ? options.kept
    : { query: "", country: "", category: "", selected: options.last, scroll: 0 };
  /** The text the search box was last given; what is typed reaches it only once typing has ended. */
  let box = kept.query;
  let phase: "loading" | "ready" | "failed" = "loading";
  let failure: TextValue = "";
  /** The channels the list was made from. */
  let basis: readonly Channel[] = [];
  let shown: Channel[] = [];
  let rows: Row[] = [];
  let selectedIndex = -1;
  let scrollTop = 0;
  let countries: Country[] = [];
  /** The rows of the open country list, and the text they were found for. */
  let countryRows: { key: string; name: TextValue }[] = [];
  let countryQuery = "";
  let categories: { ids: string[]; names: TextValue[] } = { ids: [""], names: [text("All categories")] };
  let view = { first: 0, count: 0 };

  let stopped = false;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Run `work` once `ms` passed without another call for `name`. */
  const later = (name: string, ms: number, work: () => void) => {
    clearTimeout(timers.get(name));
    timers.set(
      name,
      setTimeout(() => {
        timers.delete(name);
        work();
      }, ms),
    );
  };
  /** Show what changed outside a handler of the view. */
  const draw = () => {
    if (!stopped) plugin.update();
  };
  const keep = () =>
    later("keep", 500, () => void plugin.storage.session.set("tab", kept).catch(() => {}));

  const panel = plugin.panels.mount("sidebar", "sidebar.slint", { title: "Live TV" });

  // ------------------------------------------------------------ rows

  /** The row of each channel, the same frozen object while nothing of it changes (the SDK then sends nothing). */
  const made = new WeakMap<Channel, Row>();
  function rowOf(channel: Channel): Row {
    const favourite = starred.has(channel.key);
    const failed = health.sunk(channel);
    const last = made.get(channel);
    if (last && last.favourite === favourite && last.failed === failed) return last;
    const row = Object.freeze({
      key: channel.key,
      name: channel.name,
      letter: /[\p{L}\p{N}]/u.exec(channel.name)?.[0].toUpperCase() ?? "",
      detail: [countryName(channel.country), channel.sources[0]!.quality].filter(Boolean).join(" · "),
      favourite,
      failed,
    });
    made.set(channel, row);
    return row;
  }

  /** Mark the rows anew where they are; the order changes only when the list is made. */
  function mark() {
    let changed = false;
    const next = shown.map((channel, index) => {
      const row = rowOf(channel);
      changed ||= row !== rows[index];
      return row;
    });
    if (changed) rows = next;
  }

  function searchCountries(query: string) {
    countryQuery = query;
    countryRows = [
      { key: "", name: text("All countries") },
      ...findCountries(countries, query).map(({ code, name }) => ({ key: code, name })),
    ];
  }

  function filters() {
    const { compare } = new Intl.Collator(locale);
    const codes = [...new Set(basis.map((channel) => channel.country))].filter(Boolean);
    const english = englishCountryNames();
    countries = codes
      .map((code) => countryOf(code, countryName(code), english(code)))
      .sort((a, b) => compare(a.name, b.name));
    searchCountries("");
    const ids = [...new Set(basis.flatMap((channel) => channel.categories))].map((id) => {
      // i18n-ignore: a Text of names.ts, translated here to sort by it
      return [id, plugin.i18n.resolve(categoryName(id))] as const;
    });
    ids.sort((a, b) => compare(a[1], b[1]));
    categories = {
      ids: ["", FAVOURITES, ...ids.map(([id]) => id)],
      names: [text("All categories"), text("Favorites"), ...ids.map(([id]) => categoryName(id))],
    };
    if (!countries.some(({ code }) => code === kept.country)) kept.country = "";
    if (!categories.ids.includes(kept.category)) kept.category = "";
  }

  /** Make the list; `top`: it is another one, so it starts at its top. */
  function make(top: boolean) {
    if (basis !== store.channels) {
      basis = store.channels;
      filters();
    }
    shown = select(basis, kept, starred, health);
    const last = kept.query.trim() || kept.country || kept.category ? undefined : store.get(options.last);
    if (last) shown = [last, ...shown.filter((channel) => channel !== last)];
    rows = shown.map(rowOf);
    selectedIndex = shown.findIndex(({ key }) => key === kept.selected);
    if (top) {
      scrollTop++;
      kept.scroll = 0;
      view = { first: 0, count: view.count };
    }
    looked();
  }

  // ------------------------------------------------------------ logos of the rows in view

  const blank = plugin.ui.image(BLANK);
  const empty = Object.freeze({ key: "", image: blank });
  let slots: Readonly<{ key: string; image: ImageRef }>[] = Array(LOGO_SLOTS).fill(empty);
  /** By address, the longest unused first; `null` for one that could not be had (not asked for again in this run). */
  const logos = new Map<string, ImageRef | null>();
  let fetching = 0;

  const around = (margin: number) =>
    shown.slice(Math.max(0, view.first - margin), Math.max(0, view.first + Math.min(view.count, LOGO_SLOTS - 8) + margin));

  function placeLogos() {
    let next: Readonly<{ key: string; image: ImageRef }>[] | null = null;
    const start = Math.max(0, view.first - 4);
    for (const [offset, channel] of around(4).entries()) {
      const slot = (start + offset) % LOGO_SLOTS;
      const image = channel.logo ? logos.get(channel.logo) : null;
      if (!image || slots[slot]!.key === channel.key) continue;
      logos.delete(channel.logo);
      logos.set(channel.logo, image);
      (next ??= [...slots])[slot] = Object.freeze({ key: channel.key, image });
    }
    if (next) slots = next;
  }

  function fetchLogos() {
    if (!visible) return;
    for (const { logo } of around(0)) {
      if (fetching >= LOGOS_AT_ONCE) return;
      if (!logo || logos.has(logo)) continue;
      logos.set(logo, null);
      fetching++;
      plugin.ui
        .remoteImage(logo, { maxSide: LOGO_SIDE })
        .then(
          (image) => void logos.set(logo, image),
          () => {}, // the letter stays
        )
        .finally(() => {
          fetching--;
          if (stopped) return;
          for (const old of logos.keys()) {
            if (logos.size <= LOGOS_KEPT) break;
            logos.delete(old);
          }
          // The next ones are of the rows in view then, not of those scrolled past.
          fetchLogos();
          placeLogos();
          draw();
        });
    }
  }

  // ------------------------------------------------------------ what runs while the tab shows

  let visible = false;
  /** Older than the cleanup below, so that the cleanup runs first when the plugin stops. */
  const streams = plugin.scope();
  let feed: StateStream | null = null;
  /** The player loads or plays something from the network: the checks leave it the line. */
  let streaming = false;
  const background = new Background({
    checks: options.checks,
    health,
    now: options.now,
    changed: () => changed(),
  });

  /** The rows in view changed, or what may be done for them. */
  function looked() {
    background.stop();
    if (!visible) return;
    placeLogos();
    later("logos", PANEL.logos, fetchLogos);
    if (!streaming) background.look(around(0));
  }

  function followed() {
    const { phase: now, paused, source } = plugin.player.state;
    const next = (now === "loading" || (now === "ready" && !paused)) && /^[a-z][a-z0-9+.-]+:\/\//i.test(source ?? "");
    if (next === streaming) return;
    streaming = next;
    looked();
  }

  /** The tab came or went. A tab in the background follows nothing, so the plugin may go to standby. */
  function shownOrNot() {
    const now = !!panel.state?.effective;
    if (now === visible || stopped) return;
    visible = now;
    if (visible) {
      feed = streams.player.stream(followed);
      void open();
    } else {
      feed?.stop();
      feed = null;
      background.stop();
      clearTimeout(timers.get("logos"));
    }
  }

  /** The tab shows: read the stored list, fetch one when there is none or it is a day old. */
  async function open() {
    if (!store.channels.length) await store.load();
    if (store.channels.length) {
      phase = "ready";
      make(false);
      draw();
      if (store.due) void refresh();
    } else await refresh();
  }

  async function refresh() {
    if (!store.channels.length) {
      phase = "loading";
      draw();
    }
    const began = options.now();
    try {
      await store.refresh();
      phase = "ready";
      make(false);
    } catch (error) {
      if (stopped) return;
      console.error(`livetv: the channel list: ${(error as Error).message}`);
      if (store.channels.length) return; // the list in hand serves on
      const online = await options.checks.online(began);
      phase = "failed";
      failure = online ? text("The channel list could not be loaded.") : text("No network connection.");
    }
    draw();
  }

  /** What is known of the channels, or the list itself, changed. */
  function changed() {
    if (!visible) return;
    if (basis !== store.channels && store.channels.length) {
      phase = "ready";
      make(false);
    } else mark();
    draw();
  }

  // ------------------------------------------------------------ the view

  const values = panel.bind(() => ({
    rows,
    logos: slots,
    selectedIndex,
    query: box,
    country: countries.find(({ code }) => code === kept.country)?.name ?? text("All countries"),
    countryKey: kept.country,
    countryRows,
    // After the rows: it says that they are the answer to this text.
    countryQuery,
    categories: categories.names,
    categoryIndex: Math.max(0, categories.ids.indexOf(kept.category)),
    message:
      phase === "loading"
        ? text("Loading channels…")
        : phase === "failed"
          ? failure
          : kept.category === FAVOURITES && ![...starred].some((key) => store.get(key))
            ? text("No favorites yet. Click the star of a channel to add it.")
            : text("No channels found."),
    canRetry: phase === "failed",
    scrollTop,
    showY: kept.scroll,
  }));
  // On its own: it reads the player's state, which changes ten times a second while the tab shows.
  const playing = panel.bind(() => {
    // The panel's state is read when first asked for and arrives later; the pass that follows brings it here.
    if (!!panel.state?.effective !== visible) queueMicrotask(shownOrNot);
    return { playingKey: keyOf(plugin.player.state.source) ?? "" };
  });

  const bindings = [values, playing];

  const relist = () => {
    make(true);
    keep();
    draw();
  };
  panel.on("query-changed", (value: string) => {
    kept.query = value.slice(0, 200);
    later("search", PANEL.search, relist);
    // Written back only when typing has ended: an older text arriving late would undo the newest keys.
    later("echo", PANEL.echo, () => {
      box = value;
      draw();
    });
  });
  panel.on("country-searched", (query: string) => searchCountries(query.slice(0, 100)));
  panel.on("country-chosen", (code: string) => {
    if (code === kept.country || (code && !countries.some((country) => country.code === code))) return;
    kept.country = code;
    relist();
  });
  panel.on("category-chosen", (index: number) => {
    kept.category = categories.ids[index] ?? "";
    relist();
  });
  panel.on("viewed", (first: number, count: number, y: number) => {
    if (![first, count, y].every(Number.isFinite)) return;
    view = { first: Math.max(0, Math.floor(first)), count: Math.max(0, Math.min(200, Math.ceil(count))) };
    kept.scroll = Math.max(0, y);
    keep();
    looked();
  });
  panel.on("retry", () => refresh());
  const choose = (index: number) => {
    const channel = shown[index];
    if (!channel) return;
    selectedIndex = index;
    kept.selected = channel.key;
    keep();
  };
  panel.on("select", (key: string) => choose(shown.findIndex((channel) => channel.key === key)));
  panel.on("select-step", (by: number) => {
    if (!shown.length) return;
    choose(selectedIndex < 0 ? 0 : Math.max(0, Math.min(shown.length - 1, selectedIndex + by)));
  });
  panel.on("play", (key: string) => {
    const channel = store.get(key);
    if (channel) return options.play(channel);
  });
  panel.on("star", (key: string) => {
    const next = new Set(starred);
    if (!next.delete(key)) {
      if (next.size >= MAX_FAVOURITES || !store.get(key)) return;
      next.add(key);
    }
    starred = next;
    favourites.save({ channels: [...next] });
    // The row stays under the pointer; the next list has the favourites first.
    mark();
  });
  panel.on("focus-changed", (focused: boolean) => panel.setInteraction({ focused }));

  void panel.ready.then(shownOrNot, () => {});
  // A listener of this event keeps nothing running; it starts the plugin from standby when the tab is shown.
  plugin.player.on("layout.changed", shownOrNot);
  plugin.onDispose(() => {
    stopped = true;
    visible = false;
    background.stop();
    for (const timer of timers.values()) clearTimeout(timer);
    // A change not shown yet would be sent to a player that has let go of the plugin.
    for (const binding of bindings) void binding.dispose();
  });
  return { changed };
}
