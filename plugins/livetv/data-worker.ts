/**
 * The API's files into the stored channel list, on a thread of its own: the
 * files are 30 MB of JSON, and parsing them here neither holds up the plugin
 * nor leaves its memory grown (the thread ends with its answer).
 */
import { parentPort, workerData } from "node:worker_threads";
import { buildChannels, encodeChannels, type FileName } from "./data.ts";

const { files, now, minimum } = workerData as {
  files: Record<FileName, Uint8Array>;
  now: number;
  minimum?: number;
};
const decoder = new TextDecoder();
const data = Object.fromEntries(
  Object.entries(files).map(([name, bytes]) => [name, JSON.parse(decoder.decode(bytes))]),
) as Record<FileName, unknown>;
const channels = buildChannels(data, { today: new Date(now).toISOString().slice(0, 10), minimum });
parentPort!.postMessage({ count: channels.length, text: encodeChannels(channels, now) });
