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

## Demos

`demos/pages/*.html` are arbitrary HTML documents — inline `<script>`,
`<style>`, `<canvas>`, tables, whole inlined libraries — used to show what a
real browser engine renders that an element-tree renderer cannot. The gallery
runner sends every page to every engine through a second endpoint.

### `POST /html`

The request body is one complete UTF-8 HTML document. The response is the same
`200` / `image/png` / 1200x630 frame as `/render`, with the same registered
Geist 400 + 700 fonts, viewport and `x-og-timing` / `x-og-cold` semantics: the
`setupMs` / `renderMs` clock starts after setup, at the parsed body, and covers
everything through the PNG bytes. An empty body is `400`.

- `chromium`, `tinybrowser` and `takumi` render the document directly.
- `satori` has no HTML parser. It converts the document with
  `satori-html@0.3.2` (pinned) and renders the resulting tree. A conversion or
  render failure is `422` with the error message as `text/plain`; that is an
  expected demo outcome, not a bug to hide.
- `takumi` returns `422` with the message when its renderer throws.

`/render` and `/html` share one render function in every engine: `/render`
builds the card document and calls it, `/html` passes the request body through.

Tinybrowser runs scripts because it is a browser. `/html` mounts with
`mount(url, html, { waitUntil: "load" })`, so inline scripts and the DOM and
canvas state they produce by the load event are in the screenshot. Timers and
`requestAnimationFrame` scheduled but not fired when load arrives do not
advance afterwards — the screenshot does not pump the event loop — so demos
render their final frame during load and disable chart animation.

Request bodies of at least 10 MiB reach the engines, because demos inline
Mermaid and similar libraries. Chromium rejects bodies above 64 MiB with
`413`. Tinybrowser's wasm mount has its own 8 MiB document cap: a larger
document fails the navigation (`500` in the gallery), so keep an
inline-library demo under 8 MiB even though the transport accepts more.

### Gallery runner

```sh
cd demos/runner
bun run gallery.ts --pages ../pages/dist --engines chromium,tinybrowser,takumi,satori --out ../../results/demos
```

The runner starts the same engine processes as `runner/bench` (registry,
commands and PID process-group teardown are imported, not copied), POSTs every
top-level `*.html`, and writes `<out>/<demo>/<engine>.png`, or
`<engine>.error.txt` with the status and body for a non-200 or non-PNG answer.
`<out>/gallery.html` shows one section per demo with one column per engine,
Chromium first as the reference, labeled with its wall time.
`CHROMIUM_EXECUTABLE_PATH` is required when Chromium is selected.

## Runner

`runner/` starts each engine, then measures:

- **Warm latency** (headline): after warmup, N requests per card with a fresh
  `n`, engines interleaved per round. End-to-end client time: request sent
  to last PNG byte read. Reports per card p50, p90, p95, p99, min, max, and the
  geometric mean across cards of each engine's p50 relative to Chromium.
- **Cold start**: a fresh engine process. Readiness is a TCP connect to the
  port, never an HTTP request, so the first request the worker ever sees is
  `/render`. Reports spawn to the first PNG, so runtime boot and the first
  render both count. Workers run on bare workerd; a local start is not a
  Cloudflare edge cold start.
- **Fidelity**: per card, the PNG rendered with one fixed `n` compared with
  Chromium's PNG for the same `n`: pixel mismatch ratio with anti-aliased
  pixels counted, SSIM, and a diff image.
- **Output**: PNG bytes per card.
- **Bundle size**: the deployed worker bundle (Wrangler dry-run, source maps
  excluded), raw bytes; Cloudflare's limit is 64 MiB uncompressed.

Results go to `results/<timestamp>/` as JSON plus a generated report.

## Figures

`figures/build.ts` renders the blog figures into light and dark PNGs at 2x
from three inputs: a results directory with fidelity, PNGs and bundle sizes
(`--run`), a warm and cold run over every card (`--speed`), and optionally a
demo gallery. Figures compare five engines: Chromium, tinybrowser, Takumi with
its renderer cache off (`takumi-nocache`), Satori 0.32, and @vercel/og (Satori
0.29 with an older resvg; same pixels, faster blur).

Speed follows Vercel's OG launch post, which reported p90 and p99 latency
against a Chromium baseline that paid its own startup. Workers run their
`wrangler deploy --dry-run` bundle on bare workerd (no `wrangler dev` proxy),
warm results report p50, p90 and p99 over 200 requests, and cold is spawn to
the first PNG, so Chromium's browser launch and each Worker's runtime boot and
wasm load all count:

```sh
cd runner/bench
E=chromium,tinybrowser,takumi-nocache,satori,vercel-og
bun run bench.ts warm --engines $E --cards all --runs 200 --out ../../results/run7
bun run bench.ts cold --engines $E --cards all --repeats 20 --out ../../results/run7
bun run bench.ts summarize ../../results/run7
cd ../../figures
CHROMIUM_EXECUTABLE_PATH=... bun run build.ts --run ../results/run4 --speed ../results/run7 \
  --out ../results/figures --gallery ../results/gallery5 --demo-tinybrowser "tinybrowser main (b48346d)"
```

Fidelity overlays reuse the fidelity comparison settings (pixelmatch threshold
0.1, anti-aliasing counted) and fail if their mismatch count differs from
`summary.json`.
