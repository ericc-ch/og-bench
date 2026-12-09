# og-bench

Compares dynamic Open Graph image engines on the same cards, in the same
runtime, against Chromium as the visual reference.

## Engines

| Id | Package | Input | Runtime |
|---|---|---|---|
| `chromium` | Playwright Chromium | HTML | Node (reference and baseline only) |
| `tinybrowser` | `@tinybrowser/wasm` | HTML | workerd |
| `takumi` | `@takumi-rs/wasm` | HTML | workerd |
| `takumi-nocache` | `@takumi-rs/wasm`, renderer cache off | HTML | workerd |
| `satori` | `satori@0.32` + `@resvg/resvg-wasm` | element tree | workerd |
| `vercel-og` | `@vercel/og` (edge build) | element tree | workerd |
| `cf-wasm-og` | `@cf-wasm/og` | element tree | workerd |
| `next-og` | `next/og` (edge build) | element tree | workerd |

Satori is pinned to 0.32 and `@vercel/og` to 1.0.1 because later versions
cannot run on Workers (vercel/satori#878). `vercel-og`, `cf-wasm-og` and
`next-og` all wrap satori 0.29 + resvg 2.4.1; report them as one family.

Takumi keeps decoded images, SVG rasters and glyph masks across requests by
default. `takumi` runs that default (what a warm Worker gets);
`takumi-nocache` turns the renderer cache off, so the pair separates raw
render cost from cache hits.

## Cards

`cards/index.ts` defines every card once as an element tree
(`cards/element.ts`). Tree engines receive the tree. HTML engines receive
`toHtmlDocument(tree)` from `cards/html.ts`. Do not write a card twice.

Every card is 1200x630 and uses Geist 1.9.2 Regular (400) and Bold (700)
(`assets/Geist-Regular.ttf`, `assets/Geist-Bold.ttf`, OFL in
`assets/Geist-LICENSE.txt`). Every engine registers both weights, so no engine
synthesizes bold. `CardInput.n` changes on every request so no engine can
return a cached frame.

Cards state every property whose default differs between engines. Every
element is `box-sizing: border-box` (CSS defaults to content-box; Satori and
Takumi default to border-box). Positioned decoration that should sit behind
text gets explicit stacking.

## Engine contract

Each engine lives in `engines/<id>/` and serves one HTTP endpoint. The
runner only talks to this contract.

### `GET /render?card=<CardName>&n=<integer>`

- Responds `200` with `content-type: image/png` and the 1200x630 PNG.
- Responds `400` with a plain-text reason for an unknown card or a missing or
  non-integer `n`. Never guess a default.
- Sets `x-og-timing` to a JSON object with these fields, in milliseconds,
  measured with `performance.now()` inside the engine. They are diagnostics;
  the headline metric is the runner's end-to-end client time.
  - `setupMs`: one-time engine initialization done by this request, made only
    of the engine's own init calls (wasm instantiation, font registration).
    No dummy renders. `0` when the engine was already set up.
  - `renderMs`: all per-request work, end to end: from the parsed query
    through `buildCard`, any per-request engine objects (contexts, tabs,
    pages), layout, rasterization and PNG encoding, to the PNG bytes, with
    per-request teardown finished. Only the `Response` construction is
    outside it.
- Sets `x-og-cold` to `true` on the request that performed setup, else
  `false`.

### `GET /info`

Responds with JSON `{ "engine": "<id>", "version": "<package version>" }`.

### Rules for engine code

- Render exactly the card the request names; no engine-specific card edits.
  If an engine cannot render a feature, it renders it wrong and the
  fidelity report shows that.
- Load the fonts and avatar the way that runtime loads binary assets
  (Wrangler `Data` rules). Build the avatar `data:image/png;base64,...` URL
  once at module scope, identically in every workerd engine.
- Bundle each asset once. A build patch must not add a second copy.
- No caching of rendered output between requests.

## Runner

`runner/` starts each engine, then measures:

- **Warm latency** (headline): after warmup, N requests per card with a fresh
  `n`, engines interleaved per round. End-to-end client time: request sent
  to last PNG byte read. Reports per card p50, p95, min, max, and the
  geometric mean across cards of each engine's p50 relative to Chromium.
- **Cold start**: a fresh engine process. Readiness is a TCP connect to the
  port, never an HTTP request, so the first request the worker ever sees is
  `/render`. Reports that first request's end-to-end time. Local
  `wrangler dev` is not a Cloudflare edge cold start.
- **Fidelity**: per card, the PNG rendered with one fixed `n` compared with
  Chromium's PNG for the same `n`: pixel mismatch ratio with anti-aliased
  pixels counted, SSIM, and a diff image.
- **Output**: PNG bytes per card.
- **Bundle size**: the deployed worker bundle (Wrangler dry-run, source maps
  excluded), raw bytes; Cloudflare's limit is 64 MiB uncompressed.

Results go to `results/<timestamp>/` as JSON plus a generated report.
