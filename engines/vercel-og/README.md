# vercel-og engine

Runs `@vercel/og`'s edge build in workerd.

## Version pin

`@vercel/og` is pinned to 1.0.1. 1.0.2 and 1.0.3 move to satori 0.33.x, whose
bundled harfbuzzjs loader reads `self.location.href` and looks for an `hb.wasm`
file the package does not ship, so import or render fails under workerd
(vercel/satori#801, vercel/satori#878). 1.0.1 uses satori 0.29.0, which runs.
This is the same reason the root README pins satori to 0.32.

## Patch

The edge build resolves its fallback font with
`fetch(new URL("./Geist-Regular.ttf", import.meta.url))` at module scope. That
assumes a bundler that rewrites the asset URL, so under Wrangler it fails on a
`file:` URL before the first render. `scripts/patch.mjs` runs as `postinstall`
and writes `dist/index.edge.patched.js`, which imports the benchmark font as a
Wrangler `Data` module instead. The import is a computed relative path to the
same `assets/Geist-Regular.ttf` that `src/worker.ts` imports, so Wrangler emits
the font once. `src/worker.ts` imports the patched file.
