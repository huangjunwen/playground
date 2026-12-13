import { listAssets, listFamilies, listVersions, resolveAssetUrl } from '@playground/vendor-assets';
import { expect, test } from 'vitest';

test('listFamilies / listVersions / listAssets work in the browser build pipeline', () => {
  expect(listFamilies()).toEqual(['agda-wasm', 'als-wasm']);
  expect(listVersions('als-wasm')).toEqual(['v11']);
  expect(listAssets('als-wasm', 'v11')).toEqual(['opt-speed']);
});

test('resolveAssetUrl works in the browser build pipeline', () => {
  const optSpeed = resolveAssetUrl('als-wasm', 'opt-speed', 'v11');
  expect(optSpeed).toEqual(expect.any(String));
  expect(() => resolveAssetUrl('als-wasm', 'raw', 'v11')).toThrow(/Unknown vendor-assets asset/);
});
