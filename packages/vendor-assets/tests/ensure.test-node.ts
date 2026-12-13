import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createEnsurer, validateFamilySpec } = await import('../src/scripts/ensure-assets.mjs');

const familiesDir = fileURLToPath(new URL('../src/scripts/families', import.meta.url));
const NO_IMPORTS = /\b(?:import|require\s*\(|from\s*['"])/;

let workRoot: string;
let buildDir: string;
let vendorDir: string;
let said: { log: string[]; error: string[] };

beforeEach(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'vendor-assets-'));
  buildDir = join(workRoot, 'build');
  vendorDir = join(workRoot, 'vendor');
  await mkdir(buildDir, { recursive: true });
  await mkdir(vendorDir, { recursive: true });
  said = { log: [], error: [] };
  vi.spyOn(console, 'log').mockImplementation(m => said.log.push(String(m)));
  vi.spyOn(console, 'error').mockImplementation(m => said.error.push(String(m)));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(workRoot, { recursive: true, force: true });
});

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const inBuild = (rel: string) => join(buildDir, rel);
const inVendor = (rel: string) => join(vendorDir, rel);

async function writeTo(root: string, rel: string, data: string) {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
}

const writeBuild = (rel: string, data: string) => writeTo(buildDir, rel, data);
const writeVendor = (rel: string, data: string) => writeTo(vendorDir, rel, data);

async function existsIn(root: string, rel: string) {
  return lstat(join(root, rel)).then(
    () => true,
    () => false,
  );
}

async function namesIn(root: string, rel: string) {
  return (await readdir(join(root, rel))).sort();
}

async function isHardlinked(rel: string) {
  const [b, v] = await Promise.all([lstat(inBuild(rel)), lstat(inVendor(rel))]);
  return b.isFile() && v.isFile() && b.dev === v.dev && b.ino === v.ino;
}

/** What a materialize hook is given, as far as these tests read it. */
type Ctx = {
  family: string;
  version: string;
  asset: string;
  params: Record<string, unknown>;
  path: string;
  tools: Record<string, unknown>;
  resolve: (
    family: string,
    version: string,
    asset: string,
    opts?: { materialized?: boolean },
  ) => Promise<{ path: string; params: unknown }>;
};

type Hook = (ctx: Ctx) => unknown;

/** A one-version family whose assets land at `<version>/<asset>.bin`. */
function family(
  assets: Record<string, unknown>,
  materialize: Hook = () => {},
  namePattern: (version: string, asset: string) => string = (version, asset) =>
    `${version}/${asset}.bin`,
) {
  return { defaultVersion: 'v1', namePattern, versions: { v1: { assets } }, materialize };
}

function ensurerOf(specs: Record<string, unknown>, tools: Record<string, unknown> = {}) {
  const loadSpec = vi.fn(async (f: string) => validateFamilySpec(specs[f], f));
  return { ensurer: createEnsurer({ loadSpec, tools, buildDir, vendorDir }), loadSpec };
}

describe('validateFamilySpec', () => {
  it('accepts a family with a namePattern, a materialize hook and an assets map per version', () => {
    const spec = family({ app: {} });
    expect(validateFamilySpec(spec, 'f')).toBe(spec);
  });

  it('requires the pieces the mechanism relies on', () => {
    const hooks = { namePattern: () => 'x.bin', materialize: () => {} };
    expect(() => validateFamilySpec({ versions: {} }, 'f')).toThrow(/needs a namePattern/);
    expect(() => validateFamilySpec({ versions: {}, namePattern: hooks.namePattern }, 'f')).toThrow(
      /needs a materialize/,
    );
    expect(() => validateFamilySpec({ ...hooks, versions: { v1: {} } }, 'f')).toThrow(
      /f@v1: assets.mjs needs an "assets" map/,
    );
    expect(() =>
      validateFamilySpec({ ...hooks, versions: { v1: { assets: { app: null } } } }, 'f'),
    ).toThrow(/asset "app" needs an object/);
  });

  it('keeps family data out of the keys the mechanism reads', () => {
    expect(() => validateFamilySpec(family({ app: { url: 'https://x' } }), 'f')).toThrow(
      /asset "app" has an unknown key "url" — the mechanism reads vendored, sha256, sizeBytes, params; family data belongs under "params"/,
    );
    expect(() => validateFamilySpec(family({ app: { params: 'https://x' } }), 'f')).toThrow(
      /asset "app" needs "params" to be an object/,
    );
    expect(() => validateFamilySpec(family({ app: { sizeBytes: '5' } }), 'f')).toThrow(
      /asset "app" needs "sizeBytes" to be a number/,
    );
  });

  it('keeps every declared asset inside the family directory, vendored or not', () => {
    for (const path of ['../escape.bin', '/abs.bin', 'a/../b.bin', 'a//b.bin', 'a\\b.bin']) {
      expect(() =>
        validateFamilySpec(
          family({ src: {} }, undefined, () => path),
          'f',
        ),
      ).toThrow(/asset "src" renders to .* which is not a path inside the family directory/);
    }
  });

  it('refuses two assets that land on the same path', () => {
    const spec = family({ a: {}, b: {} }, undefined, () => 'same.bin');
    expect(() => validateFamilySpec(spec, 'f')).toThrow(
      /assets "a" and "b" both land at "same.bin" — the namePattern must tell them apart/,
    );
  });

  it('reports a namePattern that throws or returns a non-string', () => {
    const throwing = () => {
      throw new Error('boom');
    };
    expect(() => validateFamilySpec(family({ a: {} }, undefined, throwing), 'f')).toThrow(
      /namePattern failed for "a" — boom/,
    );
    expect(() =>
      validateFamilySpec(
        family({ a: {} }, undefined, () => 42 as unknown as string),
        'f',
      ),
    ).toThrow(/namePattern must return a string for "a"/);
  });

  it('requires defaultVersion to name one of the versions', () => {
    expect(() => validateFamilySpec({ ...family({ a: {} }), defaultVersion: 'v9' }, 'f')).toThrow(
      /f: assets.mjs "defaultVersion" must name one of its versions — got "v9"/,
    );
  });
});

describe('ensureAll', () => {
  it('walks every version of every family, builds passing outputs into buildDir and leaves vendorDir untouched on failure', async () => {
    await writeVendor('.gitkeep', '');
    await writeVendor('stale-family/v1/old.bin', 'old');
    const hook = async ({ asset, path }: Ctx) => writeBuild(path, asset);
    const { ensurer, loadSpec } = ensurerOf({
      a: {
        ...family({}, hook),
        versions: {
          v1: { assets: { x: { vendored: true } } },
          v2: { assets: { bad: { vendored: true, sizeBytes: 1 } } },
        },
      },
      b: family({ z: { vendored: true }, loose: {} }, hook),
      c: family({ only: {} }, hook),
    });

    expect(await ensurer.ensureAll(['a', 'b', 'c'])).toBe(1);
    expect(await existsIn(buildDir, 'a/v1/x.bin')).toBe(true);
    expect(await existsIn(buildDir, 'a/v2/bad.bin')).toBe(false);
    expect(await existsIn(buildDir, 'b/v1/z.bin')).toBe(true);
    expect(await existsIn(buildDir, 'b/v1/loose.bin')).toBe(false);
    expect(await existsIn(buildDir, 'c/v1/only.bin')).toBe(false);
    // Partial failure leaves vendorDir untouched rather than delivering half a run.
    expect(await existsIn(vendorDir, 'stale-family/v1/old.bin')).toBe(true);
    expect(await existsIn(vendorDir, 'a/v1/x.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'a/v2/bad.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'b/v1/z.bin')).toBe(false);
    expect(said.error).toEqual(['a/v2/bad.bin: FAIL size 3 != assets.mjs 1']);
    for (const pair of ['a@v1', 'a@v2', 'b@v1', 'c@v1']) {
      expect(said.log).toContain(`\n=== ${pair} ===`);
    }
    expect(said.log).toContain('nothing to ensure: no asset is flagged vendored');
    expect(loadSpec).toHaveBeenCalledTimes(3);
  });

  it('clears vendorDir before hardlinking on a passing run, keeping root dotfiles', async () => {
    await writeVendor('.gitkeep', '');
    await writeVendor('a/v0/old.bin', 'old-version');
    await writeVendor('a/v1/dropped.bin', 'un-vendored');
    await writeVendor('gone/v1/orphan.bin', 'removed-family');

    const hook = async ({ asset, path }: Ctx) => writeBuild(path, asset);
    const { ensurer } = ensurerOf({
      a: family({ x: { vendored: true }, dropped: {} }, hook),
    });

    expect(await ensurer.ensureAll(['a'])).toBe(0);
    expect(await isHardlinked('a/v1/x.bin')).toBe(true);
    expect(await existsIn(vendorDir, '.gitkeep')).toBe(true);
    expect(await existsIn(vendorDir, 'a/v0')).toBe(false);
    expect(await existsIn(vendorDir, 'a/v1/dropped.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'gone')).toBe(false);
  });
});

describe('createEnsurer', () => {
  it('hands the hook its context, writes to buildDir and hardlinks vendored output into vendorDir', async () => {
    const tools = { curl: vi.fn() };
    const assets = { app: { vendored: true, params: { origin: 'upstream' } } };
    let ctx: Ctx | undefined;
    const { ensurer } = ensurerOf(
      {
        f: family(assets, async c => {
          ctx = c;
          await writeBuild(c.path, 'hello');
        }),
      },
      tools,
    );

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    if (ctx === undefined) throw new Error('hook was not called');
    expect(ctx).toMatchObject({
      family: 'f',
      version: 'v1',
      asset: 'app',
      params: assets.app.params,
      path: 'f/v1/app.bin',
      tools,
    });
    expect(typeof ctx.resolve).toBe('function');
    expect(await readFile(inVendor('f/v1/app.bin'), 'utf8')).toBe('hello');
    expect(await isHardlinked('f/v1/app.bin')).toBe(true);
  });

  it('skips the hook when buildDir has a valid asset and still restores a missing or stale vendor hardlink', async () => {
    await writeBuild('f/v1/app.bin', 'hello');
    const hook = vi.fn();
    const { ensurer } = ensurerOf({
      f: family({ app: { vendored: true, sha256: sha256('hello'), sizeBytes: 5 } }, hook),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(hook).not.toHaveBeenCalled();
    expect(await isHardlinked('f/v1/app.bin')).toBe(true);
    expect(said.log).toEqual([
      '\n=== f@v1 ===',
      'f/v1/app.bin: already present',
      `f/v1/app.bin: OK (${sha256('hello')}, 5 bytes)`,
    ]);

    // A symlink in vendorDir pointing to buildDir is replaced with a real hardlink.
    await rm(inVendor('f/v1/app.bin'));
    await symlink(inBuild('f/v1/app.bin'), inVendor('f/v1/app.bin'));
    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(hook).not.toHaveBeenCalled();
    expect(await isHardlinked('f/v1/app.bin')).toBe(true);
  });

  it('produces a dependency in buildDir, keeps it cached there and never exposes it in vendorDir', async () => {
    const assets = { src: { params: { origin: 'upstream' } }, app: { vendored: true } };
    const order: string[] = [];
    let src: Awaited<ReturnType<Ctx['resolve']>> | undefined;
    const { ensurer } = ensurerOf({
      f: family(assets, async ({ asset, path, resolve, family: f, version }) => {
        if (asset === 'app') {
          src = await resolve(f, version, 'src', { materialized: true });
          expect(await existsIn(buildDir, 'f/v1/src.bin')).toBe(true);
        }
        await writeBuild(path, `${asset}-data`);
        order.push(asset);
      }),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(order).toEqual(['src', 'app']);
    if (src === undefined) throw new Error('src was not resolved');
    expect(src.path).toBe('f/v1/src.bin');
    expect(src.params).toBe(assets.src.params);
    expect(await namesIn(buildDir, 'f/v1')).toEqual(['app.bin', 'src.bin']);
    expect(await namesIn(vendorDir, 'f/v1')).toEqual(['app.bin']);
    expect(await isHardlinked('f/v1/app.bin')).toBe(true);
  });

  it('builds and verifies a shared input only once across sequential dependents in the same run', async () => {
    const made: string[] = [];
    const assets = {
      src: { sha256: sha256('src-data'), sizeBytes: 8 },
      first: { vendored: true },
      second: { vendored: true },
    };
    const { ensurer } = ensurerOf({
      f: family(assets, async ({ asset, path, resolve, family: f, version }) => {
        if (asset === 'src') {
          made.push(asset);
          await writeBuild(path, 'src-data');
          return;
        }
        const src = await resolve(f, version, 'src', { materialized: true });
        await writeBuild(path, `${asset}:${src.path}`);
      }),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(made).toEqual(['src']);
    expect(said.log.filter(line => line.startsWith('f/v1/src.bin:'))).toEqual([
      `f/v1/src.bin: OK (${sha256('src-data')}, 8 bytes)`,
    ]);
  });

  it('produces an input once when a hook asks for it in parallel', async () => {
    const made: string[] = [];
    const { ensurer } = ensurerOf({
      f: family({ src: {}, app: { vendored: true } }, async c => {
        const { asset, path, resolve, family: f, version } = c;
        if (asset === 'src') {
          made.push(asset);
          await writeBuild(path, 'src-data');
          return;
        }
        const [first, second] = await Promise.all([
          resolve(f, version, 'src', { materialized: true }),
          resolve(f, version, 'src', { materialized: true }),
        ]);
        await writeBuild(path, `${first.path}|${second.path}`);
      }),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(made).toEqual(['src']);
    expect(await readFile(inVendor('f/v1/app.bin'), 'utf8')).toBe('f/v1/src.bin|f/v1/src.bin');
  });

  it('handles a concurrent diamond dependency while the shared input is mid-materialize', async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const dStarted = deferred();
    const cAskedForD = deferred();
    const made: string[] = [];
    const assets = {
      d: { sha256: sha256('d-data') },
      b: {},
      c: {},
      app: { vendored: true },
    };
    const { ensurer } = ensurerOf({
      f: family(assets, async ({ asset, path, resolve, family: f, version }) => {
        if (asset === 'd') {
          made.push('d');
          dStarted.resolve();
          await cAskedForD.promise;
          await writeBuild(path, 'd-data');
          return;
        }
        if (asset === 'b') {
          const d = await resolve(f, version, 'd', { materialized: true });
          await writeBuild(path, `b(${d.path})`);
          return;
        }
        if (asset === 'c') {
          await dStarted.promise;
          const dPromise = resolve(f, version, 'd', { materialized: true });
          cAskedForD.resolve();
          const d = await dPromise;
          await writeBuild(path, `c(${d.path})`);
          return;
        }
        const [b, c] = await Promise.all([
          resolve(f, version, 'b', { materialized: true }),
          resolve(f, version, 'c', { materialized: true }),
        ]);
        await writeBuild(path, `${b.path}+${c.path}`);
      }),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(made).toEqual(['d']);
    expect(said.log.filter(line => line.startsWith('f/v1/d.bin:'))).toEqual([
      `f/v1/d.bin: OK (${sha256('d-data')}, 6 bytes)`,
    ]);
    expect(await readFile(inVendor('f/v1/app.bin'), 'utf8')).toBe('f/v1/b.bin+f/v1/c.bin');
  });

  it('lets a hook look an asset up without producing it', async () => {
    const assets = { src: {}, app: { vendored: true } };
    const hook = vi.fn(async ({ path, resolve }) => {
      await writeBuild(path, 'hello');
      return resolve('f', 'v1', 'src');
    });
    const { ensurer } = ensurerOf({ f: family(assets, hook) });

    await ensurer.ensureAll(['f']);
    expect(await hook.mock.results[0].value).toEqual({
      path: 'f/v1/src.bin',
      params: {},
    });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(await namesIn(vendorDir, 'f/v1')).toEqual(['app.bin']);
  });

  it('rejects unknown assets and versions', async () => {
    const { ensurer } = ensurerOf({
      f: family({ app: { vendored: true }, src: {} }, ({ resolve, family: f, version }) =>
        resolve(f, version, 'nope', { materialized: true }),
      ),
    });
    await expect(ensurer.ensureAll(['f'])).rejects.toThrow(
      /unknown asset: f@v1\/nope. Known: app, src./,
    );

    const other = ensurerOf({
      f: family({ app: { vendored: true } }, ({ resolve }) =>
        resolve('base', 'v9', 'bin', { materialized: true }),
      ),
      base: family({ bin: {} }),
    });
    await expect(other.ensurer.ensureAll(['f'])).rejects.toThrow(
      /unknown version: base@v9. Known: v1./,
    );
  });

  it('reports circular dependencies, including self-cycles and cross-branch cycles', async () => {
    const mutual = ensurerOf({
      f: family(
        { a: { vendored: true }, b: { vendored: true } },
        ({ asset, resolve, family: f, version }) =>
          resolve(f, version, asset === 'a' ? 'b' : 'a', { materialized: true }),
      ),
    });
    await expect(mutual.ensurer.ensureAll(['f'])).rejects.toThrow(
      /circular dependency: f@v1\/a → f@v1\/b → f@v1\/a/,
    );

    const self = ensurerOf({
      f: family({ a: { vendored: true } }, ({ resolve, family: f, version }) =>
        resolve(f, version, 'a', { materialized: true }),
      ),
    });
    await expect(self.ensurer.ensureAll(['f'])).rejects.toThrow(
      /circular dependency: f@v1\/a → f@v1\/a/,
    );

    let markDStarted!: () => void;
    const dStarted = new Promise<void>(r => {
      markDStarted = r;
    });
    let markCWaiting!: () => void;
    const cWaiting = new Promise<void>(r => {
      markCWaiting = r;
    });
    const crossBranch = ensurerOf({
      f: family(
        { d: {}, b: {}, c: {}, app: { vendored: true } },
        async ({ asset, resolve, family: f, version }) => {
          if (asset === 'd') {
            markDStarted();
            await cWaiting;
            await resolve(f, version, 'c', { materialized: true });
            return;
          }
          if (asset === 'b') {
            await resolve(f, version, 'd', { materialized: true });
            return;
          }
          if (asset === 'c') {
            await dStarted;
            const p = resolve(f, version, 'd', { materialized: true });
            markCWaiting();
            await p;
            return;
          }
          await Promise.all([
            resolve(f, version, 'b', { materialized: true }),
            resolve(f, version, 'c', { materialized: true }),
          ]);
        },
      ),
    });
    await expect(crossBranch.ensurer.ensureAll(['f'])).rejects.toThrow(
      /circular dependency: f@v1\/c → f@v1\/d → f@v1\/c/,
    );
  });

  it('rebuilds an asset in buildDir that no longer matches its checksum and updates the vendor link', async () => {
    await writeBuild('f/v1/app.bin', 'stale');
    await writeVendor('f/v1/app.bin', 'stale');
    const hook = vi.fn(async ({ path }) => writeBuild(path, 'hello'));
    const { ensurer } = ensurerOf({
      f: family({ app: { vendored: true, sha256: sha256('hello'), sizeBytes: 5 } }, hook),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(await readFile(inVendor('f/v1/app.bin'), 'utf8')).toBe('hello');
    expect(await isHardlinked('f/v1/app.bin')).toBe(true);
    expect(said.log).toEqual([
      '\n=== f@v1 ===',
      'f/v1/app.bin: already present',
      `f/v1/app.bin: sha256 ${sha256('stale')} != assets.mjs ${sha256('hello')} — rebuilding`,
      `f/v1/app.bin: OK (${sha256('hello')}, 5 bytes)`,
    ]);
  });

  it('drops a rebuilt asset that still fails its checksum, leaves vendorDir untouched and keeps cached inputs', async () => {
    const assets = {
      src: {},
      app: { vendored: true, sha256: sha256('wanted') },
      other: { vendored: true },
    };
    const { ensurer } = ensurerOf({
      f: family(assets, async ({ asset, path, resolve, family: f, version }) => {
        if (asset === 'app') await resolve(f, version, 'src', { materialized: true });
        await writeBuild(path, `${asset}-data`);
      }),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(1);
    expect(said.error).toEqual([
      `f/v1/app.bin: FAIL sha256 ${sha256('app-data')} != assets.mjs ${sha256('wanted')}`,
    ]);
    expect(await existsIn(buildDir, 'f/v1/app.bin')).toBe(false);
    expect(await existsIn(buildDir, 'f/v1/other.bin')).toBe(true);
    expect(await existsIn(buildDir, 'f/v1/src.bin')).toBe(true);
    expect(await existsIn(vendorDir, 'f/v1/app.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'f/v1/other.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'f/v1/src.bin')).toBe(false);
  });

  it('checks sizeBytes on its own, hints about unpinned assets and never edits the manifest', async () => {
    const assets = {
      sized: { vendored: true, sizeBytes: 5 },
      loose: { vendored: true },
      big: { vendored: true, sizeBytes: 9 },
    };
    const { ensurer } = ensurerOf({
      f: family(assets, ({ path }) => writeBuild(path, 'hello')),
    });

    expect(await ensurer.ensureAll(['f'])).toBe(1);
    expect(said.log).toContain(`f/v1/sized.bin: OK (${sha256('hello')}, 5 bytes)`);
    expect(said.log).toContain(
      `f/v1/loose.bin: no checksum in assets.mjs (sha256 ${sha256('hello')}, sizeBytes 5)`,
    );
    expect(said.error).toEqual(['f/v1/big.bin: FAIL size 5 != assets.mjs 9']);
    expect(assets).toEqual({
      sized: { vendored: true, sizeBytes: 5 },
      loose: { vendored: true },
      big: { vendored: true, sizeBytes: 9 },
    });
  });

  it('leaves no asset behind when the hook writes nothing or throws', async () => {
    const silent = ensurerOf({ f: family({ app: { vendored: true } }) });
    await expect(silent.ensurer.ensureAll(['f'])).rejects.toThrow(
      /asset "f@v1\/app" was not written to f\/v1\/app.bin/,
    );

    const failing = ensurerOf({
      f: family({ app: { vendored: true } }, async ({ path }) => {
        await writeBuild(path, 'half');
        throw new Error('boom');
      }),
    });
    await expect(failing.ensurer.ensureAll(['f'])).rejects.toThrow(/boom/);
    expect(await existsIn(buildDir, 'f/v1/app.bin')).toBe(false);
    expect(await existsIn(vendorDir, 'f/v1/app.bin')).toBe(false);
  });

  it('follows a dependency into another family without leaking it into vendorDir', async () => {
    const { ensurer, loadSpec } = ensurerOf({
      top: family({ tool: { vendored: true } }, async ({ path, resolve }) => {
        const bin = await resolve('base', 'v1', 'bin', { materialized: true });
        await writeBuild(path, `built from ${bin.path}`);
      }),
      base: family({ bin: {} }, ({ path }) => writeBuild(path, 'bin-data')),
    });

    expect(await ensurer.ensureAll(['top'])).toBe(0);
    expect(loadSpec).toHaveBeenCalledWith('base');
    expect(await readFile(inVendor('top/v1/tool.bin'), 'utf8')).toBe('built from base/v1/bin.bin');
    expect(await isHardlinked('top/v1/tool.bin')).toBe(true);
    expect(await existsIn(buildDir, 'base/v1/bin.bin')).toBe(true);
    expect(await existsIn(vendorDir, 'base')).toBe(false);
  });

  it('does nothing for a version without vendored assets', async () => {
    const hook = vi.fn();
    const { ensurer } = ensurerOf({ f: family({ src: {} }, hook) });

    expect(await ensurer.ensureAll(['f'])).toBe(0);
    expect(hook).not.toHaveBeenCalled();
  });
});

describe('a directory asset', () => {
  const TREE = { 'a.txt': 'alpha', 'sub/b.txt': 'bravo' };

  /** The digest the mechanism defines for a tree: sorted paths, each `path\0contents\0`. */
  function digestOf(tree: Record<string, string>) {
    const hash = createHash('sha256');
    for (const [path, contents] of Object.entries(tree).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      hash.update(`${path}\0`);
      hash.update(contents);
      hash.update('\0');
    }
    const sizeBytes = Object.values(tree).reduce((total, contents) => total + contents.length, 0);
    return { sha256: hash.digest('hex'), sizeBytes };
  }

  /** A family whose `data` asset is a directory; its hook writes `tree` below `path`. */
  function treeFamily(tree: Record<string, string>, assetSpec: Record<string, unknown>) {
    const hook = vi.fn(async ({ path }: Ctx) => {
      for (const [name, contents] of Object.entries(tree))
        await writeBuild(`${path}/${name}`, contents);
    });
    return {
      hook,
      spec: family({ data: { vendored: true, ...assetSpec } }, hook, () => 'v1/data'),
    };
  }

  const data = 'f/v1/data';

  it('passes on the tree digest, hardlinks every file into vendorDir, whatever order files came in', async () => {
    await writeBuild(`${data}/sub/b.txt`, 'bravo');
    await writeBuild(`${data}/a.txt`, 'alpha');
    const { hook, spec } = treeFamily(TREE, digestOf(TREE));

    expect(await ensurerOf({ f: spec }).ensurer.ensureAll(['f'])).toBe(0);
    expect(hook).not.toHaveBeenCalled();
    expect(await isHardlinked(`${data}/a.txt`)).toBe(true);
    expect(await isHardlinked(`${data}/sub/b.txt`)).toBe(true);
    expect(said.log).toEqual([
      '\n=== f@v1 ===',
      `${data}: already present`,
      `${data}: OK (${digestOf(TREE).sha256}, 10 bytes in 2 files)`,
    ]);
  });

  it('rebuilds when a file below it changed, appeared or went missing, and cleans stale files in vendorDir', async () => {
    const pinned = digestOf(TREE);
    const broken = {
      changed: { 'a.txt': 'ALPHA', 'sub/b.txt': 'bravo' },
      added: { ...TREE, 'zz.txt': 'extra' },
      missing: { 'a.txt': 'alpha' },
    };
    for (const [how, tree] of Object.entries(broken)) {
      said.log = [];
      await rm(inBuild('f/v1'), { recursive: true, force: true });
      await rm(inVendor('f/v1'), { recursive: true, force: true });
      for (const [name, contents] of Object.entries(tree)) {
        await writeBuild(`${data}/${name}`, contents);
        await writeVendor(`${data}/${name}`, contents);
      }
      const { hook, spec } = treeFamily(TREE, pinned);

      expect(await ensurerOf({ f: spec }).ensurer.ensureAll(['f']), how).toBe(0);
      expect(hook, how).toHaveBeenCalledTimes(1);
      expect(await readFile(inVendor(`${data}/a.txt`), 'utf8'), how).toBe('alpha');
      expect(await readFile(inVendor(`${data}/sub/b.txt`), 'utf8'), how).toBe('bravo');
      expect(await existsIn(vendorDir, `${data}/zz.txt`), how).toBe(false);
      expect(await isHardlinked(`${data}/a.txt`), how).toBe(true);
      expect(await isHardlinked(`${data}/sub/b.txt`), how).toBe(true);
      expect(said.log.at(-1), how).toBe(`${data}: OK (${pinned.sha256}, 10 bytes in 2 files)`);
    }
  });

  it('hints with the tree digest when nothing is pinned', async () => {
    const { spec } = treeFamily(TREE, {});

    expect(await ensurerOf({ f: spec }).ensurer.ensureAll(['f'])).toBe(0);
    expect(said.log).toEqual([
      '\n=== f@v1 ===',
      `${data}: no checksum in assets.mjs (sha256 ${digestOf(TREE).sha256}, sizeBytes 10)`,
    ]);
    expect(await isHardlinked(`${data}/a.txt`)).toBe(true);
  });

  it('refuses a symbolic link below it', async () => {
    await writeBuild(`${data}/a.txt`, 'alpha');
    await symlink(inBuild(`${data}/a.txt`), inBuild(`${data}/link.txt`));
    const { spec } = treeFamily(TREE, digestOf(TREE));

    await expect(ensurerOf({ f: spec }).ensurer.ensureAll(['f'])).rejects.toThrow(
      /link\.txt: a directory asset may only hold regular files and directories — found a symbolic link/,
    );
  });
});

describe('the shipped families', () => {
  it.each(['agda-wasm', 'als-wasm'])('%s declares a valid, dependency-free family', async name => {
    const file = join(familiesDir, name, 'assets.mjs');
    const source = await readFile(file, 'utf8');
    expect(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')).not.toMatch(
      NO_IMPORTS,
    );

    const familySpec = validateFamilySpec((await import(pathToFileURL(file).href)).default, name);
    const vendored = Object.entries<Record<string, unknown>>(
      familySpec.versions[familySpec.defaultVersion].assets,
    ).filter(([, assetSpec]) => assetSpec.vendored === true);
    expect(
      vendored.map(([asset]) => familySpec.namePattern(familySpec.defaultVersion, asset)),
    ).toEqual([name === 'als-wasm' ? 'v11/als.opt-speed.wasm' : 'v2.9.0/agda.opt-speed.wasm']);
  });
});
