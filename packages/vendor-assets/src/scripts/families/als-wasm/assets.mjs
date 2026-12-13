// Als-wasm family.
//
// Upstream (agda/agda-language-server releases) ships raw wasm per Agda
// version; the optimized assets are derived from it locally with binaryen.

/** The asset the optimized ones are built from. */
const RAW = 'raw';

/** wasm-opt flags of each derived asset. */
const WASM_OPT = { 'opt-size': '-Oz', 'opt-speed': '-O3' };

export default {
  defaultVersion: 'v11',
  versions: {
    v11: {
      assets: {
        raw: {
          params: {
            url: 'https://github.com/agda/agda-language-server/releases/download/v11/als-v11-Agda-2.8.0-wasm.wasm',
          },
          sha256: 'f4c7f8a0f00a6d20d3691aaf698d23da2fe750da0b565c6da5e81d071286f6a5',
          sizeBytes: 92003818,
        },
        'opt-size': {
          sha256: '8dd5c2863a4ee507ec0ea67e7ba3f55a28ad1c3e933ccb37fbdf07ad20c8504b',
          sizeBytes: 29043830,
        },
        'opt-speed': {
          vendored: true,
          sha256: '1f0c798b24fe26422b83f8a4b69363bf2421d76a810aeca638ca9c7e42887819',
          sizeBytes: 47587811,
        },
      },
    },
  },

  namePattern: (version, asset) => `${version}/als.${asset}.wasm`,

  /**
   * A derived asset is optimized from `raw` with wasm-opt; anything else is
   * downloaded from `params.url`.
   */
  materialize: async ({ family, version, asset, params, path, resolve, tools }) => {
    const flags = WASM_OPT[asset];
    if (flags === undefined) {
      if (!params.url) throw new Error(`asset "${asset}" needs a "params.url"`);
      console.log(`${asset}: downloading ${params.url}`);
      return tools.curl(params.url, path);
    }
    const raw = await resolve(family, version, RAW, { materialized: true });
    const wasmOpt = await tools.ensureBinaryen();
    tools.runWasmOpt(wasmOpt, flags, raw.path, path);
  },
};
