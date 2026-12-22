import assert from "node:assert/strict";
import test from "node:test";
import type { Source } from "../data.ts";
import { isMedia, probe, readPlaylist } from "../probe.ts";
import { type Answer, Net, playlist, VIDEO } from "./fake.ts";

const URL_ = "https://a.example/live/index.m3u8";
const source: Source = { url: URL_, quality: "", agent: "TV/1", referrer: "https://a.example/" };
/** The verdict for servers that say `answers` (relative to the source). */
async function judge(answers: Record<string, Answer>, ms?: number) {
  const net = new Net();
  for (const [path, answer] of Object.entries(answers)) net.servers.set(new URL(path, URL_).href, answer);
  const verdict = await probe(source, net.client(), new AbortController().signal, ms);
  return { net, verdict, says: `${verdict.state} ${verdict.weight}` };
}
const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlow.m3u8\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=900\nhigh.m3u8\n";

test("a playlist that answers is not enough: the first piece of video decides", async () => {
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": VIDEO })).says, "ok 0");
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": 404 })).says, "dead 2");
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": 503 })).says, "dead 1");
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": "<!DOCTYPE html><html>" })).says, "dead 2");
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": "" })).says, "dead 1");
  assert.equal((await judge({ "": playlist("p.ts"), "p.ts": "gibberish, but text" })).says, "unsure 0");
  assert.equal((await judge({ "": "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" })).says, "dead 1");
});

test("what the address itself answers", async () => {
  for (const status of [401, 403, 404, 410, 451]) assert.equal((await judge({ "": status })).says, "dead 2", String(status));
  for (const status of [408, 429, 500, 503]) assert.equal((await judge({ "": status })).says, "dead 1", String(status));
  assert.equal((await judge({ "": "" })).says, "dead 1");
  assert.equal((await judge({ "": "<html><body>Parked" })).says, "dead 2");
  assert.equal((await judge({ "": VIDEO })).says, "ok 0", "a stream without a playlist");
  assert.equal((await judge({ "": "something else" })).says, "unsure 0");
  assert.equal((await judge({ "": '<?xml version="1.0"?><MPD type="dynamic"></MPD>' })).says, "ok 0");
  assert.equal((await judge({ "": "<MPD><ContentProtection/></MPD>" })).says, "dead 2");
});

test("errors: a dead server, a certificate the player does not check, silence", async () => {
  assert.equal((await judge({ "": { code: "ENOTFOUND" } })).says, "dead 1");
  assert.equal((await judge({ "": { code: "ECONNREFUSED" } })).says, "dead 1");
  assert.equal((await judge({ "": { code: "EPRIVATE" } })).says, "dead 2");
  assert.equal((await judge({ "": { code: "CERT_HAS_EXPIRED" } })).says, "unsure 0");
  assert.equal((await judge({ "": { code: "HPE_INVALID_HEADER_TOKEN" } })).says, "unsure 0");
  assert.equal((await judge({ "": "hang" }, 30)).says, "unsure 1");
});

test("a master playlist: the best variant, else the next one; every request with the source's headers", async () => {
  const good = await judge({ "": master, "high.m3u8": playlist("h.ts"), "h.ts": VIDEO });
  assert.equal(good.says, "ok 0");
  assert.deepEqual(
    good.net.requests.map(({ url }) => url.split("/").at(-1)),
    ["index.m3u8", "high.m3u8", "h.ts"],
  );
  for (const { headers } of good.net.requests)
    assert.deepEqual(headers, { "User-Agent": "TV/1", Referer: "https://a.example/" });
  assert.equal((await judge({ "": master, "high.m3u8": 404, "low.m3u8": playlist("l.ts"), "l.ts": VIDEO })).says, "ok 0");
  assert.equal((await judge({ "": master })).says, "dead 2");
});

test("protected streams are dead unless one of the keys is a plain one", async () => {
  const widevine = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n';
  const plain = '#EXT-X-KEY:METHOD=AES-128,URI="key"\n';
  const secret = Buffer.from("encrypted bytes, not text \u0000");
  assert.equal((await judge({ "": playlist("p.ts", widevine), "p.ts": secret })).says, "dead 2");
  assert.equal((await judge({ "": playlist("p.ts", plain), "p.ts": secret })).says, "ok 0");
  assert.equal((await judge({ "": playlist("p.ts", plain + widevine), "p.ts": secret })).says, "ok 0");
  assert.equal((await judge({ "": playlist("p.ts", "#EXT-X-KEY:METHOD=NONE\n"), "p.ts": VIDEO })).says, "ok 0");
});

test("a live playlist starts three pieces before its end, a recording at its beginning", () => {
  const live = "#EXTM3U\n" + ["1", "2", "3", "4", "5"].map((n) => `#EXTINF:6,\n${n}.ts\n`).join("");
  const pieces = (text: string) => readPlaylist(text, URL_).pieces.map(({ url }) => url.split("/").at(-1));
  assert.deepEqual(pieces(live), ["3.ts", "4.ts"]);
  assert.deepEqual(pieces(live + "#EXT-X-ENDLIST\n"), ["1.ts", "2.ts"]);
  assert.equal(readPlaylist(live + "#EXT-X-ENDLIST\n", URL_).ends, true);
});

test("a piece that just left the live window: the next one decides", async () => {
  const text = "#EXTM3U\n#EXTINF:6,\n1.ts\n#EXTINF:6,\n2.ts\n";
  assert.equal((await judge({ "": text, "1.ts": 404, "2.ts": VIDEO })).says, "ok 0");
});

test("video is known by its bytes", () => {
  const bytes = (...start: (number | string)[]) =>
    Buffer.concat([...start.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from([part]))), Buffer.alloc(16)]);
  for (const good of [VIDEO, bytes(0, 0, 0, 24, "ftypisom"), bytes(0, 0, 0, 24, "moof"), bytes("ID3"), bytes("FLV"), bytes(0xff, 0xf1), bytes(0x1a, 0x45, 0xdf, 0xa3)])
    assert.equal(isMedia(good), true);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(300), bytes(0x89, "PNG"), Buffer.from("#EXTM3U and more"), Buffer.from("<html></html>")])
    assert.equal(isMedia(bad), false);
});

test("the user's change of mind ends a check at once", async () => {
  const net = new Net();
  net.servers.set(URL_, "hang");
  const stop = new AbortController();
  const checking = probe(source, net.client(), stop.signal);
  setTimeout(() => stop.abort(), 10);
  await assert.rejects(checking, { name: "AbortError" });
});
