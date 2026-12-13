# @playground/vendor-assets

A registry and provisioning pipeline for vendored binary assets. Each family is described by one small ES module (`families/<family>/assets.mjs`); the `ensure` script materializes assets into `build/`, checks them, and hardlinks the vendored ones into `vendor/`, and the runtime API resolves them to a web URL or a Node file path.

Registered families:

| Family | Versions | Assets | Vendored | Source |
| --- | --- | --- | --- | --- |
| `als-wasm` | `v11` (default; Agda 2.8.0) | `raw` = the upstream release wasm; `opt-size` (`wasm-opt -Oz`) and `opt-speed` (`wasm-opt -O3`) = derived locally from `raw` | `opt-speed` → `v11/als.opt-speed.wasm` | [agda/agda-language-server](https://github.com/agda/agda-language-server) releases |
| `agda-wasm` | `v2.9.0` (default) | `raw`, `opt-size` (`wasm-opt -Oz`), `opt-speed` (`wasm-opt -O3`) — all shipped upstream, so all plain downloads | `opt-speed` → `v2.9.0/agda.opt-speed.wasm` | [huangjunwen/agda-wasm-build](https://github.com/huangjunwen/agda-wasm-build) releases |

## Declaring assets

`families/<family>/assets.mjs` is the only file a family has — data plus the two functions that turn that data into files:

```js
const RAW = 'raw';
const WASM_OPT = { 'opt-size': '-Oz', 'opt-speed': '-O3' };

export default {
  defaultVersion: 'v11',
  namePattern: (version, asset) => `${version}/als.${asset}.wasm`,
  versions: {
    v11: {
      assets: {
        raw: { params: { url: 'https://…' }, sha256: '…', sizeBytes: 92003818 },
        'opt-speed': { vendored: true, sha256: '…', sizeBytes: 47587811 },
      },
    },
  },
  materialize: async ({ family, version, asset, params, path, resolve, tools }) => {
    // must write `path`
  },
};
```

That shape — `versions` → `assets` → asset specs — is all the mechanism prescribes. An "asset" is whatever the family needs (a binary variant, a data file of a different purpose, even a directory). The keys of an asset spec are fixed and belong to the mechanism; the family's own data lives under `params`, and what it means is up to the family's `materialize`.

- `namePattern(version, asset)` says where an asset of a version lives: `vendor/<family>/<namePattern>`. It may return a bare file name (`als.opt-speed.wasm`) or a relative path (`v11/opt-speed/als.wasm`); the result must stay inside the family directory, and two assets of one version must not land on the same path.
- `defaultVersion` is what the version-less registry API falls back to; it must name one of `versions`.

| Key | Meaning |
| --- | --- |
| `vendored` | `true` = the asset is produced into `vendor/` and exposed by the registry API. This flag decides what ships. |
| `sha256`, `sizeBytes` | Optional checksum. Checked once `ensure` has the asset — also on later runs — when present; not checked when absent. For a directory asset they cover the whole tree: `sha256` is taken over the files below it (their relative paths and contents, sorted by path), `sizeBytes` is their total size. Symbolic links inside are refused. |
| `params` | The family's own data, read by its `materialize` — e.g. `{ url }` for a download. Empty or omitted for an asset whose recipe lives in the hook. Also exposed, read-only, on what `getAssetEntry` returns. |

Any other key in an asset spec is rejected, so family data cannot end up where the mechanism looks.

- To vendor another declared asset, set `vendored: true` and run `ensure`; for a new one, add it to `assets` first. Remove the flag (and the file) to stop shipping it.
- `ensure` never rewrites the manifest. Without a checksum it prints the file's sha256 and size so they can be pinned; with one it exits non-zero on a mismatch.
- An asset that is not vendored — undeclared, or declared only as a build input — is rejected by `getAssetEntry` with an error naming the version looked up and its vendored assets, instead of silently resolving to another asset.

## How assets are materialized

The mechanism is asset-type agnostic: it knows nothing about downloads, archives or toolchains. `ensure` walks the vendored assets of the selected versions and, for each one that is not on disk (or no longer matches its checksum), calls the family's hook:

```js
materialize({ family, version, asset, params, path, resolve, tools })
```

| Part | Meaning |
| --- | --- |
| `params`, `path` | The asset's `params` (see the key table) and where to write it. `path` is relative to `build/`, which is also the cwd while the hook runs |
| `resolve(family, version, asset, { materialized })` | `{ path, params }` of any declared asset, of this or another family. With `materialized: true` the asset is guaranteed to be in `build/` and to pass its checksum first — that is how a hook states its dependencies, and dependencies are followed recursively (a cycle is an error). Asked for more than once in the same run (sequentially or in parallel), the asset is built and verified only once |
| `tools` | The toolbox: the named exports of every module under `src/scripts/tools/`, merged flat. Injected rather than imported because the registry loads this module in the browser |

The life of one vendored asset:

- in `build/` and passing its checksum → the hook is skipped
- in `build/` but failing it → removed and rebuilt
- missing → the hook runs; if it throws or leaves nothing behind, the run stops
- after the hook the checksum is verified again; a mismatch removes the build output, logs `FAIL` and makes `ensure` exit non-zero
- once every vendored asset passes verification, `vendor/` is cleared (keeping root dotfiles such as `.gitkeep`) and every verified vendored asset is hardlinked from `build/` into `vendor/` (falling back to a copy across filesystems)

`build/` and `vendor/` stay separate: non-vendored build inputs (such as a large upstream raw binary) and toolchain caches remain in `build/` across runs so rebuilding or switching variants does not re-download them, while `vendor/` is rebuilt from scratch on each passing run so it holds only the current vendored assets (stale versions, un-vendored files and removed families disappear automatically; if any asset fails verification, `vendor/` is left untouched). Deleting `build/` reclaims cache space without affecting `vendor/`.

| Family | `materialize` |
| --- | --- |
| `agda-wasm` | Downloads `params.url` — upstream already ships raw, opt-size and opt-speed — and leaves the checksum to the mechanism |
| `als-wasm` | An asset with a `params.url` is downloaded; `opt-size` / `opt-speed` are built from `raw` with binaryen's `wasm-opt`, asking for `raw` through `resolve(…, { materialized: true })`. Which asset is the base and which flags apply live in that file (`RAW`, `WASM_OPT`), not in the data |

A toolchain like binaryen is therefore a concern of the wasm families alone; a family that vendors, say, a compressed archive just downloads it.

## Tools

The mechanism and the script that runs it are one module, `src/scripts/ensure-assets.mjs`: manifest validation, the ensure loop, checksum verification and the `build/` → `vendor/` sync, runnable as shown under Usage. The unit test imports the same module for its `createEnsurer` and `validateFamilySpec`.

Plain utilities under `src/scripts/tools/` make up the `tools` toolbox, and a hook uses what it needs:

| Tool | Purpose |
| --- | --- |
| `curl.mjs` | `curl(url, outPath)` |
| `sha.mjs` | SHA-256 of a file (`sha256File`) |
| `binaryen.mjs` | wasm only: cached binaryen download (`ensureBinaryen()`, defaults to `.binaryen/` under `build/` and the pinned `DEFAULT_BINARYEN_VERSION`) and `runWasmOpt` |

## API surface

| Export | Purpose |
| --- | --- |
| `listFamilies()` | Every registered family, sorted |
| `listVersions(family)` | Versions with at least one vendored asset, in manifest order |
| `listAssets(family, version?)` | Vendored asset names of one version (defaults to `defaultVersion`) |
| `getAssetEntry(family, asset, version?)` | The asset's spec plus `family`, `version`, `asset`, `path` (version defaults to the family's `defaultVersion`). Frozen, like every family spec the registry loaded, so `params` can be read but not changed |
| `resolveAssetUrl(family, asset, version?)` | URLs in the browser (via Vite's `?url` glob): the URL string for a single-file asset, `Record<subPath, url>` for a directory asset |
| `resolveAssetPath(...)` | Absolute file-system path (Node only) |

## Usage

```ts
// one-time, before running: pnpm --filter @playground/vendor-assets ensure
const wasmUrl = resolveAssetUrl('als-wasm', 'opt-speed'); // web
const wasmPath = resolveAssetPath('agda-wasm', 'opt-speed'); // node
const entry = getAssetEntry('als-wasm', 'opt-speed'); // { version: 'v11', path: 'v11/als.opt-speed.wasm', … }
```

The list functions walk the same vendored set, e.g. to offer a choice of versions in a UI:

```ts
for (const version of listVersions('als-wasm')) {
  const assets = listAssets('als-wasm', version); // e.g. ['opt-speed']
}
```

A directory asset — its `namePattern` renders a directory, which the hook fills with files — is told apart by the return type:

```ts
const data = resolveAssetUrl('sqlite-wasm', 'data');
if (typeof data !== 'string') {
  for (const [subPath, url] of Object.entries(data)) {
    // subPath is relative to the asset directory, e.g. 'lang/zh.bin'
  }
}
```

```sh
node src/scripts/ensure-assets.mjs   # or: pnpm --filter @playground/vendor-assets ensure
```

`ensure` takes no arguments: the manifests alone decide what is built. It walks every family and every version, produces each vendored asset that is missing or no longer matches its checksum, and exits non-zero if something still fails its checksum. To build a different asset, change its `vendored` flag — there is no command-line selection.

## Caveats

- The runtime registry imports every `assets.mjs` into the browser bundle, so a family module must stay dependency-free: plain data plus `namePattern` and `materialize`, with no imports at all — not even dynamic ones (a test enforces it). Node-only work belongs in a tool, reached through `tools`.
- The registry relies on Vite's `import.meta.glob` (with `?url`) — the package assumes a Vite-compatible bundler
- Every non-dot file under `vendor/`, at any depth, is globbed into the bundle; `ensure` keeps `vendor/` strictly in sync with the `vendored` assets from `build/`. Since `ensure` always syncs every family, a build ships every vendored asset — set `vendored: false` for an asset a deployment should not carry
- The `ensure` script needs `curl` and network access; `als-wasm`'s derived assets additionally download binaryen into `build/.binaryen/` on first use
