import { lookup } from "node:dns";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isPublicAddress, publicUrl } from "./data.ts";

/** The start of an answer. */
export interface Reply {
  status: number;
  /** Its media type, lower case, without parameters. */
  type: string;
  /** What arrived before the request was ended. */
  body: Buffer;
  /** The address that answered, after redirects. */
  url: string;
}

export interface GetOptions {
  headers: Record<string, string>;
  signal: AbortSignal;
  /** End the request once this many bytes arrived. */
  limit: number;
  /** End it earlier, once this says so of what arrived. */
  enough?: (body: Buffer) => boolean;
}

/** GET requests that share connections; `close` ends them. */
export interface Client {
  get(url: string, options: GetOptions): Promise<Reply>;
  close(): void;
}

const REDIRECTS = 5;

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Name lookup that never answers with an address of the local network (also for a name that points there). */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const allowed = addresses.filter(({ address }) => isPublicAddress(address));
    if (!allowed.length) return callback(coded("EPRIVATE", `${hostname} is not a public server`), "");
    if (options.all) callback(null, allowed);
    else callback(null, allowed[0]!.address, allowed[0]!.family);
  });
};

/**
 * The client of the plugin's own checks. Node's `http` instead of `fetch`:
 * it takes a name lookup, so an address of the local network is refused at
 * the connection, and it ends an answer after its first bytes.
 *
 * @param allowed - The address as it may be asked, `null` for one that may
 *   not; asked for every redirect too (the tests allow their own server).
 */
export function createClient(allowed: (url: string) => string | null = publicUrl): Client {
  const options = { keepAlive: true, maxSockets: 2, lookup: publicLookup };
  const agents = { "http:": new HttpAgent(options), "https:": new HttpsAgent(options) };

  const once = (url: URL, { headers, signal, limit, enough }: GetOptions) =>
    new Promise<Reply & { location: string | undefined }>((resolve, reject) => {
      const secure = url.protocol === "https:";
      const request = (secure ? httpsRequest : httpRequest)(url, {
        agent: agents[secure ? "https:" : "http:"],
        headers: { Accept: "*/*", ...headers },
        signal,
      });
      request.once("error", reject);
      request.once("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const answer = () =>
          resolve({
            status: response.statusCode ?? 0,
            type: (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase(),
            body: Buffer.concat(chunks),
            url: url.href,
            location: response.headers.location,
          });
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size < limit && !enough?.(chunks.length === 1 ? chunk : Buffer.concat(chunks))) return;
          answer();
          request.destroy();
        });
        response.once("end", answer);
        response.once("error", reject);
        // Ended early by the server: an error is not always reported.
        response.once("close", () => reject(coded("ECONNRESET", "the connection was closed")));
      });
      request.end();
    });

  return {
    async get(address, options) {
      let url = address;
      for (let hop = 0; hop <= REDIRECTS; hop++) {
        const checked = allowed(url);
        if (!checked) throw coded("EPRIVATE", "not the address of a public server");
        const { location, ...reply } = await once(new URL(checked), options);
        if (reply.status < 300 || reply.status >= 400 || !location) return reply;
        try {
          url = new URL(location, checked).href;
        } catch {
          throw coded("EREDIRECT", "a redirect to nowhere");
        }
      }
      throw coded("EREDIRECT", "too many redirects");
    },
    close() {
      agents["http:"].destroy();
      agents["https:"].destroy();
    },
  };
}
