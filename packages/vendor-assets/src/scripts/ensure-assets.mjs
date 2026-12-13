// The asset mechanism every family shares — asset-type agnostic.
//
// A family is one module, families/<family>/assets.mjs:
//
//   export default {
//     defaultVersion: 'v11',
//     versions: {
//       v11: {
//         assets: {
//           raw: { params: { url: '…' }, sha256: '…', sizeBytes: 92003818 },
//           'opt-speed': { vendored: true, sha256: '…', sizeBytes: 47587811 },
//         },
//       },
//     },
//     namePattern: (version, asset) => `${version}/als.${asset}.wasm`,
//     materialize: async ({ asset, params, path, resolve, tools }) => { /* write `path` */ },
//   };
//
// An asset may be a file or a directory. The keys of an asset spec are the
// mechanism's: `vendored` says it ships in `vendor/`, `sha256` / `sizeBytes`
// are checked when present — over the whole tree for a directory — and
// `params` holds whatever the family's own materialize reads (a url, flags, …).
//
// Build and delivery use two directories: every materialize hook writes under
// `build/` (which is also the cwd, so hook paths are relative and non-vendored
// inputs stay cached across runs), and vendored assets are hardlinked from
// `build/` into `vendor/` once verified.
//
// This module is also the script that runs it:
//
//   node src/scripts/ensure-assets.mjs
//   pnpm --filter @playground/vendor-assets ensure
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---- public API -------------------------------------------------------------

/**
 * One ensure run.
 *
 * @param {{
 *   loadSpec: (family: string) => Promise<any>,
 *   tools: Record<string, any>,
 *   buildDir: string,
 *   vendorDir: string,
 * }} run
 *   `loadSpec` returns a validated family spec (asked at most once per family),
 *   `tools` is the toolbox handed to every materialize hook, `buildDir` holds
 *   all materialized outputs (the hooks' cwd) and `vendorDir` receives only
 *   the vendored ones via hardlink.
 */
export function createEnsurer({ loadSpec, tools, buildDir, vendorDir }) {
  const familySpecs = new Map();
  const ensured = new Map();
  const deps = new DepGraph();

  /**
   * Ensure every vendored asset of every version of the given families — the
   * whole run; the manifests alone decide what is built. Once every asset
   * passes verification in `buildDir`, `vendorDir` is cleared (keeping root
   * dotfiles) and populated via hardlinks. Returns the number of verification
   * failures.
   */
  async function ensureAll(families) {
    let failures = 0;
    const ready = [];
    for (const family of families) {
      const familySpec = await familySpecOf(family);
      for (const version of Object.keys(familySpec.versions)) {
        console.log(`\n=== ${family}@${version} ===`);
        const run = await ensureVersion(family, version);
        if (run.ensured === 0) console.log('nothing to ensure: no asset is flagged vendored');
        failures += run.failures;
        ready.push(...run.paths);
      }
    }
    if (failures === 0) {
      await clearVendor();
      for (const path of ready) await linkToVendor(path);
    }
    return failures;
  }

  /** Ensure every vendored asset of one family version in `buildDir`. */
  async function ensureVersion(family, version) {
    const familySpec = await familySpecOf(family);
    const versionAssets = familySpec.versions[version]?.assets ?? {};
    const vendored = Object.keys(versionAssets).filter(
      asset => versionAssets[asset].vendored === true,
    );
    let failures = 0;
    const paths = [];
    for (const asset of vendored) {
      try {
        paths.push(await ensure(family, version, asset));
      } catch (e) {
        if (!(e instanceof VerificationError)) throw e;
        failures += 1;
        console.error(`${e.path}: FAIL ${e.message}`);
      }
    }
    return { failures, ensured: vendored.length, paths };
  }

  /**
   * Make sure the asset is in `buildDir` and passes its pinned checksum;
   * returns its relative path. Memoised per run so concurrent and subsequent
   * callers share one build and one verification.
   */
  async function ensure(family, version, asset) {
    const key = labelOf(family, version, asset);
    if (ensured.has(key)) return ensured.get(key);

    const promise = (async () => {
      const { path, assetSpec } = await lookupAsset(family, version, asset);
      if (await pathExists(inBuild(path))) {
        console.log(`${path}: already present`);
        const problems = await verify(path, assetSpec);
        if (problems.length === 0) return path;
        console.log(`${path}: ${problems.join('; ')} — rebuilding`);
        await rm(inBuild(path), { recursive: true, force: true });
      }
      await produce(family, version, asset, { path, assetSpec });
      const problems = await verify(path, assetSpec);
      if (problems.length > 0) {
        await rm(inBuild(path), { recursive: true, force: true });
        throw new VerificationError(path, problems.join('; '));
      }
      return path;
    })().catch(e => {
      ensured.delete(key);
      throw e;
    });
    ensured.set(key, promise);
    return promise;
  }

  /** Run the family's materialize hook; a failed or silent hook leaves nothing behind. */
  async function produce(family, version, asset, { path, assetSpec }) {
    const familySpec = await familySpecOf(family);
    await mkdir(dirname(inBuild(path)), { recursive: true });
    const label = labelOf(family, version, asset);
    const resolve = (f, v, a, opts) => resolveFrom(label, f, v, a, opts);
    try {
      await familySpec.materialize({
        family,
        version,
        asset,
        params: paramsOf(assetSpec),
        path,
        resolve,
        tools,
      });
    } catch (e) {
      await rm(inBuild(path), { recursive: true, force: true });
      throw e;
    }
    if (!(await pathExists(inBuild(path))))
      throw new Error(`asset "${label}" was not written to ${path}`);
  }

  /**
   * The `resolve` a hook is given: `{ path, params }` of any declared asset.
   * With `materialized` the asset is guaranteed to be in `buildDir` and to
   * pass its checksum first, which is how a hook states its dependencies —
   * `caller` is the asset being materialized, so the edge can be recorded.
   */
  async function resolveFrom(caller, family, version, asset, { materialized = false } = {}) {
    if (materialized) {
      deps.addEdge(caller, labelOf(family, version, asset));
      await ensure(family, version, asset);
    }
    const { path, assetSpec } = await lookupAsset(family, version, asset);
    return { path, params: paramsOf(assetSpec) };
  }

  /**
   * Why the asset in `buildDir` fails its pinned checksum; logs and returns []
   * when it passes. For a directory, `sha256` is taken over the files below it
   * and `sizeBytes` is their total size.
   */
  async function verify(path, assetSpec) {
    const target = inBuild(path);
    const stats = await stat(target);
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new Error(`${path} is neither a regular file nor a directory`);
    }
    const hash = createHash('sha256');
    let size = 0;
    let files = 0;
    if (stats.isDirectory()) {
      for (const [relPath, absPath] of await treeFiles(target)) {
        const contents = await readFile(absPath);
        hash.update(`${relPath}\0`);
        hash.update(contents);
        hash.update('\0');
        size += contents.length;
        files += 1;
      }
    } else {
      const contents = await readFile(target);
      hash.update(contents);
      size = contents.length;
      files = 1;
    }
    const sha256 = hash.digest('hex');
    const problems = [];
    if (assetSpec.sha256 !== undefined && sha256 !== assetSpec.sha256) {
      problems.push(`sha256 ${sha256} != assets.mjs ${assetSpec.sha256}`);
    }
    if (assetSpec.sizeBytes !== undefined && size !== assetSpec.sizeBytes) {
      problems.push(`size ${size} != assets.mjs ${assetSpec.sizeBytes}`);
    }
    if (problems.length > 0) return problems;
    const pinned = assetSpec.sha256 !== undefined || assetSpec.sizeBytes !== undefined;
    const sizeLabel = stats.isDirectory() ? `${size} bytes in ${files} files` : `${size} bytes`;
    console.log(
      pinned
        ? `${path}: OK (${sha256}, ${sizeLabel})`
        : `${path}: no checksum in assets.mjs (sha256 ${sha256}, sizeBytes ${size})`,
    );
    return [];
  }

  /** Empty `vendorDir` while keeping root dotfiles such as `.gitkeep`. */
  async function clearVendor() {
    if (!(await pathExists(vendorDir))) return;
    for (const dirent of await readdir(vendorDir, { withFileTypes: true })) {
      if (dirent.name.startsWith('.')) continue;
      await rm(resolvePath(vendorDir, dirent.name), { recursive: true, force: true });
    }
  }

  /** Hardlink one verified asset (file or directory tree) from `buildDir` into `vendorDir`. */
  async function linkToVendor(path) {
    const src = inBuild(path);
    const dst = inVendor(path);
    const stats = await stat(src);
    if (stats.isFile()) {
      await linkFile(src, dst);
      return;
    }
    await mkdir(dst, { recursive: true });
    for (const [rel, absSrc] of await treeFiles(src)) {
      await linkFile(absSrc, resolvePath(dst, rel));
    }
  }

  /** Where a declared asset lives, plus its asset spec — no filesystem access. */
  async function lookupAsset(family, version, asset) {
    const familySpec = await familySpecOf(family);
    const knownVersions = Object.keys(familySpec.versions);
    if (!knownVersions.includes(version)) {
      throw new Error(`unknown version: ${family}@${version}. Known: ${knownVersions.join(', ')}.`);
    }
    const assets = familySpec.versions[version].assets;
    if (!isRecord(assets[asset])) {
      throw new Error(
        `unknown asset: ${labelOf(family, version, asset)}. Known: ${Object.keys(assets).join(', ')}.`,
      );
    }
    return {
      path: `${family}/${renderPath(familySpec.namePattern, family, version, asset)}`,
      assetSpec: assets[asset],
    };
  }

  async function familySpecOf(family) {
    if (!familySpecs.has(family)) familySpecs.set(family, await loadSpec(family));
    return familySpecs.get(family);
  }

  function inBuild(path) {
    return resolvePath(buildDir, path);
  }

  function inVendor(path) {
    return resolvePath(vendorDir, path);
  }

  function labelOf(family, version, asset) {
    return `${family}@${version}/${asset}`;
  }

  /** The family's own part of an asset spec — `{}` when it declares none. */
  function paramsOf(assetSpec) {
    return assetSpec.params ?? {};
  }

  return { ensureAll };
}

/**
 * Check the shape every family's assets.mjs must have, whatever its assets are.
 * @param {any} familySpec  The module's default export.
 * @param {string} family
 */
export function validateFamilySpec(familySpec, family) {
  if (!isRecord(familySpec) || !isRecord(familySpec.versions)) {
    throw new Error(`${family}: assets.mjs needs a "versions" map`);
  }
  if (typeof familySpec.namePattern !== 'function') {
    throw new Error(`${family}: assets.mjs needs a namePattern(version, asset) function`);
  }
  if (typeof familySpec.materialize !== 'function') {
    throw new Error(`${family}: assets.mjs needs a materialize({ … }) function`);
  }
  if (familySpec.defaultVersion !== undefined && typeof familySpec.defaultVersion !== 'string') {
    throw new Error(`${family}: assets.mjs "defaultVersion" must be a version key`);
  }
  if (
    familySpec.defaultVersion !== undefined &&
    !(familySpec.defaultVersion in familySpec.versions)
  ) {
    throw new Error(
      `${family}: assets.mjs "defaultVersion" must name one of its versions — got ${JSON.stringify(familySpec.defaultVersion)}`,
    );
  }
  for (const [version, versionSpec] of Object.entries(familySpec.versions)) {
    if (!isRecord(versionSpec) || !isRecord(versionSpec.assets)) {
      throw new Error(`${family}@${version}: assets.mjs needs an "assets" map`);
    }
    const ownerOf = new Map();
    for (const [asset, assetSpec] of Object.entries(versionSpec.assets)) {
      if (!isRecord(assetSpec)) {
        throw new Error(`${family}@${version}: asset "${asset}" needs an object`);
      }
      for (const key of Object.keys(assetSpec)) {
        if (ASSET_SPEC_KEYS.has(key)) continue;
        throw new Error(
          `${family}@${version}: asset "${asset}" has an unknown key "${key}" — the mechanism reads ${[...ASSET_SPEC_KEYS].join(', ')}; family data belongs under "params"`,
        );
      }
      if (assetSpec.vendored !== undefined && typeof assetSpec.vendored !== 'boolean') {
        throw new Error(`${family}@${version}: asset "${asset}" needs "vendored" to be a boolean`);
      }
      if (assetSpec.sha256 !== undefined && typeof assetSpec.sha256 !== 'string') {
        throw new Error(`${family}@${version}: asset "${asset}" needs "sha256" to be a string`);
      }
      if (assetSpec.sizeBytes !== undefined && typeof assetSpec.sizeBytes !== 'number') {
        throw new Error(`${family}@${version}: asset "${asset}" needs "sizeBytes" to be a number`);
      }
      if (assetSpec.params !== undefined && !isRecord(assetSpec.params)) {
        throw new Error(`${family}@${version}: asset "${asset}" needs "params" to be an object`);
      }
      const path = renderPath(familySpec.namePattern, family, version, asset);
      if (!isPathInsideFamily(path)) {
        throw new Error(
          `${family}@${version}: asset "${asset}" renders to "${path}", which is not a path inside the family directory`,
        );
      }
      const owner = ownerOf.get(path);
      if (owner !== undefined) {
        throw new Error(
          `${family}@${version}: assets "${owner}" and "${asset}" both land at "${path}" — the namePattern must tell them apart`,
        );
      }
      ownerOf.set(path, asset);
    }
  }
  return familySpec;
}
// ---- the script -------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolvePath(here, '../..');
const familiesDir = resolvePath(here, 'families');
const toolsDir = resolvePath(here, 'tools');

const USAGE =
  'usage: node src/scripts/ensure-assets.mjs   (no arguments: every vendored asset of every family)';

/** Discover every family, load the toolbox and run one ensure over the package's `build/` and `vendor/`. */
async function main() {
  if (process.argv.length > 2) {
    console.log(USAGE);
    process.exit(process.argv.includes('--help') || process.argv.includes('-h') ? 0 : 2);
  }

  const families = await listFamilyDirs();
  if (families.length === 0) throw new Error(`no family found under ${familiesDir}`);
  console.log(`ensuring: ${families.join(', ')}`);

  const buildDir = resolvePath(pkgRoot, 'build');
  const vendorDir = resolvePath(pkgRoot, 'vendor');
  // Hooks see the build directory as their cwd, so `path` can stay relative.
  await mkdir(buildDir, { recursive: true });
  await mkdir(vendorDir, { recursive: true });
  process.chdir(buildDir);

  const ensurer = createEnsurer({ loadSpec, tools: await loadTools(), buildDir, vendorDir });
  const failures = await ensurer.ensureAll(families);
  if (failures > 0) {
    console.error(`\n${failures} checksum mismatch(es).`);
    process.exit(1);
  }
}

/** Every directory under families/, sorted. */
async function listFamilyDirs() {
  const dirents = await readdir(familiesDir, { withFileTypes: true });
  return dirents
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
}

/** Load and validate one family's assets.mjs. */
async function loadSpec(family) {
  const file = resolvePath(familiesDir, family, 'assets.mjs');
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (e) {
    throw new Error(`${family}: cannot load ${file} — ${e.message}`);
  }
  if (typeof mod.default !== 'object' || mod.default === null) {
    throw new Error(`${family}: assets.mjs must default-export the family spec`);
  }
  return validateFamilySpec(mod.default, family);
}

/**
 * The toolbox handed to every family's materialize hook: the named exports of
 * every module under tools/, merged flat. A family cannot import them itself
 * because its assets.mjs is also loaded by the browser registry.
 */
async function loadTools() {
  const files = (await readdir(toolsDir)).filter(file => file.endsWith('.mjs'));
  const tools = {};
  for (const file of files.sort()) {
    const mod = await import(pathToFileURL(resolvePath(toolsDir, file)).href);
    for (const [name, value] of Object.entries(mod)) {
      if (name in tools) {
        throw new Error(`tools/${file}: "${name}" is already provided by another tool`);
      }
      tools[name] = value;
    }
  }
  return tools;
}

// ---- internal ---------------------------------------------------------------

/** An asset was produced but failed the verification against its pinned checksum. */
class VerificationError extends Error {
  /**
   * @param {string} path     The removed asset, relative to the build directory.
   * @param {string} problems
   */
  constructor(path, problems) {
    super(problems);
    this.path = path;
  }
}

/** The dependency graph discovered while a run materializes assets; only edges that keep it acyclic are accepted. */
class DepGraph {
  #edges = new Map();

  /** Record `from → to`, throwing if it would close a cycle. */
  addEdge(from, to) {
    const cycle = this.#findPath(to, from);
    if (cycle) {
      throw new Error(`circular dependency: ${[...cycle, to].join(' → ')}`);
    }
    let out = this.#edges.get(from);
    if (!out) {
      out = new Set();
      this.#edges.set(from, out);
    }
    out.add(to);
  }

  /** The chain of nodes on a path from `from` to `to`, or null when there is none. */
  #findPath(from, to, visited = new Set()) {
    if (from === to) return [from];
    visited.add(from);
    const out = this.#edges.get(from);
    if (!out) return null;
    for (const node of out) {
      if (visited.has(node)) continue;
      const tail = this.#findPath(node, to, visited);
      if (tail) return [from, ...tail];
    }
    return null;
  }
}

/** The keys of an asset spec the mechanism reads; everything else is the family's, under `params`. */
const ASSET_SPEC_KEYS = new Set(['vendored', 'sha256', 'sizeBytes', 'params']);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function renderPath(namePattern, family, version, asset) {
  let path;
  try {
    path = namePattern(version, asset);
  } catch (e) {
    throw new Error(`${family}@${version}: namePattern failed for "${asset}" — ${e.message}`);
  }
  if (typeof path !== 'string') {
    throw new Error(`${family}@${version}: namePattern must return a string for "${asset}"`);
  }
  return path;
}

/** Relative, and never climbs out of the family directory. Dot parts are fine. */
function isPathInsideFamily(path) {
  return (
    path !== '' &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
  );
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The files below `dir` as [path relative to the asset, absolute path], sorted
 * by that relative path — the order a directory's digest is taken in. Only
 * regular files count, so an empty directory leaves no trace. Anything else is
 * refused: a symbolic link points outside the tree, where no digest could see
 * a change.
 */
async function treeFiles(dir, rel = '') {
  const files = [];
  for (const dirent of await readdir(dir, { withFileTypes: true })) {
    const relPath = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
    const absPath = resolvePath(dir, dirent.name);
    if (dirent.isDirectory()) files.push(...(await treeFiles(absPath, relPath)));
    else if (dirent.isFile()) files.push([relPath, absPath]);
    else {
      throw new Error(
        `${relPath}: a directory asset may only hold regular files and directories — found a ${dirent.isSymbolicLink() ? 'symbolic link' : 'special file'}`,
      );
    }
  }
  return files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Hardlink `src` to `dst`, falling back to a copy when they span filesystems. */
async function linkFile(src, dst) {
  await mkdir(dirname(dst), { recursive: true });
  try {
    await link(src, dst);
  } catch (e) {
    if (e?.code !== 'EXDEV') throw e;
    await copyFile(src, dst);
  }
}

/** Whether this module was started as a program rather than imported, as the unit test does. */
function isMain() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) await main();
