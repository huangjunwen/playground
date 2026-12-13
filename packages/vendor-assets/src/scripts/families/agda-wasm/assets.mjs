// Agda-wasm family.
//
// Upstream already ships every variant of a version, so each asset is a plain download.
export default {
  defaultVersion: 'v2.9.0',
  namePattern: (version, asset) => `${version}/agda.${asset}.wasm`,
  versions: {
    'v2.9.0': {
      assets: {
        raw: {
          params: {
            url: 'https://github.com/huangjunwen/agda-wasm-build/releases/download/agda-wasm-v2.9.0/agda.wasm',
          },
          sha256: '6daf01ebfb779b2b04ddfa341df04bee2e103bf4ba40de807921433982745019',
          sizeBytes: 108372597,
        },
        'opt-size': {
          params: {
            url: 'https://github.com/huangjunwen/agda-wasm-build/releases/download/agda-wasm-v2.9.0/agda.opt-size.wasm',
          },
          sha256: '24c7718c7807ef117e936eee940fadb1d0d8b97151b42e426d712d8affa5ee46',
          sizeBytes: 34495106,
        },
        'opt-speed': {
          params: {
            url: 'https://github.com/huangjunwen/agda-wasm-build/releases/download/agda-wasm-v2.9.0/agda.opt-speed.wasm',
          },
          sha256: 'd5882da89457deae8320fab066463893e156696cf327e1a7bdd0eb2f8bce5bd6',
          sizeBytes: 57565658,
          vendored: true,
        },
      },
    },
  },

  /** Download the asset from `params.url`. */
  materialize: ({ asset, params, path, tools }) => {
    if (!params.url) throw new Error(`asset "${asset}" needs a "params.url"`);
    console.log(`${asset}: downloading ${params.url}`);
    return tools.curl(params.url, path);
  },
};
