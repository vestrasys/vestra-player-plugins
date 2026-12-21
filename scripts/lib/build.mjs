/**
 * Builds the unsigned index.json and its Pages assets (the build job; see
 * scripts/build-index.mjs for the command line).
 *
 * For every plugin hosted in plugins/ (id `<owner>.<name>`, owner from
 * plugins/owners.toml; see scripts/lib/registry.mjs), the version in its
 * manifest is:
 * - kept as published when the previous index already lists it;
 * - recovered from its GitHub Release when the release exists but the index
 *   does not list it (an earlier run released it and then failed to sign);
 * - otherwise packed with `vestra-plugin pack` into <out>/releases/ for the
 *   release-and-sign job to release.
 * A released version is never released again. Earlier versions come from the
 * previous index, so the history survives each Pages deployment.
 *
 * A plugin with npm dependencies must pass scripts/lib/dependencies.mjs: the
 * static rules here, and the installed rules and size limits in the pack
 * (scripts/plugin.mjs).
 *
 * `generated` is the previous index's + 1; the build stops when revoked.json
 * drops or changes an entry of the previous index (append-only). Each store
 * asset's sha256 and size go into the index next to its URL.
 *
 * `translations` (scripts/lib/publishing.mjs, TRANSLATED_FIELDS) comes from
 * the compiled catalogs `vestra-plugin pack` writes into the package,
 * plugins/<name>/dist/locales/<lang>.json, like the English display fields
 * from the plugin's source in the repository: a version that is released
 * already is packed again into a scratch directory for them and not
 * released a second time.
 *
 * A version kept from the previous index stays exactly as signed, including
 * the legacy keys that older versions carry (`capabilities` before SDK
 * 1.9.0, `scan` before SDK 1.11.0; scripts/lib/publishing.mjs). A new
 * entry has neither.
 *
 * Output:
 *   <out>/site/index.json                         unsigned
 *   <out>/site/assets/<id>/<version>/...          README.md, CHANGELOG.md, icon.<ext>
 *   <out>/releases/<id>-<version>.vxp             new versions only
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import {
  ASSETS,
  assetDigest,
  assetOf,
  downloadUrlOf,
  INDEX_NAME,
  INDEX_SCHEMA,
  indexProblems,
  LANGUAGE,
  nextGenerated,
  sha256,
  tagOf,
} from "./publishing.mjs";
import { dependencyProblems } from "./dependencies.mjs";
import { readHostedPlugins, readRegistry } from "./registry.mjs";
import { revokedAppendProblems, revokedProblems } from "./revoked.mjs";
import { compareVersions, isVersion } from "./semver.mjs";

const repositoryRoot = resolve(import.meta.dirname, "../..");

/** Packs one plugin directory with the SDK CLI; returns the .vxp path. */
export async function packWithSdk(directory, id, version, outDirectory) {
  const result = spawnSync(
    process.execPath,
    [
      join(repositoryRoot, "scripts/plugin.mjs"),
      "pack",
      directory,
      "--out",
      outDirectory,
    ],
    { stdio: ["ignore", "inherit", "inherit"], cwd: repositoryRoot },
  );
  if (result.status !== 0)
    throw new Error(`${directory}: vestra-plugin pack failed`);
  const file = join(outDirectory, assetOf(id, version));
  if (!existsSync(file))
    throw new Error(`${directory}: pack did not write ${assetOf(id, version)}`);
  return file;
}

/**
 * The `translations` of a plugin entry from the package the SDK built in
 * `directory` (dist/locales/<lang>.json, `{ "language", "messages" }`, as
 * `vestra-plugin build` compiles locales/<lang>.po). The manifest's display
 * fields are catalog entries without context whose msgid is the English
 * text (`vestra-plugin i18n extract`); a plural entry's first form counts,
 * as in the player. Undefined when no language translates any of them.
 */
export async function readTranslations(directory, manifest) {
  const locales = join(directory, "dist", "locales");
  let names;
  try {
    names = (await readdir(locales)).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const translations = {};
  for (const name of names.sort()) {
    const language = name.slice(0, -".json".length);
    if (!LANGUAGE.test(language)) continue;
    const file = join(locales, name);
    let messages;
    try {
      ({ messages } = JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
    if (!messages || typeof messages !== "object" || Array.isArray(messages))
      throw new Error(`${file}: no "messages" object`);
    const lookup = (text) => {
      if (typeof text !== "string" || !text || !Object.hasOwn(messages, text))
        return undefined;
      const message = messages[text];
      const one = Array.isArray(message) ? message[0] : message;
      return typeof one === "string" && one ? one : undefined;
    };
    const fields = {};
    for (const key of ["name", "punchline", "description"]) {
      const text = lookup(manifest[key]);
      if (text !== undefined) fields[key] = text;
    }
    const tags = manifest.tags ?? [];
    if (tags.some((tag) => lookup(tag) !== undefined))
      fields.tags = tags.map((tag) => lookup(tag) ?? tag);
    if (Object.keys(fields).length) translations[language] = fields;
  }
  return Object.keys(translations).length ? translations : undefined;
}

/** revoked.json, validated; an absent file is an empty list. */
export async function readRevoked(file) {
  let list;
  try {
    list = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`${file}: ${error.message}`);
  }
  const problems = revokedProblems(list);
  if (problems.length) throw new Error(problems.join("\n"));
  return list;
}

function safeRelative(path) {
  return (
    typeof path === "string" &&
    path &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    !path.split("/").some((part) => part === ".." || part === "")
  );
}

/** The package files shown in the store: [manifest field, file in the plugin, published name]. */
function displayFiles(directory, manifest) {
  const files = [];
  const pick = (field, fallback, published) => {
    const path =
      manifest[field] ??
      (existsSync(join(directory, fallback)) ? fallback : null);
    if (path === null) return;
    if (!safeRelative(path))
      throw new Error(
        `${directory}: ${field} is not a relative path inside the plugin`,
      );
    files.push([field, path, published(path)]);
  };
  pick("readme", "README.md", () => "README.md");
  pick("changelog", "CHANGELOG.md", () => "CHANGELOG.md");
  if (manifest.icon !== undefined)
    pick("icon", null, (path) => `icon${extname(path).toLowerCase()}`);
  return files;
}

/** The plugins hosted in plugins/, valid or an error. */
export async function readHosted(root) {
  const { plugins, problems } = await readHostedPlugins(root);
  if (problems.length) throw new Error(problems.join("\n"));
  return plugins;
}

/**
 * The hosted plugins whose current version is new: neither in the previous
 * index nor released. The one definition of what a publish packs and
 * releases (buildIndex), and so of what publish.yml tests first
 * (build-index.mjs --list-new).
 */
export async function newPlugins(hosted, previous, releases) {
  const found = [];
  for (const plugin of hosted) {
    const { id, manifest } = plugin;
    const listed = previous?.plugins
      .find((item) => item.id === id)
      ?.versions.some((entry) => entry.version === manifest.version);
    if (listed) continue;
    const { version } = manifest;
    if (!(await releases.release(tagOf(id, version), assetOf(id, version))))
      found.push(plugin);
  }
  return found;
}

/**
 * Builds the index. Options:
 *   root          repository root (plugins/, registry/, revoked.json)
 *   out           output directory (created; must not hold an earlier build)
 *   repo          owner/name, for Release URLs
 *   pagesUrl      Pages base URL with a trailing slash
 *   previous      the previously published index (or null: first publish)
 *   releases      a provider from publishing.mjs `releases`
 *   tested        names of the plugins tested for this publish (null: not
 *                 checked); a new version of any other plugin is an error
 *   now           ISO date for new versions' `published`
 *   pack          (directory, id, version, outDirectory) → .vxp path
 *   log           progress lines
 * Returns { index, packed: [{ id, version, file }] }.
 */
export async function buildIndex({
  root = repositoryRoot,
  out,
  repo,
  pagesUrl,
  previous = null,
  releases,
  tested = null,
  now = new Date().toISOString(),
  pack = packWithSdk,
  log = console.log,
}) {
  const revoked = await readRevoked(join(root, "revoked.json"));
  const appended = revokedAppendProblems(
    previous?.revoked,
    revoked,
    "the published index",
  );
  if (appended.length) throw new Error(appended.join("\n"));
  const registry = await readRegistry(join(root, "registry"));
  if (registry.problems.length) throw new Error(registry.problems.join("\n"));
  const hosted = await readHosted(root);
  // The npm dependency rules before anything is installed or packed; the
  // pack (scripts/plugin.mjs) installs and applies the rest.
  const dependencies = [];
  for (const { name } of hosted)
    dependencies.push(
      ...(await dependencyProblems(
        join(root, "plugins", name),
        `plugins/${name}`,
      )),
    );
  if (dependencies.length) throw new Error(dependencies.join("\n"));
  if (registry.entries.length)
    // Third-party plugins are built from their registered source in this job
    // (no secrets), each in isolation; not implemented yet (MAINTAINING.md).
    throw new Error(
      `third-party builds are not implemented yet; cannot publish ${registry.entries.map((entry) => entry.id).join(", ")}`,
    );

  const fresh = await newPlugins(hosted, previous, releases);
  const untested = fresh.filter(({ name }) => tested && !tested.includes(name));
  if (untested.length)
    throw new Error(
      `not tested in this run, so not packed: ${untested.map(({ name }) => `plugins/${name}`).join(", ")}; run the whole workflow again`,
    );

  const site = join(out, "site");
  const releasesDirectory = join(out, "releases");
  await mkdir(site, { recursive: true });
  await mkdir(releasesDirectory, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "vestra-index-"));

  const plugins = [];
  const packed = [];
  const ids = new Set(registry.entries.map((entry) => entry.id.toLowerCase()));
  try {
    for (const plugin of hosted) {
      const { name, id, manifest } = plugin;
      const directory = join(root, "plugins", name);
      const { version } = manifest;
      if (!isVersion(version))
        throw new Error(`plugins/${name}: version must be MAJOR.MINOR.PATCH`);
      if (ids.has(id.toLowerCase()))
        throw new Error(`plugins/${name}: id ${id} is used twice`);
      ids.add(id.toLowerCase());

      const earlier = previous?.plugins.find((plugin) => plugin.id === id);
      const versions = (earlier?.versions ?? []).map((entry) => ({ ...entry }));
      let built = false;
      if (versions.some((entry) => entry.version === version)) {
        log(`${id} ${version}: published, kept`);
      } else {
        const tag = tagOf(id, version);
        const asset = assetOf(id, version);
        let entry;
        if (!fresh.includes(plugin)) {
          const release = await releases.release(tag, asset);
          if (!release?.asset)
            throw new Error(`release ${tag} exists but has no ${asset}`);
          const { sha256: digest, size } = await assetDigest(release.asset);
          log(
            `${id} ${version}: released as ${tag} but not in the index, recovered`,
          );
          entry = { sha256: digest, size, published: release.published };
        } else {
          const file = await pack(directory, id, version, scratch);
          const bytes = await readFile(file);
          await copyFile(file, join(releasesDirectory, asset));
          packed.push({ id, version, file: join(releasesDirectory, asset) });
          log(`${id} ${version}: packed ${asset} (${bytes.length} bytes)`);
          entry = { sha256: sha256(bytes), size: bytes.length, published: now };
          built = true;
        }
        versions.push({
          version,
          apiVersion: manifest.apiVersion,
          minPlayerVersion: manifest.minPlayerVersion ?? null,
          downloadUrl: downloadUrlOf(repo, id, version),
          sha256: entry.sha256,
          size: entry.size,
          published: entry.published,
        });
      }
      versions.sort((a, b) => compareVersions(b.version, a.version));

      // The translated display fields, from the same source as the English
      // ones below: the package just packed, or (released before) the same
      // source packed again into the scratch directory, never released.
      if (!built) await pack(directory, id, version, scratch);
      const translations = await readTranslations(directory, manifest);

      // Display fields and assets follow the newest version in the repository.
      const urls = {};
      for (const { name } of ASSETS)
        Object.assign(urls, {
          [`${name}Url`]: null,
          [`${name}Sha256`]: null,
          [`${name}Size`]: null,
        });
      for (const [field, path, published] of displayFiles(
        directory,
        manifest,
      )) {
        const bytes = await readFile(join(directory, path));
        const { limit } = ASSETS.find((asset) => asset.name === field);
        if (bytes.length > limit)
          throw new Error(
            `plugins/${name}/${path}: ${bytes.length} bytes, the store reads at most ${limit}`,
          );
        const target = join(site, "assets", id, version);
        await mkdir(target, { recursive: true });
        await writeFile(join(target, published), bytes);
        urls[`${field}Url`] = new URL(
          `assets/${id}/${version}/${published}`,
          pagesUrl,
        ).href;
        urls[`${field}Sha256`] = sha256(bytes);
        urls[`${field}Size`] = bytes.length;
      }
      plugins.push({
        id,
        name: manifest.name ?? id,
        author: manifest.author ?? null,
        punchline: manifest.punchline ?? null,
        description: manifest.description ?? null,
        tags: [...(manifest.tags ?? [])],
        license: manifest.license ?? null,
        ...urls,
        sourceUrl:
          manifest.sourceUrl ??
          `https://github.com/${repo}/tree/main/plugins/${name}`,
        ...(translations ? { translations } : {}),
        versions,
      });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  for (const plugin of previous?.plugins ?? [])
    if (!plugins.some((item) => item.id === plugin.id))
      log(`${plugin.id}: no longer in the repository, dropped from the index`);

  plugins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const index = {
    schema: INDEX_SCHEMA,
    generated: nextGenerated(previous),
    name: INDEX_NAME,
    official: true,
    plugins,
    revoked,
    extensions: {},
  };
  const problems = indexProblems(index);
  if (problems.length)
    throw new Error(`generated index is invalid:\n  ${problems.join("\n  ")}`);
  return { index, packed };
}
