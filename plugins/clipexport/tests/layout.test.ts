import assert from "node:assert/strict";
import test from "node:test";
import { HostError, startPlugin, TestHost } from "@vestra-player/sdk/testing";
import activate from "../main.ts";

/**
 * The tab and the player's layout as the player sends it, not as the test host does:
 * - `layout.state` answers `pending` until the interface confirmed the shell (src/host/src/host/state.rs,
 *   `Core::layout_state`);
 * - `layout.changed` goes out only when the layout differs from the last one sent, the first of the run is not
 *   sent, and a fullscreen column collapsed at the edge compares as shown (src/host/src/fact_events.rs,
 *   `LayoutChange::layout`, `overlay_settled`): the pointer popping the sidebar out in fullscreen sends nothing,
 *   though `layout.state` says `effective: false, reason: "fullscreen"` while it is collapsed
 *   (src/host/src/ui/window_state.rs, G-01).
 * The test host sends every change; `playerLike` filters its events the player's way.
 */
const ID = "zysilm.clipexport";
const directory = new URL("..", import.meta.url);
const tab = (host: TestHost) => host.mounted().props;
const tick = () => new Promise((done) => setTimeout(done, 5));
const quiet = async () => {
  for (let i = 0; i < 60; i++) await tick();
};
type Slot = { effective: boolean; reason: string | null; preferred: boolean } & Record<string, unknown>;
type Layout = Record<string, Slot | null>;
/** The layout as `layout.changed` compares it: a collapsed fullscreen column (or the idle bottom bar) reads as shown. */
const settled = (layout: Layout) => {
  const copy = structuredClone(layout);
  for (const name of ["bottom", "sidebar", "adjust"]) {
    const slot = copy[name];
    if (slot && (slot.reason === "fullscreen" || slot.reason === "idle")) Object.assign(slot, { effective: true, reason: null });
  }
  return JSON.stringify(copy);
};

/** A player for `host`: `fullscreen` with the sidebar `collapsed` at the right edge, or popped out. */
function playerLike(host: TestHost, options: { pendingReads?: number } = {}) {
  const screen = { fullscreen: false, collapsed: false };
  let pending = options.pendingReads ?? 0;
  const layout = () => {
    const now = structuredClone(host.layout) as unknown as Layout;
    if (now.sidebar && !now.sidebar.preferred) Object.assign(now.sidebar, { effective: false, reason: "userHidden" });
    else if (screen.fullscreen && screen.collapsed && now.sidebar) Object.assign(now.sidebar, { effective: false, reason: "fullscreen" });
    return { ...now, backdrop: host.backdrop && { owner: 1, effective: host.backdrop.effective } };
  };
  host.handle("layout.state", () => {
    if (pending > 0 && pending--) throw new HostError("pending", "current shell layout is not yet confirmed");
    return layout();
  });
  const emit = host.emit.bind(host);
  let sent: string | null = null;
  (host as unknown as { emit: typeof emit }).emit = ((event: string, data: unknown) => {
    if (event === "layout.changed") {
      // The player sends what `layout.state` reports (a collapsed column included).
      data = layout();
      const shape = settled(data as Layout);
      const first = sent === null;
      if (shape === sent) return;
      sent = shape;
      if (first) return;
    }
    return emit(event as never, data as never);
  }) as typeof emit;
  /** The layout changed in the player: what it announces of it (nothing for an overlay's pop-out). */
  const changed = () => host.emit("layout.changed", layout() as never);
  return { screen, changed };
}
async function playLocal(host: TestHost) {
  host.openElsewhere("/media/clip.mp4"); // absolute on every system, as the other tests' sources
  host.setSource({ position: 2, duration: 67.1 });
  await host.settle();
  await quiet();
}

test("fullscreen: a tab whose position was read while the sidebar was collapsed shows the file when the sidebar pops out", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  // The player is fullscreen and the sidebar collapsed at the right edge when the plugin starts (or wakes).
  Object.assign(player.screen, { fullscreen: true, collapsed: true });
  const { stop } = await startPlugin(activate, { directory, host, locale: "en" });
  try {
    await host.settle();
    await playLocal(host);
    // The pointer reaches the right edge: the sidebar pops out with the Clip Export tab in front (no event).
    player.screen.collapsed = false;
    player.changed();
    await host.settle();
    await quiet();
    // Before this fix the tab kept its empty state ("Nothing to export", "Open a local video file to cut clips.").
    assert.deepEqual([tab(host).mode, tab(host)["can-clip"]], ["local", true]);
    assert.equal(host.listening.has("source.state"), true, "it follows the player while it shows");
  } finally {
    await stop();
  }
});

test("fullscreen: a collapsed sidebar with another tab in front follows nothing", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  host.mountOther("sidebar", "vestra.playlist", { title: "Playlist" }); // the playlist's tab is first and current
  Object.assign(player.screen, { fullscreen: true, collapsed: true });
  const { stop } = await startPlugin(activate, { directory, host, locale: "en" });
  try {
    await host.settle();
    await playLocal(host);
    assert.equal(tab(host).mode, undefined, "nothing of the player's state was sent");
    assert.equal(host.listening.has("source.state"), false);
    assert.deepEqual(host.keepsRunning, []);
    // The user brings the tab to the front: the collapsed column's front tab follows the player.
    host.selectTab(ID);
    await host.settle();
    await quiet();
    assert.equal(tab(host).mode, "local");
    assert.equal(host.listening.has("source.state"), true);
  } finally {
    await stop();
  }
});

/** Started fullscreen with the sidebar collapsed, then popped out: the tab follows the player (the case above). */
async function poppedOut(host: TestHost, player: ReturnType<typeof playerLike>, front = false) {
  Object.assign(player.screen, { fullscreen: true, collapsed: true });
  const started = await startPlugin(activate, { directory, host, locale: "en" });
  await host.settle();
  // Behind another plugin's tab: brought to the front while the sidebar is collapsed.
  if (front) host.selectTab(ID);
  await host.settle();
  await playLocal(host);
  player.screen.collapsed = false;
  player.changed();
  await host.settle();
  await quiet();
  assert.equal(tab(host).mode, "local");
  return started;
}

test("fullscreen: Delete removes the part selected in the popped-out tab", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  const { stop } = await poppedOut(host, player);
  try {
    host.mounted().emit("add-part", "1", "2");
    await host.settle();
    await quiet();
    const [part] = ((tab(host).parts ?? []) as { id: string }[]).map((row) => row.id);
    assert.ok(part, "one part");
    host.mounted().emit("select-part", part);
    await host.settle();
    await quiet();
    // Before this fix the tab counted as hidden: Delete (a panel key) was disabled.
    assert.equal(host.command("clip.collectionRemove").state.enabled, true);
  } finally {
    await stop();
  }
});

test("fullscreen: the tab followed while collapsed stops following when another tab comes to the front", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  host.mountOther("sidebar", "vestra.playlist", { title: "Playlist" });
  const { stop } = await poppedOut(host, player, true);
  try {
    player.screen.collapsed = true;
    await quiet();
    assert.equal(host.listening.has("source.state"), true, "the front tab of the collapsed sidebar follows the player");
    host.selectTab("vestra.playlist");
    await host.settle();
    await quiet();
    assert.equal(host.listening.has("source.state"), false);
    assert.deepEqual(host.keepsRunning, []);
  } finally {
    await stop();
  }
});

test("fullscreen: the tab followed while collapsed stops following when the sidebar is hidden", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  const { stop } = await poppedOut(host, player);
  try {
    player.screen.collapsed = true;
    await quiet();
    assert.equal(host.listening.has("source.state"), true);
    host.layout.sidebar!.preferred = false;
    player.changed();
    await host.settle();
    await quiet();
    assert.equal(host.listening.has("source.state"), false);
    // The current tab of a hidden sidebar is still what the player keeps running; nothing the plugin listens to is.
    assert.deepEqual(host.keepsRunning.filter((why) => why.startsWith("listens")), []);
  } finally {
    await stop();
  }
});

test("fullscreen: leaving fullscreen after a read while collapsed keeps the tab showing the file", async () => {
  const host = new TestHost();
  const player = playerLike(host);
  Object.assign(player.screen, { fullscreen: true, collapsed: true });
  const { stop } = await startPlugin(activate, { directory, host, locale: "en" });
  try {
    await host.settle();
    await playLocal(host);
    // Docked again: the layout compares the same as a collapsed column, so the player announces nothing.
    player.screen.fullscreen = false;
    player.changed();
    await host.settle();
    await quiet();
    assert.equal(tab(host).mode, "local");
  } finally {
    await stop();
  }
});

test("windowed: the tab shows the file", async () => {
  const host = new TestHost();
  playerLike(host);
  const { stop } = await startPlugin(activate, { directory, host, locale: "en" });
  try {
    await host.settle();
    await playLocal(host);
    assert.deepEqual([tab(host).mode, tab(host)["can-clip"]], ["local", true]);
  } finally {
    await stop();
  }
});

test.skip("start-up: the position read while the player's layout was still pending (needs the player to announce its first confirmed layout)", async () => {
  const host = new TestHost();
  playerLike(host, { pendingReads: 2 });
  const { stop } = await startPlugin(activate, { directory, host, locale: "en" });
  try {
    await host.settle();
    await playLocal(host);
    assert.equal(tab(host).mode, "local");
  } finally {
    await stop();
  }
});
