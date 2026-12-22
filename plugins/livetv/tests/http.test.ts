import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { publicUrl } from "../data.ts";
import { createClient } from "../http.ts";

/** A server on this computer: the only address the client may ask here besides public ones. */
async function served(run: (base: string, client: ReturnType<typeof createClient>, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers["user-agent"]}`);
    if (request.url === "/endless") {
      const timer = setInterval(() => response.write(Buffer.alloc(1000, 0x47)), 1);
      response.on("close", () => clearInterval(timer));
    } else if (request.url === "/cut") {
      response.writeHead(200, { "content-length": "100" });
      response.write("half");
      setTimeout(() => response.destroy(), 5);
    } else if (request.url === "/local") response.writeHead(302, { location: "http://10.0.0.1/a" }).end();
    else if (request.url === "/loop") response.writeHead(302, { location: "/loop" }).end();
    else if (request.url === "/moved") response.writeHead(301, { location: "text" }).end();
    else if (request.url === "/not-http") response.socket!.end("ICY 200 OK\r\n\r\nvideo");
    else response.writeHead(200, { "content-type": "Text/Plain; charset=utf-8" }).end("hello");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createClient((url) => (url.startsWith(`${base}/`) ? url : publicUrl(url)));
  try {
    await run(base, client, seen);
  } finally {
    client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const options = (limit = 1000) => ({ headers: { "User-Agent": "TV/1" }, signal: AbortSignal.timeout(5000), limit });

test("an answer: status, type, body, the address after a redirect, our headers on every hop", () =>
  served(async (base, client, seen) => {
    const reply = await client.get(`${base}/moved`, options());
    assert.deepEqual({ ...reply, body: String(reply.body) }, { status: 200, type: "text/plain", body: "hello", url: `${base}/text` });
    assert.deepEqual(seen, ["/moved TV/1", "/text TV/1"]);
  }));

test("a stream that never ends is ended at the limit, or as soon as it is known", () =>
  served(async (base, client) => {
    const reply = await client.get(`${base}/endless`, options(5000));
    assert.ok(reply.body.length >= 5000 && reply.body.length < 100_000);
    const early = await client.get(`${base}/endless`, { ...options(1e9), enough: (body) => body[0] === 0x47 });
    assert.ok(early.body.length < 100_000);
  }));

test("a redirect into the local network is not followed; a loop and a cut answer are failures", () =>
  served(async (base, client) => {
    await assert.rejects(client.get(`${base}/local`, options()), { code: "EPRIVATE" });
    await assert.rejects(client.get(`${base}/loop`, options()), { code: "EREDIRECT" });
    await assert.rejects(client.get(`${base}/cut`, options()), { code: "ECONNRESET" });
    await assert.rejects(client.get("http://127.0.0.1:1/", options()), { code: "EPRIVATE" });
  }));

test("an answer that is not HTTP fails with the packet, by which the check knows it", () =>
  served(async (base, client) => {
    await assert.rejects(client.get(`${base}/not-http`, options()), (error: Error) => "rawPacket" in error);
  }));

test("aborting ends a request at once", () =>
  served(async (base, client) => {
    const stop = new AbortController();
    const asking = client.get(`${base}/endless`, { ...options(1e9), signal: stop.signal });
    setTimeout(() => stop.abort(), 20);
    await assert.rejects(asking, { name: "AbortError" });
  }));
