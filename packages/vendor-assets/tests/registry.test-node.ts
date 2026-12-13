import {
  getAssetEntry,
  listAssets,
  listFamilies,
  listVersions,
  resolveAssetPath,
  resolveAssetUrl,
} from '@playground/vendor-assets';
import { describe, expect, test } from 'vitest';
import { urlsAt } from '../src/registry';

test('listFamilies / listVersions / listAssets enumerate what is vendored', () => {
  expect(listFamilies()).toEqual(['agda-wasm', 'als-wasm']);
  expect(listVersions('agda-wasm')).toEqual(['v2.9.0']);
  expect(listVersions('als-wasm')).toEqual(['v11']);
  expect(listAssets('als-wasm')).toEqual(['opt-speed']);
  expect(listAssets('als-wasm', 'v11')).toEqual(['opt-speed']);
  expect(listAssets('agda-wasm', 'v2.9.0')).toEqual(['opt-speed']);
  for (const family of listFamilies()) {
    for (const version of listVersions(family)) {
      expect(listAssets(family, version).length).toBeGreaterThan(0);
    }
  }
});

test('getAssetEntry returns the vendored metadata for agda-wasm opt-speed', () => {
  const optSpeed = getAssetEntry('agda-wasm', 'opt-speed');
  expect(optSpeed.family).toBe('agda-wasm');
  expect(optSpeed.version).toBe('v2.9.0');
  expect(optSpeed.asset).toBe('opt-speed');
  expect(optSpeed.path).toBe('v2.9.0/agda.opt-speed.wasm');
  expect(optSpeed.sha256!).toMatch(/^[0-9a-f]{64}$/);
  expect(optSpeed.sizeBytes).toBe(57565658);
});

test('getAssetEntry returns the vendored metadata for als-wasm opt-speed', () => {
  const optSpeed = getAssetEntry('als-wasm', 'opt-speed');
  expect(optSpeed.family).toBe('als-wasm');
  expect(optSpeed.version).toBe('v11');
  expect(optSpeed.asset).toBe('opt-speed');
  expect(optSpeed.path).toBe('v11/als.opt-speed.wasm');
  expect(optSpeed.sha256!).toMatch(/^[0-9a-f]{64}$/);
  expect(optSpeed.sizeBytes).toBe(47587811);
});

test('unknown family / version / asset throws', () => {
  expect(() => getAssetEntry('sqlite-wasm', 'raw')).toThrow(/Unknown vendor-assets family/);
  expect(() => getAssetEntry('als-wasm', 'nope')).toThrow(
    /Unknown vendor-assets asset: als-wasm@v11\/nope\. Known: opt-speed\./,
  );
  expect(() => getAssetEntry('als-wasm', 'raw')).toThrow(/Unknown vendor-assets asset/);
  expect(() => listVersions('sqlite-wasm')).toThrow(/Unknown vendor-assets family/);
  expect(() => listAssets('sqlite-wasm')).toThrow(/Unknown vendor-assets family/);
  expect(() => listAssets('als-wasm', 'v6')).toThrow(/Unknown vendor-assets version/);
});

test('an entry, its params and the manifest behind them are frozen', () => {
  const optSpeed = getAssetEntry('agda-wasm', 'opt-speed');
  expect(Object.isFrozen(optSpeed)).toBe(true);
  expect(Object.isFrozen(optSpeed.params)).toBe(true);
  expect(optSpeed.vendored).toBe(true);
  expect(optSpeed.params?.url).toMatch(/agda\.opt-speed\.wasm$/);
  expect(() => {
    (optSpeed as { path: string }).path = 'hijacked.wasm';
  }).toThrow(TypeError);
  expect(() => {
    (optSpeed.params as Record<string, unknown>).url = 'https://evil.example';
  }).toThrow(TypeError);
  expect(getAssetEntry('agda-wasm', 'opt-speed').path).toBe('v2.9.0/agda.opt-speed.wasm');
});

test('a single-file asset resolves to its URL string', () => {
  for (const url of [
    resolveAssetUrl('als-wasm', 'opt-speed'),
    resolveAssetUrl('agda-wasm', 'opt-speed'),
  ]) {
    expect(url).toEqual(expect.any(String));
  }
});

test('resolveAssetPath points at the vendored files', () => {
  expect(resolveAssetPath('als-wasm', 'opt-speed')).toMatch(
    /\/vendor\/als-wasm\/v11\/als\.opt-speed\.wasm$/,
  );
  expect(resolveAssetPath('agda-wasm', 'opt-speed')).toMatch(
    /\/vendor\/agda-wasm\/v2\.9\.0\/agda\.opt-speed\.wasm$/,
  );
});

describe('urlsAt', () => {
  const table = {
    'f/v1/app.wasm': 'u-app',
    'f/v1/data/a.bin': 'u-a',
    'f/v1/data/sub/b.bin': 'u-b',
    'f/v1/data-2/c.bin': 'u-c',
  };

  test('a file is its URL', () => {
    expect(urlsAt(table, 'f/v1/app.wasm')).toBe('u-app');
  });

  test('a directory maps the files below it, keyed by sub path', () => {
    expect(urlsAt(table, 'f/v1/data')).toEqual({ 'a.bin': 'u-a', 'sub/b.bin': 'u-b' });
  });

  test('a directory match stops at a path separator', () => {
    expect(urlsAt(table, 'f/v1/dat')).toBeUndefined();
    expect(urlsAt(table, 'f/v1/data-')).toBeUndefined();
  });

  test('neither a file nor a directory is undefined', () => {
    expect(urlsAt(table, 'f/v1/missing')).toBeUndefined();
  });
});
