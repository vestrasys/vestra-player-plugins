import type { Plugin } from "@vestra-player/sdk";
import { Checks } from "./checks.ts";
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
  const tuner = new Tuner({ plugin, store, health, checks, now, changed: () => changed() });
  plugin.onDispose(() => {
    checks.close();
    return store.close();
  });

  const [kept] = await Promise.all([
    plugin.storage.session.get("tab").catch(() => undefined),
    plugin.player.read(),
  ]);
  ({ changed } = mountPanel(plugin, { store, health, checks, now, kept, play: (channel) => tuner.play(channel) }));
}
