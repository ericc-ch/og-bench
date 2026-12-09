# Fidelity runner

Compares a candidate engine's PNGs against Chromium's PNGs and writes a diff
image per card plus a machine-readable report.

```sh
cd runner/fidelity
bun install
bun run compare.ts --reference DIR --candidate DIR --out DIR
```

- `DIR` holds `<card>.png` files (see `CARD_NAMES` in `cards/index.ts`).
- Every card present in both directories is compared with `pixelmatch`
  (threshold 0.1) with anti-aliased pixels **counted** as mismatches
  (`includeAA: true`). The comparison is fixed on purpose so reports stay
  comparable across runs.
- `<out>/<card>.diff.png` shows the differing pixels.
- `<out>/fidelity.json` maps each card to `{ mismatchedPixels, mismatchRatio,
  ssim, width, height }`, or to an `error` entry when the PNGs differ in size
  or one side is missing. Sizes are never rescaled.
- `ssim` is the mean SSIM over the RGBA frames from `ssim.js` 5.0.1 (pinned
  exact) with its reference defaults: gaussian window 11, wang downsample,
  matlab luma. 1 means identical structure; scores can be negative.
- Exit status: 0 all cards match, 1 a card differs or failed, 2 bad arguments.

Only cards present in at least one directory appear in the report; cards in one
directory only are error entries, never silently dropped.

`bun run bench.ts summarize <run dir>` reads
`<run dir>/fidelity/<engine>/fidelity.json` and adds a per-card mismatch % and
SSIM table to `summary.md`, so run the comparison with
`--out <run dir>/fidelity/<engine>`.
