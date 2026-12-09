# og-bench

Compares dynamic Open Graph image engines on the same cards, in the same
runtime, against Chromium as the visual reference.

## Engines

| Id | Package | Input | Runtime |
|---|---|---|---|
| `chromium` | Playwright Chromium | HTML | Node (reference and baseline only) |
| `tinybrowser` | `@tinybrowser/wasm` | HTML | workerd |
| `takumi` | `@takumi-rs/wasm` | HTML | workerd |
| `satori` | `satori@0.32` + `@resvg/resvg-wasm` | element tree | workerd |
| `vercel-og` | `@vercel/og` (edge build) | element tree | workerd |
| `cf-wasm-og` | `@cf-wasm/og` | element tree | workerd |
| `next-og` | `next/og` (edge build) | element tree | workerd |

Satori is pinned to 0.32 because later versions cannot run on Workers
(vercel/satori#878).

## Cards

`cards/index.ts` defines every card once as an element tree
(`cards/element.ts`). Tree engines receive the tree. HTML engines receive
`toHtmlDocument(tree)` from `cards/html.ts`. Do not write a card twice.

Every card is 1200x630 and uses only the Geist Regular font
(`assets/Geist-Regular.ttf`). `CardInput.n` changes on every request so no
engine can return a cached frame.

## Engine contract

Each engine lives in `engines/<id>/` and serves one HTTP endpoint. The
runner only talks to this contract.

### `GET /render?card=<CardName>&n=<integer>`

- Responds `200` with `content-type: image/png` and the 1200x630 PNG.
- Responds `400` with a plain-text reason for an unknown card or a missing or
  non-integer `n`. Never guess a default.
- Sets `x-og-timing` to a JSON object with these fields, in milliseconds,
  measured with `performance.now()` inside the engine:
  - `setupMs`: one-time engine initialization done by this request (wasm
    instantiation, font registration). `0` when the engine was already set up.
  - `renderMs`: building the image from the card (layout and rasterization).
  - `encodeMs`: PNG encoding, when the engine exposes it as a separate step;
    `null` when it does not.
- Sets `x-og-cold` to `true` on the request that performed setup, else
  `false`.

### `GET /info`

Responds with JSON `{ "engine": "<id>", "version": "<package version>" }`.

### Rules for engine code

- Render exactly the card the request names; no engine-specific card edits.
  If an engine cannot render a feature, it renders it wrong and the
  fidelity report shows that.
- Load the font and avatar the way that runtime loads binary assets
  (Wrangler `Data` rules), then pass the avatar to `buildCard` as a
  `data:image/png;base64,...` URL.
- No caching of rendered output between requests.

## Runner

`runner/` starts each engine, then measures:

- **Warm latency**: after warmup, N requests per card with a fresh `n`,
  engines interleaved per round. Reports p50 and p95 of client wall time and
  of `renderMs`.
- **Cold start**: a fresh engine process, first request wall time and
  `setupMs`.
- **Fidelity**: per card, the PNG compared with Chromium's PNG for the same
  `n` (pixel mismatch ratio and a diff image).
- **Bundle size**: the deployed worker bundle, raw and gzip.

Results go to `results/<timestamp>/` as JSON plus a generated report.
