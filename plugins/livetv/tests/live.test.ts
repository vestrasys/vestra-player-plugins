/**
 * Against the real iptv-org list and the channels' own servers: skipped
 * unless VESTRA_LIVE=1 (the other tests never reach the network). With
 * VESTRA_FFMPEG set (the player's ffmpeg), two seconds of every judged
 * source are decoded too, to compare the check's word with the truth.
 * At most eight connections at a time; about a minute.
 *
 *   VESTRA_LIVE=1 VESTRA_FFMPEG=/path/to/ffmpeg npm run plugin -- test livetv
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { startPlugin } from "@vestra-player/sdk/testing";
import activate from "../main.ts";
import { addressOf, type Channel, decodeChannels, headersOf, type Source } from "../data.ts";
import { Checks } from "../checks.ts";
import { type Client, createClient } from "../http.ts";
import type { Verdict } from "../probe.ts";
import { ChannelStore } from "../store.ts";
import { directory } from "./fake.ts";

const live = process.env.VESTRA_LIVE === "1";
const ffmpeg = process.env.VESTRA_FFMPEG;
const CHANNELS = 40;
const CONNECTIONS = 8;

/** Whether half a second or more of two seconds decodes, with the options the player gives its HLS reader. */
function decodes(source: Source): Promise<boolean> {
  return new Promise((resolve) => {
    const { "User-Agent": agent, Referer: referrer } = headersOf(source);
    const child = spawn(
      ffmpeg!,
      [
        ...["-v", "error", "-nostdin", "-user_agent", agent!],
        ...(referrer ? ["-headers", `Referer: ${referrer}\r\n`] : []),
        ...(source.url.includes("m3u8") ? ["-extension_picky", "0"] : []),
        ...["-i", source.url, "-map", "0:v:0?", "-map", "0:a:0?", "-t", "2", "-f", "null", "-", "-progress", "pipe:1"],
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let said = "";
    child.stdout.on("data", (text) => (said += text));
    const timer = setTimeout(() => child.kill(), 12_000);
    child.on("error", () => resolve(false));
    child.on("close", () => {
      clearTimeout(timer);
      resolve([...said.matchAll(/out_time_us=(\d+)/g)].some((match) => Number(match[1]) > 5e5));
    });
  });
}
const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;

test("live: the list, and what the check says of random channels", { skip: !live && "set VESTRA_LIVE=1", timeout: 300_000 }, async () => {
  const began = Date.now();
  const { host, stop } = await startPlugin(() => {}, { directory });
  try {
    const store = new ChannelStore({ directory: host.dataDirectory, fetch, now: Date.now });
    await store.refresh();
    const { channels } = store;
    console.log(`list: ${channels.length} channels, ${channels.flatMap((c) => c.sources).length} sources in ${Date.now() - began} ms`);
    assert.ok(channels.length > 8000);

    const described = channels.filter((channel) => channel.country);
    const queue = Array.from({ length: CHANNELS }, () => described[Math.floor(Math.random() * described.length)]!);
    // The plugin's own choice of a source, through its resolver, with every verdict on the way recorded.
    const results: { channel: Channel; url: string | null; ms: number; decoded: boolean | null }[] = [];
    const verdicts = new Map<string, Verdict>();
    const { check } = Checks.prototype;
    Checks.prototype.check = async function (source, signal) {
      const verdict = await check.call(this, source, signal);
      verdicts.set(source.url, verdict);
      return verdict;
    };
    let open = 0;
    let most = 0;
    /** Runs `work` with one of the eight connections. */
    const connected = async <T>(work: () => Promise<T>) => {
      while (open >= CONNECTIONS) await new Promise((resolve) => setTimeout(resolve, 5));
      most = Math.max(most, ++open);
      try {
        return await work();
      } finally {
        open--;
      }
    };
    const sourceOf = new Map(channels.flatMap((c) => c.sources.map((source) => [source.url, source] as const)));
    const counted = (): Client => {
      const client = createClient();
      return {
        get: (url, options) => connected(() => client.get(url, options)),
        close: () => client.close(),
      };
    };
    const work = async (index: number) => {
      const run = await startPlugin((plugin) => activate(plugin, { fetch, client: counted, now: Date.now }), {
        directory,
        dataDirectory: host.dataDirectory,
      });
      try {
        for (let channel, id = index * 1000; (channel = queue.pop()); ) {
          const start = Date.now();
          run.host.emit("source.resolveRequest", { requestId: ++id, resolverId: "channel", url: addressOf(channel) });
          let reply: Record<string, any> | undefined;
          while (!(reply = run.host.sent("sourceResolvers.respond").find((call) => call.requestId === id)))
            await new Promise((resolve) => setTimeout(resolve, 5));
          const url: string | null = reply.result?.primary.url ?? null;
          const ms = Date.now() - start;
          results.push({ channel, url, ms, decoded: url && ffmpeg ? await connected(() => decodes(sourceOf.get(url)!)) : null });
        }
      } finally {
        await run.stop();
      }
    };
    await Promise.all([1, 2, 3, 4, 5].map(work));

    Checks.prototype.check = check;
    const picked = results.filter(({ url }) => url);
    const why = (url: string | null) => verdicts.get(url ?? "")?.why ?? "still waiting";
    const sure = picked.filter(({ url }) => verdicts.get(url!)?.state === "ok");
    const doubtful = picked.filter(({ url }) => verdicts.get(url!)?.state !== "ok");
    console.log(
      `choice: ${picked.length} of ${results.length} channels given a source, median ${median(picked.map(({ ms }) => ms))} ms, slowest ${Math.max(...results.map(({ ms }) => ms))} ms; at most ${most} connections`,
    );
    if (ffmpeg) {
      const dead = [...verdicts].filter(([, { state }]) => state === "dead").slice(0, 16);
      const wrong = await Promise.all(dead.map(([url]) => connected(() => decodes(sourceOf.get(url)!))));
      const good = (list: typeof picked) => `${list.filter(({ decoded }) => decoded).length} of ${list.length} decoded`;
      console.log(`judged playable: ${good(sure)}, median ${median(sure.map(({ ms }) => ms))} ms; doubtful, left to the player: ${good(doubtful)}`);
      console.log(`judged dead: ${wrong.filter(Boolean).length} of ${dead.length} sources decoded`);
      for (const { url, decoded, ms } of picked)
        if (!decoded || !sure.some((each) => each.url === url)) console.log(`  ${why(url)}, ${ms} ms, decoded ${decoded}: ${url}`);
      dead.forEach(([url], index) => wrong[index] && console.log(`  dead (${why(url)}), but decoded: ${url}`));
    }
    console.log(`all: ${Math.round((Date.now() - began) / 1000)} s`);
    assert.ok(picked.length > 0);
  } finally {
    await stop();
  }
});
