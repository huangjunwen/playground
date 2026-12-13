/**
 * Vendored asset registry — narrow lookup surface over every family's
 * assets.mjs and every file under `vendor/`.
 */

// ---- types ------------------------------------------------------------------

/** A family's assets.mjs (its default export). */
export interface FamilySpec {
  /** Where an asset of a version lives, relative to `vendor/<family>/` — a file name or a path. */
  namePattern: (version: string, asset: string) => string;
  /** Version the resolvers fall back to; must name one of `versions`. */
  defaultVersion?: string;
  versions: Record<string, { assets: Record<string, AssetSpec> }>;
  /** Produces one asset on disk; used by the ensure script only. */
  materialize?: (ctx: MaterializeContext) => unknown;
}

/**
 * One asset's spec in a family's assets.mjs. Every key is read by the
 * mechanism; whatever the family's own materialize hook needs to know lives
 * under `params`.
 */
export interface AssetSpec {
  /** Place the asset under `vendor/<family>/<namePattern>` and expose it here. */
  vendored?: boolean;
  /** Hex SHA-256 of the file, when pinned in assets.mjs. */
  sha256?: string;
  /** Size in bytes, when pinned in assets.mjs. */
  sizeBytes?: number;
  /** The family's own data about the asset (a url, build flags, …), read by its hook. */
  params?: AssetParams;
}

/**
 * The family-owned part of an asset spec. Read-only: the registry freezes every
 * family spec, so a hook, an entry and the spec can all share one `params`.
 */
export type AssetParams = Readonly<Record<string, unknown>>;

/** What the ensure script hands a family's `materialize` hook. */
export interface MaterializeContext {
  family: string;
  version: string;
  asset: string;
  /** The asset's `params` — `{}` when its spec declares none. */
  params: AssetParams;
  /** Where to write the asset, relative to the build directory (the cwd). */
  path: string;
  /** `{ path, params }` of a declared asset; `materialized` guarantees it is on disk. */
  resolve: (
    family: string,
    version: string,
    asset: string,
    opts?: { materialized?: boolean },
  ) => Promise<{ path: string; params: AssetParams }>;
  /** Toolbox injected by the ensure script. */
  tools: Record<string, unknown>;
}

/**
 * A single vendored asset: its `AssetSpec` plus the registry's lookup keys.
 * Frozen — the registry hands out the very object it keeps.
 */
export interface AssetEntry extends Readonly<AssetSpec> {
  /** Family this asset belongs to (e.g. 'als-wasm'). */
  readonly family: string;
  /** Version key within the family (e.g. 'v11'). */
  readonly version: string;
  /** Asset name within the version (e.g. 'opt-speed'). */
  readonly asset: string;
  /** Path under `vendor/<family>/`, rendered from the family's `namePattern`. */
  readonly path: string;
}

// ---- public API: list, then look up, then resolve ---------------------------

/** Every registered family, sorted. */
export function listFamilies(): string[] {
  return Object.keys(_entries).sort();
}

/**
 * Versions of a family that have at least one vendored asset, in the order its
 * assets.mjs declares them.
 */
export function listVersions(family: string): string[] {
  return Object.entries(_resolveFamily(family))
    .filter(([, assets]) => Object.keys(assets).length > 0)
    .map(([version]) => version);
}

/** Vendored asset names of one version (defaults to the family's `defaultVersion`). */
export function listAssets(family: string, version?: string): string[] {
  return Object.keys(_resolveVersion(family, version));
}

/** One vendored asset's entry (version defaults to the family's `defaultVersion`). */
export function getAssetEntry(family: string, asset: string, version?: string): AssetEntry {
  const assets = _resolveVersion(family, version);
  const entry = assets[asset];
  if (!entry) {
    const v = version ?? _defaults[family]!;
    throw new Error(
      `Unknown vendor-assets asset: ${family}@${v}/${asset}. Known: ${Object.keys(assets).join(', ')}.`,
    );
  }
  return entry;
}

/**
 * URLs of a vendored asset in the browser: the URL of the file itself for a
 * single-file asset; for a directory asset, a map from the path of each file
 * below it to that file's URL.
 */
export function resolveAssetUrl(
  family: string,
  asset: string,
  version?: string,
): string | Record<string, string> {
  const entry = getAssetEntry(family, asset, version);
  const key = `${entry.family}/${entry.path}`;
  const urls = urlsAt(_urls, key);
  if (urls === undefined) {
    throw new Error(
      `No vendored file for ${family}/${asset} (expected ${VENDOR_DIR}${key}). Run the ensure script.`,
    );
  }
  return urls;
}

/** Resolve the absolute filesystem path of a vendored asset (Node.js only). */
export function resolveAssetPath(family: string, asset: string, version?: string): string {
  const entry = getAssetEntry(family, asset, version);
  // Deliberately not inlined into `new URL(...)`: Vite rewrites a literal
  // `new URL(`../vendor/${…}`, import.meta.url)` into a glob that eagerly
  // imports every vendored file into whatever app bundles this module.
  const rel = `${VENDOR_DIR}${entry.family}/${entry.path}`;
  // `.pathname` keeps the path percent-encoded (%20 for a space), and this
  // module also runs in the browser, where node:url cannot be imported.
  return decodeURIComponent(new URL(rel, import.meta.url).pathname);
}

// ---- exported for tests only (not re-exported by index.ts) ------------------

/**
 * What a URL table holds at `key`: the URL when `key` is a file, the files
 * below it keyed by sub path when `key` is a directory, `undefined` when it is
 * neither.
 */
export function urlsAt(
  urls: Record<string, string>,
  key: string,
): string | Record<string, string> | undefined {
  const file = urls[key];
  if (file !== undefined) return file;
  const dir = `${key}/`;
  const files = Object.keys(urls)
    .filter(candidate => candidate.startsWith(dir))
    .sort();
  if (files.length === 0) return undefined;
  const below: Record<string, string> = {};
  for (const name of files) {
    const url = urls[name];
    if (url !== undefined) below[name.slice(dir.length)] = url;
  }
  return below;
}

// ---- internal: state --------------------------------------------------------

const _specs = import.meta.glob('./scripts/families/*/assets.mjs', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

// Everything under vendor/<family>/ is a shippable asset, at any depth — a
// family's namePattern may be a path. Dot entries (e.g. .gitkeep) are skipped.
// Glob keys come back as written, prefix included; `VENDOR_DIR` must match
// that prefix so the table below is keyed by `<family>/<path>` like the entries.
const VENDOR_DIR = '../vendor/';
const _vendorUrls = import.meta.glob('../vendor/**/*', {
  eager: true,
  query: '?url',
  import: 'default',
}) as Record<string, string>;

const _urls: Record<string, string> = {};
for (const [file, url] of Object.entries(_vendorUrls)) {
  _urls[file.slice(VENDOR_DIR.length)] = url;
}

/** Family → the version its resolvers fall back to. */
const _defaults: Record<string, string> = {};
/** Family → version → vendored asset name → entry. What the public API serves. */
const _entries: Record<string, Record<string, Record<string, AssetEntry>>> = {};

// ---- internal: loading the manifests into `_entries` -------------------------

/**
 * The family behind an `_specs` glob key such as
 * `./scripts/families/als-wasm/assets.mjs`: the directory holding the manifest.
 */
function familyFromGlobKey(globKey: string): string {
  const segments = globKey.split('/');
  return segments[segments.length - 2] ?? '';
}

function isFamilySpec(spec: unknown): spec is FamilySpec {
  if (typeof spec !== 'object' || spec === null) return false;
  const { namePattern, versions } = spec as Partial<FamilySpec>;
  return typeof namePattern === 'function' && typeof versions === 'object' && versions !== null;
}

/**
 * Freeze `value` and every object below it. Entries share `params` with the
 * manifest they come from, so nothing a caller can reach may stay writable.
 * Freezing before the recursion is what stops a cyclic manifest.
 */
function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

for (const [key, familySpec] of Object.entries(_specs)) {
  const name = familyFromGlobKey(key);
  if (!isFamilySpec(familySpec)) {
    throw new Error(
      `${name}: assets.mjs must default-export a family spec with a namePattern function and a versions map`,
    );
  }
  deepFreeze(familySpec);
  _defaults[name] = familySpec.defaultVersion ?? '';
  const versions: Record<string, Record<string, AssetEntry>> = {};
  for (const [version, { assets }] of Object.entries(familySpec.versions)) {
    const entries: Record<string, AssetEntry> = {};
    for (const [asset, assetSpec] of Object.entries(assets)) {
      if (assetSpec.vendored !== true) continue;
      entries[asset] = Object.freeze({
        ...assetSpec,
        family: name,
        version,
        asset,
        path: familySpec.namePattern(version, asset),
      });
    }
    versions[version] = entries;
  }
  _entries[name] = versions;
}

// ---- internal: lookup -------------------------------------------------------

function _resolveFamily(family: string): Record<string, Record<string, AssetEntry>> {
  const fam = _entries[family];
  if (!fam) {
    throw new Error(
      `Unknown vendor-assets family: ${family}. Known: ${Object.keys(_entries).join(', ')}.`,
    );
  }
  return fam;
}

function _resolveVersion(family: string, version?: string): Record<string, AssetEntry> {
  const fam = _resolveFamily(family);
  const resolved = version ?? _defaults[family]!;
  const entries = fam[resolved];
  if (!entries) {
    throw new Error(
      `Unknown vendor-assets version: ${family}@${resolved}. Known: ${Object.keys(fam).join(', ')}.`,
    );
  }
  return entries;
}
