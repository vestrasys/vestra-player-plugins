import assert from "node:assert/strict";
import test from "node:test";
import {
  addressOf,
  buildChannels,
  cleanHeader,
  cleanText,
  decodeChannels,
  encodeChannels,
  headersOf,
  isPublicAddress,
  keyOf,
  publicUrl,
} from "../data.ts";
import { publicLookup } from "../http.ts";
import { countryNames } from "../names.ts";
import { channel, type Data, logo, sample, stream } from "./fake.ts";

const build = (change: (data: Data) => void = () => {}) => {
  const data = sample();
  change(data);
  return buildChannels(data, { today: "2026-12-22", minimum: 1 });
};
const named = (channels: ReturnType<typeof build>, key: string) => channels.find((each) => each.key === key);

test("adult, closed, blocklisted and unknown channels are left out, also their streams", () => {
  const channels = build((data) => {
    data.channels.push(
      channel("Adult.us", "Adult", { is_nsfw: true }),
      channel("Marked.us", "Marked", { categories: ["xxx"] }),
      channel("Unsaid.us", "Unsaid", { is_nsfw: undefined }),
      channel("Closed.us", "Closed", { closed: "2020-01-01" }),
      channel("Closing.us", "Closing", { closed: "2031-01-01" }),
      channel("Blocked.de", "Blocked"),
    );
    for (const id of ["Adult.us", "Marked.us", "Unsaid.us", "Closed.us", "Closing.us", "Blocked.de", "Nobody.xx"])
      data.streams.push(stream(id, `https://x.example/${id}.m3u8`, { title: id }));
  });
  assert.deepEqual(
    channels.map(({ key }) => key),
    ["Alpha.de", "Beta.fr", "Closing.us", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de"],
  );
});

test("broken entries are skipped, the rest stays", () => {
  const channels = build((data) => {
    data.streams.push(
      null as never,
      [] as never,
      "text" as never,
      {} as never,
      stream("Zulu.de", "ftp://x.example/a.ts"),
      stream("Zulu.de", "rtmp://x.example/a"),
      stream("Zulu.de", "http://"),
      stream("Zulu.de", "https://user:secret@x.example/a.m3u8"),
      stream("Zulu.de", "http://192.168.1.10/a.m3u8"),
      stream("Zulu.de", "http://router/a.m3u8"),
      stream("Zulu.de", "https://www.youtube.com/watch?v=1"),
      stream("Zulu.de", `https://x.example/${"a".repeat(5000)}`),
      stream("Zulu.de", 7 as never),
      stream("../../Zulu.de", "https://x.example/b.m3u8"),
      stream(null, "https://x.example/c.m3u8", { title: "\u0000\u202e" }),
      // The same address again.
      stream("Zulu.de", "https://z.example/1.m3u8"),
      // Odd values of the other fields cost only those.
      stream("Zulu.de", "https://z.example/2.m3u8", { quality: "best", labels: "x", user_agent: "a\r\nX: 1", referrer: "javascript:1" }),
    );
    data.channels.push({} as never, channel("Nameless.de", " \u200b "));
    data.logos.push(null as never, {} as never);
    data.blocklist.push({} as never);
  });
  assert.equal(channels.length, 6);
  assert.deepEqual(named(channels, "Zulu.de")!.sources, [
    { url: "https://z.example/1.m3u8", quality: "", agent: null, referrer: null },
    { url: "https://z.example/2.m3u8", quality: "", agent: null, referrer: null },
  ]);
});

test("files that are not the list are refused", () => {
  const parts = ["streams", "channels", "logos", "feeds", "blocklist"] as const;
  for (const name of parts) assert.throws(() => build((data) => (data[name] = { error: "moved" } as never)), new RegExp(name));
  assert.throws(() => build((data) => (data.blocklist = [])), /blocklist/);
  assert.throws(() => build((data) => (data.streams = [])), /only 0 channels/);
  assert.throws(() => buildChannels(sample(), { today: "2026-12-22" }), /only 6 channels/);
});

test("sources: the main programme for everyone first, then the picture", () => {
  const url = (name: string) => `https://s.example/${name}`;
  const [found] = buildChannels(
    {
      ...sample(),
      channels: [channel("One.us", "One")],
      feeds: [{ channel: "One.us", id: "East", is_main: true }],
      streams: [
        stream("One.us", url("west"), { feed: "West", quality: "1080p" }),
        stream("One.us", url("geo"), { feed: "East", quality: "2160p", labels: ["Geo-blocked"] }),
        stream("One.us", url("sometimes"), { feed: "East", quality: "1080p", labels: ["Not 24/7"] }),
        stream("One.us", url("small"), { feed: "East", quality: "480p" }),
        stream("One.us", url("large"), { feed: "East", quality: "720p" }),
        stream("One.us", url("hd"), { feed: "HD", quality: "1080p" }),
      ],
    },
    { today: "2026-12-22", minimum: 1 },
  );
  assert.deepEqual(
    found!.sources.map((source) => source.url.split("/").at(-1)),
    ["hd", "large", "small", "sometimes", "west", "geo"],
  );
});

test("streams without a channel go under their title, equal titles together", () => {
  const loose = named(build(), "t:loose tv")!;
  assert.equal(loose.name, "Loose TV");
  assert.equal(loose.country, "");
  assert.equal(loose.sources.length, 2);
});

test("logos: only https PNG and JPEG of a size the player takes", () => {
  const of = (...logos: ReturnType<typeof logo>[]) => named(build((data) => (data.logos = logos)), "Zulu.de")!.logo;
  const ok = logo("Zulu.de", "https://l.example/z.jpg", { format: "JPEG" });
  assert.equal(of(logo("Zulu.de", "https://l.example/z.svg", { format: "SVG" }), ok), ok.url);
  assert.equal(of(logo("Zulu.de", "https://l.example/z.webp", { format: "WebP" })), "");
  assert.equal(of(logo("Zulu.de", "http://l.example/z.png")), "");
  assert.equal(of(logo("Zulu.de", "https://10.0.0.1/z.png")), "");
  assert.equal(of(logo("Zulu.de", "https://l.example/z.png", { width: 9000 })), "");
  assert.equal(of(logo("Zulu.de", "https://l.example/z.png", { in_use: false })), "");
});

test("the order: by name without leading punctuation, letters first, digits after them, other scripts between", () => {
  const names = [":24", "¡OPA!", ".red", "&TV", "24 Horas", "9X", "Élan", "Zed", "***", "Мир", "中央", "10 TV", "(A) One"];
  const channels = build((data) => {
    data.channels = names.map((name, n) => channel(`N${n}.de`, name));
    data.streams = names.map((_, n) => stream(`N${n}.de`, `https://n.example/${n}`));
  });
  assert.deepEqual(
    channels.map(({ name }) => name),
    ["(A) One", "Élan", "¡OPA!", ".red", "&TV", "Zed", "Мир", "中央", "9X", "10 TV", ":24", "24 Horas", "***"],
  );
});

test("text: one clean line of bounded length", () => {
  assert.equal(cleanText("  a\r\n\tb\u0000c\u202e\u200b "), "a b c");
  assert.equal(cleanText("می\u200cشود"), "می\u200cشود", "the joiner of Persian stays");
  assert.equal(cleanText("x\ud800y"), "xy", "half a character would break the message to the player");
  assert.equal(cleanText("😀".repeat(200)), "😀".repeat(120));
  assert.equal(cleanText(5), "");
});

test("headers: printable, bounded, without the playlist line they were copied from", () => {
  assert.equal(cleanHeader("#EXTVLCOPT:http-user-agent=Mozilla/5.0 (X, like Y)"), "Mozilla/5.0 (X, like Y)");
  for (const bad of ["a\nb", "a\u0000", "ü", "", "  ", "x".repeat(600), null, 3]) assert.equal(cleanHeader(bad), null);
  const [alpha] = build();
  assert.deepEqual(headersOf(alpha!.sources[0]!), { "User-Agent": "Mozilla/5.0" });
  assert.deepEqual(headersOf(alpha!.sources[1]!), { "User-Agent": "TV/1", Referer: "https://a.example/" });
});

test("addresses of the local network are refused in every spelling", () => {
  for (const bad of [
    "http://localhost/a",
    "http://nas.local/a",
    "http://printer/a",
    "http://127.0.0.1/a",
    "http://127.1/a",
    "http://0x7f.0.0.1/a",
    "http://2130706433/a",
    "http://0177.0.0.1/a",
    "http://10.1.2.3/a",
    "http://172.31.0.1/a",
    "http://169.254.169.254/latest",
    "http://[::1]/a",
    "http://[::ffff:127.0.0.1]/a",
    "http://[fe80::1]/a",
    "http://[fd00::1]/a",
    "http://localhost./a",
    "http://[::7f00:1]/a",
    "http://[::127.0.0.1]/a",
    "http://[64:ff9b::10.0.0.1]/a",
    "http://[64:ff9b:1::a00:1]/a",
    "http://[2002:c0a8:0101::1]/a",
    "http://[fec0::1]/a",
    "file:///etc/passwd",
    "https://exa mple.org/",
  ])
    assert.equal(publicUrl(bad), null, bad);
  for (const good of ["http://93.184.216.34:8080/a", "https://tv.example/a?b=c", "http://[2606:4700::1111]/a", "http://[64:ff9b::5db8:d822]/a", "http://[2002:5db8:d822::1]/a"])
    assert.equal(publicUrl(good), good);
  // The address range VPN and proxy programs answer with.
  assert.equal(isPublicAddress("198.18.0.7"), true);
  assert.equal(isPublicAddress("::ffff:10.0.0.1"), false);
});

test("a public name that points to the local network is refused at the connection", async () => {
  // "localhost" is answered by the system itself, without the network.
  const error = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
    publicLookup("localhost", { all: true }, (failure) => resolve(failure)),
  );
  assert.equal(error?.code, "EPRIVATE");
});

test("a channel's address leads back to it; other addresses of the site are not ours", () => {
  for (const each of build()) assert.equal(keyOf(addressOf(each)), each.key);
  assert.equal(addressOf({ key: "Alpha.de", name: "x" }), "https://iptv-org.github.io/channels/de/Alpha");
  assert.equal(addressOf({ key: "t:a&b tv", name: "A&B TV" }), "https://iptv-org.github.io/?q=A%26B%20TV");
  for (const other of [
    null,
    "",
    "https://iptv-org.github.io/iptv/index.m3u",
    "https://iptv-org.github.io/",
    "https://iptv-org.github.io/channels/de",
    "https://iptv-org.github.io/channels/de/a/b",
    "https://iptv-org.github.io.evil.example/channels/de/Alpha",
    "C:\\a.mkv",
  ])
    assert.equal(keyOf(other), null, String(other));
});

test("the stored form gives the same channels; anything else is not read", () => {
  const channels = build();
  assert.deepEqual(decodeChannels(encodeChannels(channels, 5)), { channels, fetched: 5 });
  const text = encodeChannels(channels, 5);
  for (const bad of ["", "{}", "null", "[]", text.slice(0, -20), text.replace('"format":2', '"format":1'), '{"format":2,"fetched":1,"channels":[[1]]}'])
    assert.equal(decodeChannels(bad), null, bad.slice(0, 30));
});

test("country names in the player's language", () => {
  assert.equal(countryNames("de")("DE"), "Deutschland");
  assert.equal(countryNames("zh-Hans")("UK"), "英国");
  assert.equal(countryNames("en")(""), "");
  assert.equal(countryNames("en")("QQ"), "QQ");
});
