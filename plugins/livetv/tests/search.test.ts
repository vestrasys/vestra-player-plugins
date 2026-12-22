import assert from "node:assert/strict";
import test from "node:test";
import { type Channel, fold } from "../data.ts";
import type { Health } from "../health.ts";
import { select } from "../search.ts";

const health = { proven: () => false, sunk: () => false } as unknown as Health;
const channels = [
  ["A Haber"],
  ["AHaber 2"],
  ["Al Jazeera English", "الجزيرة"],
  ["BBC News"],
  ["CNN"],
  ["Music Now"],
  ["My Al Jazeera"],
  ["Qatar One", "Al-Jazeera Mubasher"],
  ["Rock & Roll TV"],
].map(
  ([name, ...others]): Channel => ({
    key: name!,
    name: name!,
    country: "",
    categories: [],
    logo: "",
    find: [name!, ...others].map(fold).join("\n"),
    sources: [],
  }),
);
const found = (query: string) =>
  select(channels, { query, country: "", category: "" }, new Set(), health).map(({ name }) => name);

test("a name is found with its spaces and punctuation left out, or put elsewhere; best fits first", () => {
  const jazeera = ["Al Jazeera English", "My Al Jazeera", "Qatar One"];
  for (const query of ["al jazeera", "aljazeera", "al-jazeera", "ALJAZEERA", "aljaz"]) assert.deepEqual(found(query), jazeera, query);
  assert.deepEqual(found("aljazeera english"), ["Al Jazeera English"]);
  assert.deepEqual(found("english aljazeera"), ["Al Jazeera English"]);
  for (const query of ["ahaber", "a haber"]) assert.deepEqual(found(query), ["A Haber", "AHaber 2"], query);
  for (const query of ["bbcnews", "bbc news", "b.b.c. news"]) assert.deepEqual(found(query), ["BBC News"], query);
  assert.deepEqual(found("rockroll"), ["Rock & Roll TV"]);
});

test("letters across two words count only from the beginning of a word, and never across two names", () => {
  assert.deepEqual(found("cn"), ["CNN"], "not Music Now");
  assert.deepEqual(found("musicn"), ["Music Now"]);
  assert.deepEqual(found("oneal"), []);
});

test("characters that mean something in a pattern are only characters", () => {
  for (const query of ["(", "[a", "\\", "a|b", "*", ".."]) assert.doesNotThrow(() => found(query));
  assert.deepEqual(found("&"), ["Rock & Roll TV"]);
});
