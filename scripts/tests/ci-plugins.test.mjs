import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { BATCH, batches } from "../lib/batches.mjs";

// scripts/ci-plugins.mjs run in a scratch git repository with two plugins.
const repository = resolve(import.meta.dirname, "../..");
let root;
const git = (...args) => {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
/** Commits `text` as `path`; returns the commit before it. */
async function change(path, text) {
  const base = git("rev-parse", "HEAD");
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), text);
  git("add", "-A");
  git("commit", "-q", "-m", path);
  return base;
}
/** What the script writes to GITHUB_OUTPUT. */
async function selected(...args) {
  const output = join(root, ".git/output");
  await writeFile(output, "");
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts/ci-plugins.mjs"), ...args],
    { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } },
  );
  assert.equal(result.status, 0, result.stderr);
  const [, json] = /^batches=(.*)\n$/.exec(await readFile(output, "utf8"));
  return JSON.parse(json);
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "vestra-ci-plugins-"));
  for (const file of ["ci-plugins.mjs", "plugins.mjs", "lib/batches.mjs"])
    await cp(join(repository, "scripts", file), join(root, "scripts", file));
  for (const name of ["one", "two"]) {
    await mkdir(join(root, "plugins", name), { recursive: true });
    await writeFile(join(root, "plugins", name, "manifest.json"), "{}");
  }
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("config", "core.autocrlf", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
});
after(() => rm(root, { recursive: true, force: true }));

test("the plugins changed since the base, over several commits", async () => {
  const base = await change("plugins/two/main.ts", "1");
  assert.deepEqual(await selected("--base", base), [["two"]]);
  await change("plugins/one/main.ts", "1");
  assert.deepEqual(await selected("--base", base), [["one", "two"]]);
});

test("no plugin changed: an empty list, exactly []", async () => {
  const base = await change("README.md", "1");
  assert.deepEqual(await selected("--base", base), []);
});

test("a shared file selects every plugin", async () => {
  for (const [file, text] of [
    ["package.json", "{}"],
    [".gitattributes", "*.glsl -text\n"],
  ]) {
    const base = await change(file, text);
    assert.deepEqual(await selected("--base", base), [["one", "two"]], file);
  }
});

test("a missing, all-zero or unknown base selects every plugin", async () => {
  for (const base of ["", "0".repeat(40), "1".repeat(40)])
    assert.deepEqual(await selected("--base", base), [["one", "two"]]);
  assert.deepEqual(await selected("--all"), [["one", "two"]]);
});

test("batches: every plugin once, in order, within the matrix limit", async () => {
  const names = Array.from({ length: 300 }, (_, i) => `p${i}`);
  assert.deepEqual(
    batches(names).map((batch) => batch.length),
    [85, 85, 85, 45],
  );
  assert.deepEqual(batches(names).flat(), names);
  assert.equal(batches(Array(BATCH * 256).fill("p")).length, 256);
  assert.throws(
    () => batches(Array(BATCH * 256 + 1).fill("p")),
    /make 257 batches of 85, but GitHub allows 256 jobs per matrix/,
  );
  // One batch times the systems and Node versions of _plugin.yml.
  const workflow = await readFile(
    join(repository, ".github/workflows/_plugin.yml"),
    "utf8",
  );
  const size = (key) =>
    new RegExp(`^ +${key}: \\[(.*)\\]$`, "m").exec(workflow)[1].split(",")
      .length;
  assert.ok(BATCH * size("os") * size("node") <= 256);
});
