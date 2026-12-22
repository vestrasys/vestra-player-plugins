import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import { TestHost } from "@vestra-player/sdk/testing";
import { BACKGROUND } from "../checks.ts";
import { PANEL } from "../panel.ts";
import { freezeLimit, TUNING } from "../tuner.ts";
import {
  directory,
  eventually,
  keys,
  listed,
  Net,
  patience,
  pause,
  playlist,
  prop,
  quick,
  row,
  rows,
  start,
  stream,
  channel,
  VIDEO,
  view,
} from "./fake.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ALPHA = "https://iptv-org.github.io/channels/de/Alpha";
const A = (n: number) => `https://a.example/${n}.m3u8`;
const ICON = fileURLToPath(new URL("assets/blank.png", directory));

before(quick);

const countries = (host: TestHost) => (prop(host, "country-rows") as { name: string }[]).map(({ name }) => name);

/** A copy of what a run left in its data directory, for the next one. */
async function carried(host: TestHost) {
  const copy = await mkdtemp(join(tmpdir(), "livetv-"));
  await cp(host.dataDirectory, copy, { recursive: true });
  return copy;
}
const health = async (host: TestHost) => {
  const text = await readFile(join(host.dataDirectory, "health.json"), "utf8").catch(() => '{"sources":{}}');
  return Object.values(JSON.parse(text).sources) as number[][];
};
const asked = (net: Net, part: string) => net.requests.filter(({ url }) => url.includes(part)).length;

// ---------------------------------------------------------------- the list, search and filters

test("the tab lists the channels with country and quality, in the player's language", async () => {
  const { host, stop } = await start({ locale: "zh-Hans" });
  try {
    await listed(host);
    assert.deepEqual(keys(host), ["Alpha.de", "Beta.fr", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de"]);
    assert.deepEqual(rows(host)[0], {
      key: "Alpha.de",
      name: "Alpha Nachrichten",
      letter: "A",
      detail: "德国 · 1080p",
      favourite: false,
      failed: false,
    });
    assert.equal(row(host, "t:loose tv")!.detail, "576p");
    // Two channels of one name are told apart by their country.
    assert.deepEqual([row(host, "Twin.uk")!.detail, row(host, "Twin.us")!.detail], ["英国", "美国"]);
    await eventually(host, () => {
      assert.deepEqual([...countries(host)].sort(), ["德国", "所有国家/地区", "法国", "美国", "英国"].sort());
      assert.equal(countries(host)[0], "所有国家/地区");
      assert.equal(prop(host, "country"), "所有国家/地区");
      assert.deepEqual([...(prop(host, "categories") as string[])].sort(), ["所有类别", "收藏", "少儿", "体育", "新闻"].sort());
    });
  } finally {
    await stop();
  }
});

test("search looks in all names without case and accents, all words must fit; no match says so", async () => {
  const { host, stop } = await start();
  try {
    await listed(host);
    const search = async (query: string, expected: string[]) => {
      host.mounted().emit("query-changed", query);
      await eventually(host, () => assert.deepEqual(keys(host), expected));
    };
    await search("beta", ["Beta.fr"]);
    await search("  TELE béta ", ["Beta.fr"]);
    await search("erste", ["Alpha.de"]);
    await search("twin", ["Twin.uk", "Twin.us"]);
    await search("l", ["t:loose tv", "Alpha.de", "Beta.fr", "Zulu.de"]);
    await search("nothing like it", []);
    assert.equal(prop(host, "message"), "No channels found.");
    assert.equal(prop(host, "can-retry"), false);
    await search("", ["Alpha.de", "Beta.fr", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de"]);
  } finally {
    await stop();
  }
});

test("typing is never overwritten: the box's text is written back only once typing has ended", async () => {
  PANEL.echo = 400;
  const { host, stop } = await start();
  try {
    await listed(host);
    const panel = host.mounted();
    for (const text of ["t", "tw", "twi", "twin"]) {
      panel.emit("query-changed", text);
      await host.settle();
      assert.equal(prop(host, "query"), "", "nothing written while keys come");
    }
    await eventually(host, () => assert.equal(prop(host, "query"), "twin"));
  } finally {
    quick();
    await stop();
  }
});

test("the filters narrow the list, together with each other and the search", async () => {
  const { host, stop } = await start();
  try {
    await listed(host);
    const panel = host.mounted();
    const index = (name: string, text: string) => (prop(host, name) as string[]).indexOf(text);
    await eventually(host, () => assert.ok(countries(host).includes("Germany")));
    const top = prop(host, "scroll-top") as number;
    panel.emit("country-chosen", "DE");
    await eventually(host, () => assert.deepEqual(keys(host), ["Alpha.de", "Zulu.de"]));
    assert.ok((prop(host, "scroll-top") as number) > top, "another list starts at its top");
    await eventually(host, () => assert.deepEqual([prop(host, "country"), prop(host, "country-key")], ["Germany", "DE"]));
    panel.emit("category-chosen", index("categories", "News"));
    await eventually(host, () => assert.deepEqual(keys(host), ["Alpha.de"]));
    panel.emit("country-chosen", "");
    await eventually(host, () => assert.deepEqual(keys(host), ["Alpha.de", "Beta.fr"]));
    panel.emit("query-changed", "beta");
    await eventually(host, () => assert.deepEqual(keys(host), ["Beta.fr"]));
  } finally {
    await stop();
  }
});

test("the country list is searched by the shown name, the English one and the code; all countries stay first", async () => {
  const { host, stop } = await start({ locale: "de" });
  try {
    await listed(host);
    const found = async (query: string, expected: string[]) => {
      host.mounted().emit("country-searched", query);
      await eventually(host, () => {
        assert.deepEqual(countries(host), [host.translate("All countries"), ...expected], query);
        assert.equal(prop(host, "country-query"), query, "it says what the rows answer");
      });
    };
    await eventually(host, () => assert.equal(countries(host).length, 5));
    await found("deutsch", ["Deutschland"]);
    await found("GERMANY", ["Deutschland"]);
    await found("de", ["Deutschland"]);
    await found("uk", ["Vereinigtes Königreich"]);
    await found("gb", ["Vereinigtes Königreich"]);
    await found(" united  konig", []);
    await found("vereinigteskonigreich", ["Vereinigtes Königreich"]);
    await found("united states", ["Vereinigte Staaten"]);
    await found("ereinigte", ["Vereinigte Staaten", "Vereinigtes Königreich"]);
    await found("(", ["Deutschland", "Frankreich", "Vereinigte Staaten", "Vereinigtes Königreich"]);
    assert.equal(keys(host).length, 6, "searching changes no filter");
    host.mounted().emit("country-chosen", "XX");
    await host.settle(20);
    assert.equal(prop(host, "country-key"), "");
  } finally {
    await stop();
  }
});

test("Favorites in the category filter: only them, with search and country; a row stays when its star goes", async () => {
  const { host, stop } = await start();
  try {
    await listed(host);
    const panel = host.mounted();
    const shows = (expected: string[]) => eventually(host, () => assert.deepEqual(keys(host), expected));
    const categories = prop(host, "categories") as string[];
    assert.deepEqual(categories.slice(0, 2), ["All categories", "Favorites"]);
    panel.emit("category-chosen", 1);
    await shows([]);
    await eventually(host, () =>
      assert.equal(prop(host, "message"), "No favorites yet. Click the star of a channel to add it."),
    );
    panel.emit("category-chosen", 0);
    await shows(["Alpha.de", "Beta.fr", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de"]);
    for (const key of ["Zulu.de", "Alpha.de", "Twin.us"]) panel.emit("star", key);
    panel.emit("category-chosen", 1);
    await shows(["Alpha.de", "Twin.us", "Zulu.de"]);
    panel.emit("star", "Twin.us");
    await eventually(host, () => assert.equal(row(host, "Twin.us")!.favourite, false));
    await shows(["Alpha.de", "Twin.us", "Zulu.de"]);
    panel.emit("country-chosen", "DE");
    await shows(["Alpha.de", "Zulu.de"]);
    panel.emit("query-changed", "zu");
    await shows(["Zulu.de"]);
    panel.emit("query-changed", "zzz");
    await shows([]);
    await eventually(host, () => assert.equal(prop(host, "message"), "No channels found."));
  } finally {
    await stop();
  }
});

test("the channel watched last is first and selected after a restart, and is not played by itself", async () => {
  const net = new Net();
  net.works("https://t.example/us.m3u8");
  const all = ["Alpha.de", "Beta.fr", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de"];
  const first = await start({ net });
  await listed(first.host);
  first.host.mounted().emit("star", "Beta.fr");
  first.host.mounted().emit("play", "Twin.us");
  await eventually(first.host, () => assert.equal(first.host.source.phase, "ready"));
  first.player.plays(4);
  await first.host.settle();
  // A failed try after it does not count.
  await first.player.open("https://iptv-org.github.io/channels/de/Zulu");
  await first.host.settle();
  assert.deepEqual(keys(first.host), all, "no row moves while the player runs");
  await first.host.settle(400);
  const data = await carried(first.host);
  const session = first.host.sessionStorage;
  await first.stop();

  // The plugin alone starts again (after standby): nothing moves either.
  const again = await start({ net, dataDirectory: data, sessionStorage: session });
  await listed(again.host);
  assert.equal(keys(again.host)[0], "Beta.fr");
  await again.stop();

  net.requests = [];
  const second = await start({ net, dataDirectory: data });
  await listed(second.host);
  assert.deepEqual(keys(second.host), ["Twin.us", "Beta.fr", "Alpha.de", "t:loose tv", "Twin.uk", "Zulu.de"]);
  await eventually(second.host, () => assert.equal(prop(second.host, "selected-index"), 0));
  await second.host.settle(50);
  assert.deepEqual([net.requests, second.player.given, second.host.sent("source.submit")], [[], [], []]);
  assert.equal(second.host.source.phase, "empty");
  // With a filter or a search the usual order holds.
  second.host.mounted().emit("query-changed", "t");
  await eventually(second.host, () => assert.ok(keys(second.host).indexOf("Twin.us") > 0));
  second.host.mounted().emit("query-changed", "");
  await eventually(second.host, () => assert.equal(keys(second.host)[0], "Twin.us"));
  second.host.mounted().emit("country-chosen", "US");
  await eventually(second.host, () => assert.deepEqual(keys(second.host), ["Twin.us"]));
  await second.stop();

  // It left the list: simply not there; when it returns, it is first again.
  const gone = new Net();
  gone.data.streams = gone.data.streams.filter((each) => each.channel !== "Twin.us");
  await rm(join(data, "channels.json"));
  const third = await start({ net: gone, dataDirectory: data });
  await listed(third.host);
  assert.deepEqual(keys(third.host), ["Beta.fr", "Alpha.de", "t:loose tv", "Twin.uk", "Zulu.de"]);
  assert.equal(prop(third.host, "selected-index"), -1);
  await third.stop();
  await rm(join(data, "channels.json"));
  const fourth = await start({ net, dataDirectory: data });
  try {
    await listed(fourth.host);
    assert.equal(keys(fourth.host)[0], "Twin.us");
  } finally {
    await fourth.stop();
    await rm(data, { recursive: true });
  }
});

test("the selection moves with the keys and stays on its channel in another list", async () => {
  const { host, stop } = await start();
  try {
    await listed(host);
    const panel = host.mounted();
    const selected = (index: number) => eventually(host, () => assert.equal(prop(host, "selected-index"), index));
    panel.emit("select-step", 1);
    await selected(0);
    panel.emit("select-step", 1);
    await selected(1);
    panel.emit("select-step", -5);
    await selected(0);
    panel.emit("select", "Twin.us");
    await selected(4);
    panel.emit("query-changed", "twin");
    await selected(1);
    panel.emit("query-changed", "zulu");
    await selected(-1);
  } finally {
    await stop();
  }
});

test("favourites: first in every list, kept across restarts, also when a channel is not listed for a while", async () => {
  const net = new Net();
  const first = await start({ net });
  await listed(first.host);
  first.host.mounted().emit("star", "Zulu.de");
  first.host.mounted().emit("star", "Twin.us");
  first.host.mounted().emit("star", "Beta.fr");
  first.host.mounted().emit("star", "Beta.fr");
  first.host.mounted().emit("star", "No.such");
  await eventually(first.host, () => {
    assert.equal(row(first.host, "Zulu.de")!.favourite, true);
    assert.equal(row(first.host, "Beta.fr")!.favourite, false);
  });
  assert.equal(keys(first.host)[0], "Alpha.de", "a row does not run from under the pointer");
  await first.host.settle(400);
  const data = await carried(first.host);
  await first.stop();

  const gone = new Net();
  gone.data.channels = gone.data.channels.filter(({ id }) => id !== "Zulu.de");
  await rm(join(data, "channels.json"));
  const second = await start({ net: gone, dataDirectory: data });
  await listed(second.host);
  assert.deepEqual(keys(second.host), ["Twin.us", "Alpha.de", "Beta.fr", "t:loose tv", "Twin.uk"]);
  second.host.mounted().emit("star", "Alpha.de");
  await second.stop();

  await rm(join(data, "channels.json"));
  const third = await start({ net, dataDirectory: data });
  try {
    await listed(third.host);
    assert.deepEqual(keys(third.host).slice(0, 3), ["Alpha.de", "Twin.us", "Zulu.de"]);
  } finally {
    await third.stop();
    await rm(data, { recursive: true });
  }
});

test("search, filters, selection and scroll survive standby", async () => {
  const first = await start();
  await listed(first.host);
  first.host.mounted().emit("query-changed", "twin");
  await eventually(first.host, () => assert.equal(keys(first.host).length, 2));
  first.host.mounted().emit("select", "Twin.us");
  view(first.host, 1, 20, 44);
  await first.host.settle(600);
  const session = first.host.sessionStorage;
  await first.stop();
  const second = await start({ sessionStorage: session });
  try {
    await eventually(second.host, () => {
      assert.deepEqual(keys(second.host), ["Twin.uk", "Twin.us"]);
      assert.equal(prop(second.host, "query"), "twin");
      assert.equal(prop(second.host, "selected-index"), 1);
      assert.equal(prop(second.host, "show-y"), 44);
    });
  } finally {
    await second.stop();
  }
});

// ---------------------------------------------------------------- the stored list

test("the list is fetched once and used for a day, then fetched again while the old one shows", async () => {
  const clock = { ahead: 0 };
  const first = await start({ clock });
  await listed(first.host);
  assert.deepEqual(first.net.downloads.sort(), ["blocklist", "channels", "feeds", "logos", "streams"]);
  const data = await carried(first.host);
  await first.stop();

  const net = new Net();
  const second = await start({ net, dataDirectory: data, clock });
  await listed(second.host);
  await pause(50);
  assert.deepEqual(net.downloads, [], "the stored list is young");
  await second.stop();

  clock.ahead = DAY + 1000;
  net.data.channels.push(channel("New.de", "New"));
  net.data.streams.push(stream("New.de", "https://n.example/1.m3u8"));
  const third = await start({ net, dataDirectory: data, clock });
  try {
    await eventually(third.host, () => assert.ok(row(third.host, "New.de")));
    assert.equal(net.downloads.length, 5);
  } finally {
    await third.stop();
    await rm(data, { recursive: true });
  }
});

test("offline without a list: it says so, and Retry loads it", async () => {
  const net = new Net();
  net.offline = true;
  const { host, stop } = await start({ net, locale: "zh-Hans" });
  try {
    await eventually(host, () => {
      assert.equal(prop(host, "message"), "没有网络连接。");
      assert.equal(prop(host, "can-retry"), true);
    });
    net.offline = false;
    host.mounted().emit("retry");
    await listed(host);
    assert.equal(prop(host, "can-retry"), false);
  } finally {
    await stop();
  }
});

test("a site that answers nonsense is a failure of the list, not of the network", async () => {
  const net = new Net();
  net.files.set("streams", 503);
  const { host, stop } = await start({ net });
  try {
    await eventually(host, () => assert.equal(prop(host, "message"), "The channel list could not be loaded."));
  } finally {
    await stop();
  }
});

test("offline, or a bad download, with a stored list: the list stays, on disk too", async () => {
  const clock = { ahead: 0 };
  const first = await start({ clock });
  await listed(first.host);
  const data = await carried(first.host);
  await first.stop();
  const file = join(data, "channels.json");
  const stored = await readFile(file, "utf8");
  clock.ahead = 2 * DAY;

  const whole = JSON.stringify(new Net().data.streams);
  const bad: ((net: Net) => void)[] = [
    (net) => (net.offline = true),
    (net) => net.files.set("streams", whole.slice(0, whole.length / 2)),
    (net) => net.files.set("channels", "<html>moved</html>"),
    (net) => net.files.set("logos", '{"message":"gone"}'),
    (net) => net.files.set("blocklist", "[]"),
    (net) => net.files.set("feeds", 404),
    // A cut list that still parses: under half the channels.
    (net) => (net.data.streams = net.data.streams.slice(0, 4)),
  ];
  for (const [index, spoil] of bad.entries()) {
    const net = new Net();
    spoil(net);
    const { host, stop } = await start({ net, dataDirectory: data, clock });
    await listed(host);
    await eventually(host, () => assert.ok(net.downloads.length > 0));
    await pause(index < 2 ? 100 : 250);
    await host.settle();
    assert.equal(keys(host).length, 6, `case ${index}`);
    assert.equal(await readFile(file, "utf8"), stored, `case ${index}`);
    // Not again and again: the next try waits.
    const tries = net.downloads.length;
    host.emit("layout.changed", { bottom: null, sidebar: null, adjust: null, backdrop: null });
    await host.settle(20);
    assert.equal(net.downloads.length, tries);
    await stop();
    assert.deepEqual((await readdir(data)).filter((name) => name.endsWith(".tmp")), []);
  }
  await rm(data, { recursive: true });
});

test("a damaged stored list is fetched anew", async () => {
  const data = await mkdtemp(join(tmpdir(), "livetv-"));
  await writeFile(join(data, "channels.json"), '{"format":1,"channels":[');
  await writeFile(join(data, "favourites.json"), '{"channels":"x"}');
  await writeFile(join(data, "health.json"), '{"sources":{"a":"b","c":[1,2]}}');
  const { host, net, stop } = await start({ dataDirectory: data });
  try {
    await listed(host);
    assert.equal(net.downloads.length, 5);
  } finally {
    await stop();
    await rm(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- playing

test("a double-click plays the channel by its lasting address, with its title and the source's headers", async () => {
  const { host, net, player, stop } = await start();
  try {
    net.servers.set(A(1), 404);
    net.works(A(2));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    assert.equal(host.source.source, ALPHA);
    assert.deepEqual(player.given, [
      { title: "Alpha Nachrichten", url: A(2), headers: { "User-Agent": "TV/1", Referer: "https://a.example/" } },
    ]);
    await eventually(host, () => assert.equal(prop(host, "playing-key"), "Alpha.de"));
    const probe = net.requests.find(({ url }) => url === A(2))!;
    assert.deepEqual(probe.headers, player.given[0]!.headers, "the check asks as the player will");
    assert.deepEqual(host.osd, []);
  } finally {
    await stop();
  }
});

test("the address works from the playlist after a restart, with the tab never shown", async () => {
  const net = new Net();
  net.works(A(1));
  const first = await start({ net });
  await listed(first.host);
  const data = await carried(first.host);
  await first.stop();
  net.downloads = [];
  for (const dataDirectory of [data, undefined]) {
    const { host, player, stop } = await start({ net, dataDirectory, hidden: true });
    assert.equal(await player.open(ALPHA), null);
    assert.equal(player.given[0]!.url, A(1));
    assert.equal(net.downloads.length, dataDirectory ? 0 : 5, "without a stored list it is fetched");
    assert.equal(rows(host).length, 0);
    await stop();
  }
  await rm(data, { recursive: true });
});

test("other addresses of the site pass through unchanged", async () => {
  const { player, net, stop } = await start({ hidden: true });
  try {
    const other = "https://iptv-org.github.io/iptv/index.m3u";
    assert.equal(await player.open(other), null);
    assert.deepEqual(player.given, [{ title: undefined, url: other }]);
    assert.deepEqual([net.downloads, net.requests], [[], []]);
  } finally {
    await stop();
  }
});

test("a channel that left the list, and one without a working source, say so in the user's language", async () => {
  const { host, player, stop } = await start({ locale: "zh-Hans" });
  try {
    await listed(host);
    assert.equal(await player.open("https://iptv-org.github.io/channels/de/Gone"), "此频道已不在列表中。");
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.deepEqual(host.osd, ["此频道目前没有可用的来源。"]));
    assert.equal(host.source.phase, "error");
    assert.equal(player.given.length, 0);
  } finally {
    await stop();
  }
});

test("a slow source does not hold up the next one; one that no check can judge gets the player's try", async () => {
  const { host, net, player, stop } = await start();
  try {
    net.servers.set(A(1), "hang");
    net.works(A(2));
    await listed(host);
    const began = Date.now();
    assert.equal(await player.open(ALPHA), null);
    assert.equal(player.given[0]!.url, A(2));
    assert.ok(Date.now() - began < 2000);

    net.servers.set(A(2), 404);
    net.servers.set(A(1), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    host.openElsewhere("/movie.mkv");
    // What answered a moment ago is opened at once; fails there; then the doubtful one is tried.
    player.broken.add(A(2));
    void player.open(ALPHA);
    await eventually(host, () => assert.equal(player.given.at(-1)!.url, A(1)));
  } finally {
    await stop();
  }
});

test("a source the player cannot load is followed by the next; the last one ends it with a message", async () => {
  const { host, net, player, stop } = await start();
  try {
    for (const n of [1, 2, 3]) {
      net.works(A(n));
      player.broken.add(A(n));
    }
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.osd.at(-1), "Alpha Nachrichten: no source works right now."));
    assert.deepEqual(player.given.map(({ url }) => url), [A(1), A(2), A(3)]);
    assert.equal(host.osd.filter((text) => text === "Alpha Nachrichten: trying another source…").length, 2);
    await pause(100);
    assert.equal(player.given.length, 3, "no further try");
    assert.equal(host.listening.has("source.state"), true, "only the tab follows the player");
    // The user's own new try starts from the beginning.
    player.broken.clear();
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
  } finally {
    await stop();
  }
});

test("a source that never shows a frame is followed by the next one", async () => {
  patience(300);
  const { host, net, player, stop } = await start();
  try {
    net.works(A(1));
    net.works(A(2));
    player.frozen.add(A(1));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(player.given.at(-1)?.url, A(2)));
    assert.equal(player.given.length, 2);
  } finally {
    quick();
    await stop();
  }
});

test("a stream that stops in the middle: the same source again when it answers, else the next", async () => {
  patience(300);
  const { host, net, player, stop } = await start();
  try {
    net.works(A(1));
    net.works(A(2));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    player.plays(4);
    await host.settle();
    host.setSource({ phase: "ended", terminalReason: "natural" });
    await eventually(host, () => assert.equal(player.given.length, 2));
    // It just failed, so the untried one of the same rank does not outrank it: the data's order holds.
    assert.equal(player.given[1]!.url, A(1));
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    player.plays(4);
    await host.settle();
    net.servers.set(A(1), 404);
    // It stands still.
    await eventually(host, () => assert.equal(player.given.at(-1)!.url, A(2)));
  } finally {
    quick();
    await stop();
  }
});

const MPD = '<?xml version="1.0"?><MPD type="dynamic"></MPD>';

/** Alpha with a DASH source of the best picture before its other two. */
function withDash() {
  const net = new Net();
  const dash = "https://a.example/live.mpd";
  net.data.streams.unshift(stream("Alpha.de", dash, { quality: "2160p" }));
  net.data.streams = net.data.streams.filter(({ url }) => url !== A(3));
  net.servers.set(dash, MPD);
  return { net, dash };
}

test("DASH comes after the other sources, also when it answers first, and before those that just failed", async () => {
  const { net, dash } = withDash();
  net.works(A(2));
  const slow = net.client;
  net.client = () => {
    const client = slow();
    // Every other source takes longer than all of the stagger.
    return { ...client, get: async (url, options) => (url.endsWith(".mpd") || (await pause(60)), client.get(url, options)) };
  };
  const clock = { ahead: 0 };
  const { player, host, stop } = await start({ net, clock });
  try {
    await listed(host);
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, A(2));
    assert.equal(asked(net, ".mpd"), 0);
    net.servers.set(A(2), 404);
    clock.ahead = HOUR;
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, dash, "the only one left");
    net.works(A(2));
    clock.ahead = 3 * HOUR;
    player.plays(2);
    host.openElsewhere("/movie.mkv");
    await host.settle();
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, A(2), "a start is no proof for DASH, one failure long ago no reason to skip the other");
  } finally {
    await stop();
  }
});

test("a DASH source that played for long keeps its place", async () => {
  const { net, dash } = withDash();
  const clock = { ahead: 0 };
  const { player, host, stop } = await start({ net, clock });
  try {
    await listed(host);
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, dash);
    player.plays(4);
    await host.settle();
    host.openElsewhere("/movie.mkv");
    await host.settle();
    net.works(A(1));
    clock.ahead = 2 * HOUR;
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, dash);
  } finally {
    await stop();
  }
});

test("how long a stream may stand still follows the length of its pieces", () => {
  const { freeze, stall } = TUNING;
  Object.assign(TUNING, { freeze: 9000, stall: 25_000 });
  try {
    assert.equal(freezeLimit(0), 9000);
    assert.equal(freezeLimit(4), 9000);
    assert.equal(freezeLimit(6), 10_000);
    assert.equal(freezeLimit(10), 14_000);
    assert.equal(freezeLimit(60), 25_000);
    assert.equal(freezeLimit(undefined), 25_000);
  } finally {
    Object.assign(TUNING, { freeze, stall });
  }
});

/** A channel that plays from `A(1)`, whose pieces say nothing of their length, with a short limit for a freeze. */
async function freezing(others = true) {
  Object.assign(TUNING, { freeze: 120, slack: 0 });
  const net = new Net();
  net.works(A(1));
  net.servers.set(A(1), "#EXTM3U\n#EXTINF:6,\npiece.ts\n");
  net.works(A(2));
  if (!others) net.data.streams = net.data.streams.filter(({ url }) => url !== A(2) && url !== A(3));
  const run = await start({ net });
  await listed(run.host);
  run.host.mounted().emit("play", "Alpha.de");
  await eventually(run.host, () => assert.equal(run.host.source.phase, "ready"));
  run.player.plays(2);
  await run.host.settle();
  const stays = async (why: string) => {
    await pause(400);
    await run.host.settle();
    assert.equal(run.player.given.length, 1, why);
  };
  return {
    ...run,
    stays,
    stop: async () => {
      quick();
      await run.stop();
    },
  };
}

test("a freeze is short when another source waits: it takes over, and the frozen one loses its credit but is not dead", async () => {
  const { host, net, player, stop } = await freezing();
  try {
    await eventually(host, () => assert.equal(player.given.at(-1)!.url, A(2)), 2000);
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    // Opened again at once: not the one that froze.
    host.openElsewhere("/movie.mkv");
    await host.settle();
    await player.open(ALPHA);
    assert.equal(player.given.at(-1)!.url, A(2));
    await host.settle(2100);
    const frozen = (await health(host)).find((entry) => entry[4]! > 0)!;
    assert.deepEqual(frozen.slice(0, 4), [0, 0, 0, 0], "neither a success nor a failure");
    assert.equal(row(host, "Alpha.de")!.failed, false);
    // Also after a restart, and although it answers the check.
    const data = await carried(host);
    const clock = { ahead: 2 * HOUR };
    const second = await start({ net, dataDirectory: data, clock });
    await second.player.open(ALPHA);
    assert.equal(second.player.given[0]!.url, A(2));
    await second.stop();
    // After some days it is a source like any other.
    clock.ahead = 9 * DAY;
    const third = await start({ net, dataDirectory: data, clock });
    await third.player.open(ALPHA);
    assert.equal(third.player.given[0]!.url, A(1));
    await third.stop();
    await rm(data, { recursive: true });
  } finally {
    await stop();
  }
});

test("a freeze keeps the long limit when no other source waits", async () => {
  const { stays, stop } = await freezing(false);
  try {
    await stays("nothing to change to");
  } finally {
    await stop();
  }
});

test("a pause, a seek and an outage are followed by the long limit, not the short one", async () => {
  for (const [why, act] of [
    [
      "a pause and playing on",
      async ({ host }) => {
        await host.coreAction("play-pause").run();
        await pause(60);
        await host.coreAction("play-pause").run();
      },
    ],
    ["a seek", async ({ host }) => host.setSource({ position: 500 })],
    [
      "an outage",
      async ({ net }) => {
        net.offline = true;
        await pause(300);
        net.offline = false;
      },
    ],
  ] as [string, (run: Awaited<ReturnType<typeof freezing>>) => Promise<unknown>][]) {
    const run = await freezing();
    try {
      await act(run);
      await run.stays(why);
      // It plays on: from then on a freeze is one again.
      run.player.plays(1);
      await eventually(run.host, () => assert.equal(run.player.given.length, 2), 2000);
    } finally {
      await run.stop();
    }
  }
});

test("a pause is not a stall", async () => {
  patience(300);
  const { host, net, player, stop } = await start();
  try {
    net.works(A(1));
    net.works(A(2));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    player.plays(2);
    await host.coreAction("play-pause").run();
    await pause(500);
    await host.settle();
    assert.equal(player.given.length, 1);
    assert.equal(host.source.paused, true);
  } finally {
    quick();
    await stop();
  }
});

test("a recording served as a channel ends without a retry", async () => {
  const { host, net, player, stop } = await start();
  try {
    net.servers.set(A(1), `${playlist("piece.ts")}#EXT-X-ENDLIST\n`);
    net.servers.set("https://a.example/piece.ts", VIDEO);
    await listed(host);
    for (let time = 1; time <= 2; time++) {
      host.mounted().emit("play", "Alpha.de");
      await eventually(host, () => assert.equal(player.given.length, time));
      await eventually(host, () => assert.equal(host.source.phase, "ready"));
      player.plays(4);
      host.setSource({ phase: "ended", terminalReason: "natural" });
      await pause(100);
      await host.settle();
      assert.equal(player.given.length, time);
    }
    assert.deepEqual(host.osd, []);
  } finally {
    await stop();
  }
});

test("a source that fails again and again does not loop for ever, and costs other channels nothing", async () => {
  const changes = TUNING.changes;
  TUNING.changes = 3;
  const net = new Net();
  net.data.streams.push(stream("Zulu.de", "https://z.example/2.m3u8"));
  const { host, player, stop } = await start({ net });
  try {
    net.works(A(1));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    for (let time = 1; time <= 4; time++) {
      await eventually(host, () => assert.equal(player.given.length, time));
      await eventually(host, () => assert.equal(host.source.phase, "ready"));
      player.plays(4);
      await host.settle();
      host.setSource({ phase: "error", terminalReason: { failed: "gone" } });
    }
    // The other two sources had no turn.
    const last = "Alpha Nachrichten: stopped after several sources failed. Open it again to go on.";
    await eventually(host, () => assert.equal(host.osd.at(-1), last));
    await pause(50);
    assert.equal(player.given.length, 4);
    // The limit is this opening's: another channel, and this one opened again, start anew.
    net.works("https://z.example/1.m3u8");
    net.works("https://z.example/2.m3u8");
    player.broken.add("https://z.example/1.m3u8");
    host.mounted().emit("play", "Zulu.de");
    await eventually(host, () => assert.equal(player.given.at(-1)!.url, "https://z.example/2.m3u8"));
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    net.works(A(2));
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(player.given.at(-1)!.url, A(2)));
  } finally {
    TUNING.changes = changes;
    await stop();
  }
});

test("the user opens something else while a channel is looked for: it stays, silently, and nothing is marked", async () => {
  const { host, net, player, stop } = await start();
  try {
    net.servers.set(A(1), "hang");
    net.servers.set(A(2), "hang");
    net.servers.set(A(3), "hang");
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(net.requests.length, 3));
    host.openElsewhere("/movie.mkv");
    await pause(100);
    await host.settle(700);
    assert.equal(host.source.source, "/movie.mkv");
    assert.equal(player.given.length, 0);
    assert.deepEqual(host.osd, []);
    await host.settle(2100);
    assert.deepEqual(await health(host), []);
  } finally {
    await stop();
  }
});

test("another channel picked while the first is looked for is the one that plays", async () => {
  const { host, net, player, stop } = await start();
  try {
    net.servers.set(A(1), "hang");
    net.works("https://z.example/1.m3u8");
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.ok(asked(net, "a.example") > 0));
    host.mounted().emit("play", "Zulu.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    for (let i = 0; i < 6; i++) {
      player.plays(1);
      await host.settle(100);
    }
    assert.deepEqual(player.given.map(({ url }) => url), ["https://z.example/1.m3u8"]);
    assert.deepEqual(host.osd, []);
  } finally {
    await stop();
  }
});

test("the user opens a file just as a source fails: the plugin leaves it alone", async () => {
  const net = new Net();
  // Over http an answer proves nothing, so the network is asked for first: time for the user to act.
  net.data.streams = [
    stream("Zulu.de", "http://z.example/1.m3u8"),
    stream("Zulu.de", "http://z.example/2.m3u8"),
    ...net.data.streams.filter((each) => each.channel !== "Zulu.de"),
  ];
  net.works("http://z.example/1.m3u8");
  net.works("http://z.example/2.m3u8");
  const { host, player, stop } = await start({ net });
  try {
    await listed(host);
    host.mounted().emit("play", "Zulu.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    net.servers.set("https://iptv-org.github.io/api/blocklist.json", "hang");
    host.setSource({ phase: "error", terminalReason: { failed: "gone" } });
    await pause(20);
    host.openElsewhere("/movie.mkv");
    await pause(50);
    await host.settle();
    assert.equal(host.source.source, "/movie.mkv");
    assert.equal(player.given.length, 1);
    assert.deepEqual(host.osd, []);
  } finally {
    await stop();
  }
});

test("closing the player during the search for a source says nothing", async () => {
  const { host, net, plugin, stop } = await start();
  try {
    for (const n of [1, 2, 3]) net.servers.set(A(n), "hang");
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.ok(asked(net, "a.example") > 0));
    host.reset("source.submit");
    await plugin.player.close();
    await host.settle(600);
    assert.deepEqual(host.osd, []);
    assert.equal(host.source.phase, "empty");
  } finally {
    await stop();
  }
});

// ---------------------------------------------------------------- what worked and what failed

test("what played here comes first, what failed repeatedly sinks and is dimmed, until some days have passed", async () => {
  const clock = { ahead: 0 };
  const net = new Net();
  net.works(A(3));
  const first = await start({ net, clock });
  await listed(first.host);
  first.host.mounted().emit("play", "Alpha.de");
  await eventually(first.host, () => assert.equal(first.host.source.phase, "ready"));
  first.player.plays(4);
  // Beta's only source says 404: trying again at once is no second occasion, an hour later is.
  const beta = "https://iptv-org.github.io/channels/fr/Beta";
  await first.player.open(beta);
  await first.player.open(beta);
  await first.host.settle(50);
  assert.equal(row(first.host, "Beta.fr")!.failed, false);
  clock.ahead = HOUR;
  await first.player.open(beta);
  await eventually(first.host, () => assert.equal(row(first.host, "Beta.fr")!.failed, true));
  assert.equal(keys(first.host)[1], "Beta.fr", "the order changes only with the next list");
  await first.host.settle(2100);
  const data = await carried(first.host);
  await first.stop();

  net.requests = [];
  net.works(A(1));
  const second = await start({ net, dataDirectory: data, clock });
  await listed(second.host);
  assert.deepEqual(keys(second.host), ["Alpha.de", "t:loose tv", "Twin.uk", "Twin.us", "Zulu.de", "Beta.fr"]);
  clock.ahead += HOUR;
  await second.player.open(ALPHA);
  assert.equal(second.player.given[0]!.url, A(3), "the source that played is asked first");
  await second.stop();

  clock.ahead = 3 * DAY + 2 * HOUR;
  const third = await start({ net, dataDirectory: data, clock });
  await listed(third.host);
  assert.equal(row(third.host, "Beta.fr")!.failed, false, "another chance");
  await third.stop();

  clock.ahead = 8 * DAY;
  const fourth = await start({ net, dataDirectory: data, clock });
  try {
    await listed(fourth.host);
    await fourth.player.open(ALPHA);
    assert.equal(fourth.player.given[0]!.url, A(1), "an old success no longer counts");
  } finally {
    await fourth.stop();
    await rm(data, { recursive: true });
  }
});

test("a source that answered a moment ago is opened without asking again", async () => {
  const clock = { ahead: 0 };
  const { host, net, player, stop } = await start({ clock });
  try {
    net.works(A(1));
    await listed(host);
    await player.open(ALPHA);
    const requests = net.requests.length;
    host.openElsewhere("/movie.mkv");
    await player.open(ALPHA);
    assert.equal(net.requests.length, requests);
    host.openElsewhere("/movie.mkv");
    clock.ahead = HOUR;
    await player.open(ALPHA);
    assert.ok(net.requests.length > requests);
  } finally {
    await stop();
  }
});

/** Everything that was tried has been written down, and it is nothing. */
async function unmarked(host: TestHost) {
  await host.settle(2100);
  assert.deepEqual(await health(host), []);
  assert.ok(rows(host).every(({ failed }) => !failed));
}

test("without a network nothing is marked as failed, by playing or by the background checks", async () => {
  const clock = { ahead: 0 };
  const { host, net, player, stop } = await start({ clock });
  try {
    await listed(host);
    net.offline = true;
    view(host);
    await eventually(host, () => assert.ok(asked(net, "a.example") > 0, "the background checks tried"));
    await pause(50);
    await unmarked(host);
    clock.ahead = HOUR;
    assert.equal(await player.open(ALPHA), "No network connection.");
    assert.equal(await player.open(ALPHA), "No network connection.");
    await unmarked(host);
    // The network is back: the same failures count.
    net.offline = false;
    assert.equal(await player.open(ALPHA), "No source of this channel works right now.");
    clock.ahead = 2 * HOUR;
    assert.equal(await player.open(ALPHA), "No source of this channel works right now.");
    await eventually(host, () => assert.equal(row(host, "Alpha.de")!.failed, true));
  } finally {
    await stop();
  }
});

test("behind a hotel's login page nothing is marked, and it is called the network's fault", async () => {
  const clock = { ahead: 0 };
  const net = new Net();
  for (const each of net.data.streams) each.url = String(each.url).replace("https:", "http:");
  const { host, player, stop } = await start({ net, clock });
  try {
    await listed(host);
    net.portal = true;
    for (clock.ahead of [0, HOUR]) {
      view(host);
      const before = net.requests.length;
      await eventually(host, () => assert.ok(net.requests.length > before));
      await pause(100);
      assert.equal(await player.open(ALPHA), "No network connection.");
    }
    await unmarked(host);
    // Logged in: the channels are checked and play.
    net.portal = false;
    net.works("http://a.example/1.m3u8");
    assert.equal(await player.open(ALPHA), null);
  } finally {
    await stop();
  }
});

test("a server that says nothing, or a stream too slow to show, dims no channel however often", async () => {
  patience(150);
  const clock = { ahead: 0 };
  const net = new Net();
  net.data.streams.find(({ channel }) => channel === "Beta.fr")!.url = "https://b.example/slow.m3u8";
  net.works("https://b.example/slow.m3u8");
  const { host, player, stop } = await start({ net, clock });
  try {
    player.frozen.add("https://b.example/slow.m3u8");
    await listed(host);
    for (clock.ahead of [0, HOUR, 2 * HOUR]) {
      const said = host.osd.length;
      host.mounted().emit("play", "Beta.fr");
      await eventually(host, () => assert.equal(host.osd.length, said + 1));
      assert.equal(host.osd.at(-1), "Béta Télé: no source works right now.");
    }
    await host.settle(2100);
    assert.ok((await health(host)).every(([, bad]) => bad === 0));
    assert.equal(row(host, "Beta.fr")!.failed, false);
  } finally {
    quick();
    await stop();
  }
});

test("a channel with many sources: all have their turn, and when the time is up the next opening goes on with the rest", async () => {
  const choose = TUNING.choose;
  const net = new Net();
  const many = (n: number) => `https://m.example/${n}.m3u8`;
  net.data.streams.push(...Array.from({ length: 15 }, (_, n) => stream("Zulu.de", many(n + 1))));
  net.works(many(15));
  const zulu = "https://iptv-org.github.io/channels/de/Zulu";
  const { host, player, stop } = await start({ net });
  try {
    await listed(host);
    assert.equal(await player.open(zulu), null);
    assert.equal(player.given.at(-1)!.url, many(15));

    // The first two say nothing until the time is up.
    net.servers.set(A(1), "hang");
    net.servers.set(A(2), "hang");
    TUNING.choose = 60;
    TUNING.atOnce = 2;
    assert.equal(await player.open(ALPHA), "No source has worked so far. Open the channel again to try the others.");
    net.works(A(3));
    TUNING.choose = 5000;
    const before = net.requests.length;
    assert.equal(await player.open(ALPHA), null);
    assert.equal(net.requests[before]!.url, A(3), "the one that had no turn is first");
    assert.equal(player.given.at(-1)!.url, A(3));
  } finally {
    TUNING.choose = choose;
    TUNING.atOnce = 3;
    await stop();
  }
});

test("a stall without a network waits for the same source", async () => {
  patience(300);
  const { host, net, player, stop } = await start();
  try {
    net.works(A(1));
    net.works(A(2));
    await listed(host);
    host.mounted().emit("play", "Alpha.de");
    await eventually(host, () => assert.equal(host.source.phase, "ready"));
    player.plays(4);
    net.offline = true;
    await pause(700);
    await host.settle();
    assert.equal(player.given.length, 1);
    net.offline = false;
    await eventually(host, () => assert.equal(player.given.length, 2));
  } finally {
    quick();
    await stop();
  }
});

// ---------------------------------------------------------------- background checks

test("background checks: only the rows in view, few at a time, once in a long while", async () => {
  const clock = { ahead: 0 };
  const net = new Net();
  net.data.channels = Array.from({ length: 40 }, (_, n) => channel(`C${n + 10}.de`, `Channel ${n + 10}`));
  net.data.streams = net.data.channels.map(({ id }) => stream(id as string, `https://${String(id).toLowerCase()}.example/live.m3u8`));
  const { host, stop } = await start({ net, clock });
  try {
    await listed(host);
    await pause(60);
    assert.equal(net.requests.length, 0, "nothing in view yet");
    net.works("https://c10.de.example/live.m3u8");
    view(host, 0, 8);
    const servers = () => new Set(net.requests.map(({ url }) => new URL(url).hostname)).size;
    await eventually(host, () => assert.equal(servers(), 8));
    await pause(30);
    assert.ok(rows(host).every(({ failed }) => !failed), "once is not repeatedly");
    assert.ok(net.most <= BACKGROUND.atOnce, `${net.most} at a time`);
    assert.equal(keys(host)[0], "C10.de", "the rows keep their places");
    // The same rows again: checked not long ago.
    const requests = net.requests.length;
    view(host, 0, 8);
    await pause(100);
    assert.equal(net.requests.length, requests);
    // Scrolled past quickly: never checked.
    view(host, 20, 8);
    view(host, 30, 8);
    await pause(150);
    assert.equal(servers(), 16);
    clock.ahead = BACKGROUND.every + 1000;
    view(host, 0, 8);
    await eventually(host, () => assert.equal(rows(host).filter(({ failed }) => failed).length, 7));
    assert.equal(keys(host)[0], "C10.de", "the dimmed rows keep their places");
  } finally {
    await stop();
  }
});

test("background checks stop for a stream that plays and with the tab, and go on after it", async () => {
  const net = new Net();
  const { host, stop } = await start({ net });
  try {
    await listed(host);
    host.mountOther("sidebar", "vestra.playlist", { title: "Playlist" });
    host.openElsewhere("https://radio.example/live");
    host.setSource({ position: 1 });
    await host.settle();
    view(host);
    await pause(80);
    assert.equal(net.requests.length, 0, "the stream has the line");
    host.openElsewhere("/movie.mkv");
    await eventually(host, () => assert.ok(net.requests.length > 0, "a file needs no network"));
    for (const { url } of net.data.streams) net.servers.set(url as string, "hang");
    view(host);
    await pause(60);
    host.selectTab("vestra.playlist");
    await eventually(host, () => assert.equal(host.listening.has("source.state"), false));
    await pause(20);
    assert.equal(net.open, 0, "running checks were ended");
    const requests = net.requests.length;
    await pause(80);
    assert.equal(net.requests.length, requests);
  } finally {
    await stop();
  }
});

// ---------------------------------------------------------------- logos

test("logos: only for the rows in view, a letter when there is none", async () => {
  const host = new TestHost();
  const net = new Net();
  net.data.channels = Array.from({ length: 300 }, (_, n) => channel(`C${n + 100}.de`, `Channel ${n + 100}`));
  net.data.streams = net.data.channels.map(({ id }) => stream(id as string, `https://s.example/${id}.m3u8`));
  net.data.logos = net.data.channels.map(({ id }) => ({ channel: id, in_use: true, format: "PNG", url: `https://logo.example/${id}.png` }));
  // The player's downloads: every second one fails.
  for (let n = 100; n < 400; n += 2) host.remoteImages.set(`https://logo.example/C${n}.de.png`, ICON);
  const { stop } = await start({ host, net });
  try {
    await listed(host);
    const placed = () => (prop(host, "logos") as { key: string }[]).map(({ key }) => key).filter(Boolean).sort();
    assert.equal((prop(host, "logos") as unknown[]).length, 96);
    assert.deepEqual(placed(), []);
    view(host, 0, 6);
    await eventually(host, () => assert.deepEqual(placed(), ["C100.de", "C102.de", "C104.de"]));
    view(host, 200, 4);
    await eventually(host, () => assert.ok(placed().includes("C300.de") && placed().includes("C302.de")));
    // Row 200 looks in slot 200 mod 96.
    assert.equal((prop(host, "logos") as { key: string }[])[200 % 96]!.key, "C300.de");
    assert.ok(placed().length <= 5, "nothing for the rows between");
    assert.deepEqual(host.loggedErrors, []);
  } finally {
    await stop();
  }
});

// ---------------------------------------------------------------- life

test("a tab in the background holds nothing: no list, no request, standby", async () => {
  const { host, net, stop } = await start({ hidden: true });
  try {
    await host.settle(50);
    assert.deepEqual([net.downloads, net.requests], [[], []]);
    assert.deepEqual(host.keepsRunning, []);
    await host.park();
    assert.equal(host.parked, true);
  } finally {
    await stop();
  }
});

test("with the tab hidden the plugin runs only while a channel plays", async () => {
  const { host, net, player, stop } = await start({ hidden: true });
  try {
    net.works(A(1));
    await player.open(ALPHA);
    await eventually(host, () => assert.notDeepEqual(host.keepsRunning, []));
    host.openElsewhere("/movie.mkv");
    await eventually(host, () => assert.deepEqual(host.keepsRunning, []));
  } finally {
    await stop();
  }
});

test("what a run killed while saving left behind is removed, what another run saves just now is not", async () => {
  const data = await mkdtemp(join(tmpdir(), "livetv-"));
  const [stale, young] = ["channels.json.11.tmp", "channels.json.12.tmp"];
  await writeFile(join(data, stale), "x");
  await writeFile(join(data, young), "x");
  const old = new Date(Date.now() - HOUR);
  await utimes(join(data, stale), old, old);
  const { host, stop } = await start({ dataDirectory: data });
  try {
    await listed(host);
    const names = await readdir(data);
    assert.deepEqual([names.includes(stale), names.includes(young)], [false, true]);
  } finally {
    await stop();
    await rm(data, { recursive: true, force: true });
  }
});

test("stopping ends the download, the checks and the search for a source, and leaves no file behind", async () => {
  const net = new Net();
  for (const { url } of net.data.streams) net.servers.set(url as string, "hang");
  const { host, player, stop } = await start({ net });
  await listed(host);
  view(host);
  await pause(40);
  void player.open(ALPHA);
  await eventually(host, () => assert.ok(net.open > 0));
  const began = Date.now();
  await stop();
  assert.ok(Date.now() - began < 2000);
  await pause(10);
  assert.equal(net.open, 0);

  const slow = new Net();
  slow.fetch = async (url: string) => {
    slow.downloads.push(url);
    return await new Promise<Response>(() => {});
  };
  const fetching = slow.fetch;
  slow.fetch = (async (url: string, init: { signal: AbortSignal }) =>
    Promise.race([
      fetching(url),
      new Promise<never>((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
    ])) as typeof slow.fetch;
  const data = await mkdtemp(join(tmpdir(), "livetv-"));
  const second = await start({ net: slow, dataDirectory: data });
  await eventually(second.host, () => assert.equal(slow.downloads.length, 1));
  assert.equal(prop(second.host, "message"), "Loading channels…");
  await second.stop();
  assert.deepEqual((await readdir(data)).filter((name) => name.startsWith("channels")), []);
  await rm(data, { recursive: true, force: true });
});
