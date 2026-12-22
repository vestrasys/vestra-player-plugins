import type { Plugin } from "@vestra-player/sdk";
import { Checks } from "./checks.ts";
import type { Channel } from "./data.ts";
import { Health } from "./health.ts";
import { type Client, createClient } from "./http.ts";
import { mountPanel } from "./panel.ts";
import { ChannelStore, type Fetcher } from "./store.ts";
import { Tuner } from "./tuner.ts";

/** What reaches outside the plugin, for the tests. */
export interface Outside {
  /** Fetches the list's files. */
  fetch: Fetcher;
  /** Asks the channels' servers. */
  client: () => Client;
  now: () => number;
  /** The fewest channels a list may have. */
  minimum?: number;
}

/**
 * Live TV (`zysilm.livetv`): the public TV channels of iptv-org in a sidebar
 * tab. The plugin hosts nothing: it reads iptv-org's list and hands the
 * player the address of a stream that answers.
 */
export default async function activate(
  plugin: Plugin,
  outside: Outside = { fetch, client: createClient, now: Date.now },
) {
  const { now } = outside;
  const store = new ChannelStore({
    directory: plugin.dataDirectory,
    fetch: outside.fetch,
    now,
    minimum: outside.minimum,
  });
  const health = new Health(plugin.storage, now);
  const checks = new Checks({ health, client: outside.client, now });
  let changed = () => {};
  /** The channel watched last (its key), for the next start of the player. */
  const last = plugin.storage.json<{ channel: string }>("last", {
    defaults: { channel: "" },
    validate: (value): value is { channel: string } =>
      typeof (value as { channel?: unknown } | null)?.channel === "string",
  });
  const played = ({ key }: Channel) => {
    if (last.value.channel !== key) last.save({ channel: key });
  };
  const tuner = new Tuner({ plugin, store, health, checks, now, played, changed: () => changed() });
  plugin.onDispose(() => {
    checks.close();
    return store.close();
  });

  const { session } = plugin.storage;
  const [kept, started] = await Promise.all([
    session.get("tab").catch(() => undefined),
    session.get("last").catch(() => undefined),
    plugin.player.read(),
  ]);
  // The one of this start of the player: a start of the plugin alone (after standby) moves no row.
  const first = typeof started === "string" ? started : last.value.channel;
  if (first !== started) void session.set("last", first).catch(() => {});
  ({ changed } = mountPanel(plugin, { store, health, checks, now, kept, last: first, play: (channel) => tuner.play(channel) }));
}
