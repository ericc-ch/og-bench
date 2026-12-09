# takumi-nocache

`takumi` with the renderer's cross-request cache off. Both engines run the
same worker source, `engines/takumi/src/engine.ts`; only the renderer options
differ (`src/worker.ts`).

## Run

```sh
(cd engines/takumi && bun install)     # shared source, dependencies and asset imports
(cd engines/takumi-nocache && bun install)
(cd engines/takumi-nocache && bunx wrangler dev --port 8807)
```

Listens on `http://127.0.0.1:8807` and reports `engine: "takumi-nocache"` from
`/info`. `engines/takumi-nocache` has no `@takumi-rs/wasm` dependency of its
own: the shared source resolves the package from `engines/takumi/node_modules`,
so install `engines/takumi` first.

## What is off

`new Renderer({ cache: { maxBytes: 0, images: "none", glyphs: "none" } })`
(defined as `CACHE_OFF` in `engines/takumi/src/engine.ts`):

- `maxBytes: 0` keeps no cross-render bytes in the shared pool.
- `images: "none"` stops decoded images and the SVG rasters and downscaled
  bitmaps drawn from them being kept for the next render.
- `glyphs: "none"` stops resolved glyphs and their masks being kept.

Fonts stay registered: `registerFont` data is not a per-render cache and a
render cannot draw text without it. `fonts` keeps its default, and the
registered face stays in the pool (verified with `Renderer.cacheStats()`:
`fonts.current` keeps the face bytes while `images.current` and
`glyphs.current` drop to 0).
