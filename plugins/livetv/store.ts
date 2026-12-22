import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { type Channel, decodeChannels, FILES, type FileName, SITE } from "./data.ts";

export type Fetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

const HOUR = 3_600_000;
/** The list is fetched again when it is older than this. */
export const MAX_AGE = 24 * HOUR;
/** After a failed fetch with a list in hand, the next try waits this long. */
export const RETRY_AFTER = HOUR;
/** A new list with fewer than half the channels is refused while the one in hand is younger than this. */
const TRUSTED = 7 * 24 * HOUR;
/** The whole fetch: five files, about 3 MB as sent. */
const TIMEOUT = 90_000;

/** The worker's file: the transpiled `.js` in a package, the `.ts` itself when run from source (tests). */
const workerUrl = () =>
  new URL(import.meta.url.endsWith(".ts") ? "./data-worker.ts" : "./data-worker.js", import.meta.url);

/** Run data-worker.ts over the files (their bytes are handed over, not copied). */
function build(files: Record<FileName, Uint8Array>, now: number, minimum: number | undefined, signal: AbortSignal) {
  return new Promise<{ count: number; text: string }>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(workerUrl(), {
      workerData: { files, now, minimum },
      transferList: Object.values(files).map((bytes) => bytes.buffer as ArrayBuffer),
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    });
    const done = (finish: () => void) => {
      signal.removeEventListener("abort", aborted);
      void worker.terminate();
      finish();
    };
    const aborted = () => done(() => reject(signal.reason));
    signal.addEventListener("abort", aborted, { once: true });
    worker.once("message", (answer: { count: number; text: string }) => done(() => resolve(answer)));
    worker.once("error", (error) => done(() => reject(error)));
    worker.once("exit", (code) => done(() => reject(new Error(`the list was not read (exit ${code})`))));
  });
}

/**
 * The channel list: from the file in the data directory, fetched from
 * iptv-org at most once a day. A fetch that fails, or brings something that
 * is not the list, leaves the file and the channels in hand as they are.
 */
export class ChannelStore {
  channels: readonly Channel[] = [];
  #byKey = new Map<string, Channel>();
  #fetched = 0;
  #failedAt = -Infinity;
  #loading: Promise<void> | null = null;
  #refreshing: Promise<void> | null = null;
  readonly #stop = new AbortController();
  readonly #file: string;
  readonly #options: { directory: string; fetch: Fetcher; now: () => number; minimum?: number };

  constructor(options: { directory: string; fetch: Fetcher; now: () => number; minimum?: number }) {
    this.#options = options;
    this.#file = join(options.directory, "channels.json");
  }

  get(key: string): Channel | undefined {
    return this.#byKey.get(key);
  }

  #take(channels: Channel[], fetched: number) {
    this.channels = channels;
    this.#byKey = new Map(channels.map((channel) => [channel.key, channel]));
    this.#fetched = fetched;
  }

  /** Read the stored list, once; without one `channels` stays empty. */
  load(): Promise<void> {
    if (!this.#loading) void this.#sweep();
    return (this.#loading ??= readFile(this.#file, "utf8").then(
      (text) => {
        const stored = decodeChannels(text);
        if (stored && !this.channels.length) this.#take(stored.channels, stored.fetched);
      },
      () => {}, // none yet
    ));
  }

  /** Remove what a run that was killed while it saved the list left behind (not what another run saves just now). */
  async #sweep() {
    const { directory } = this.#options;
    const names = await readdir(directory).catch(() => []);
    for (const name of names) {
      if (!/^channels\.json\.\d+\.tmp$/.test(name)) continue;
      const file = join(directory, name);
      const info = await stat(file).catch(() => null);
      if (info && Date.now() - info.mtimeMs > TIMEOUT) await rm(file, { force: true }).catch(() => {});
    }
  }

  /** The list is a day old (or its time lies in the future: the clock was changed), and no fetch failed just now. */
  get due(): boolean {
    const now = this.#options.now();
    const age = now - this.#fetched;
    return (age >= MAX_AGE || age < 0) && now - this.#failedAt >= RETRY_AFTER;
  }

  /** Fetch the list; one fetch at a time, further calls wait for it. */
  refresh(): Promise<void> {
    return (this.#refreshing ??= this.#refresh()
      .catch((error) => {
        this.#failedAt = this.#options.now();
        throw error;
      })
      .finally(() => {
        this.#refreshing = null;
      }));
  }

  async #refresh() {
    const { now, minimum, directory } = this.#options;
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(TIMEOUT)]);
    const files = {} as Record<FileName, Uint8Array>;
    // One after the other: a stream that is playing keeps its share of the line.
    for (const name of Object.keys(FILES) as FileName[]) files[name] = await this.#download(name, signal);
    const fetched = now();
    const { count, text } = await build(files, fetched, minimum, signal);
    if (count * 2 < this.channels.length && fetched - this.#fetched < TRUSTED)
      throw new Error(`only ${count} channels instead of ${this.channels.length}`);
    const next = decodeChannels(text);
    if (!next) throw new Error("the list could not be read back");
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, text);
      await rename(temporary, this.#file);
    } catch (error) {
      // The list still serves this run; the next start fetches it again.
      console.error(`livetv: the channel list was not saved: ${(error as Error).message}`);
      await rm(temporary, { force: true }).catch(() => {});
    }
    this.#take(next.channels, next.fetched);
  }

  async #download(name: FileName, signal: AbortSignal): Promise<Uint8Array> {
    const response = await this.#options.fetch(`https://${SITE}/api/${name}.json`, {
      signal,
      headers: { accept: "application/json" },
    });
    const refuse = async (why: string) => {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${name}.json: ${why}`);
    };
    if (!response.ok) await refuse(`HTTP ${response.status}`);
    if (response.url && !response.url.startsWith("https://")) await refuse("not over https");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > FILES[name]) throw new Error(`${name}.json: larger than expected`);
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  }

  /** Stop a running fetch (the plugin stops). */
  async close(): Promise<void> {
    this.#stop.abort();
    await this.#refreshing?.catch(() => {});
  }
}
