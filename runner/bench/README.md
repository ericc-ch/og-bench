# runner/bench

Measures the engines defined by the repository README's engine contract. It
never imports engine code: every engine is an HTTP server with `GET /info` and
`GET /render`.

## Commands

```
bun run bench.ts warm      [flags]   # warm latency, samples.jsonl + PNGs
bun run bench.ts cold      [flags]   # fresh-process TCP readiness and first render
bun run bench.ts size      [flags]   # wrangler dry-run bundle, raw + gzip -9
bun run bench.ts summarize <DIR>     # summary.json + summary.md
```

Run `bun run bench.ts --help` (or `<command> --help`) for every flag, its
default, and the exit codes. Defaults are also declared in the `CommandSpec`
tables in `bench.ts`, which is the single source of truth for the help output.

## Engine registry

`engines.ts` lists the eight engines, their directories and their fixed ports:

| id | port | directory | start |
|---|---|---|---|
| chromium | 8800 | `engines/chromium` | `bun run start` (reads `scripts.start`) |
| tinybrowser | 8801 | `engines/tinybrowser` | `workerd serve .workerd/config.capnp` |
| takumi | 8802 | `engines/takumi` | `workerd serve .workerd/config.capnp` |
| takumi-nocache | 8807 | `engines/takumi-nocache` | `workerd serve .workerd/config.capnp` |
| satori | 8803 | `engines/satori` | `workerd serve .workerd/config.capnp` |
| vercel-og | 8804 | `engines/vercel-og` | `workerd serve .workerd/config.capnp` |
| cf-wasm-og | 8805 | `engines/cf-wasm-og` | `workerd serve .workerd/config.capnp` |
| next-og | 8806 | `engines/next-og` | `workerd serve .workerd/config.capnp` |

Each registry row carries its own directory and its exact wrangler argument
list, so an engine can reuse another engine's directory with different flags
(`takumi-nocache`). Every workerd engine otherwise starts with identical
flags: `dev --port <port>`.

Chromium assumption: `engines/chromium/package.json` has `scripts.start` and the
runner invokes it as `bun run start`. The runner always sets `PORT` in the
child environment to the resolved port, so the script must honor it.

`--engine-command-override <id>=<command>` replaces the start command
(repeatable, `{port}` and `{dir}` are substituted, executed with `sh -c`).
`--engine-port-override <id>=<port>` changes the port. An id outside the
registry needs both overrides and runs in the repository root.

## Process handling

Engines run under `setsid` in their own process group. The runner stops them by
PID with SIGTERM, then SIGKILL after a grace period, and kills tracked groups
synchronously on Ctrl-C. It never matches process names.

Readiness is a TCP connect to the engine port, polled every
`--listen-poll-ms` (default 10). It is never an HTTP request, so the first
request a cold worker sees is `/render`. Before spawning, the runner waits for
the port to stop accepting TCP connections (also `--listen-poll-ms`).

`/info` is read only after readiness in `warm`, and only after the first
`/render` in `cold`, to check the expected `engine` field and record the
version. A different id (for example a stale server on the port) fails fast.

## Output

`warm` writes, under `--out`:

- `samples.jsonl`: one JSON object per request (including failed requests).
- `png/<engine>/<card>.png`: the snapshot render with `--snapshot-n`, identical input on every engine so fidelity compares like with like.
- `run.json`: run config, the `n` used for each saved PNG, environment metadata, and each engine's `/info`.
- `logs/<engine>.log`: engine stdout and stderr.

`cold` writes `cold.json` plus `logs/<engine>-<card>-repeat<N>.log` per attempt.
Repeats are interleaved across engines (repeat-major: for each repeat, every
engine runs), so an engine does not run first or last across the whole run.
`size` writes `size.json`. `summarize` adds `summary.json` and `summary.md`, and
reads `fidelity/<engine>/fidelity.json` when present.

`run.json`, `cold.json` and `size.json` record host facts without the hostname
or user name: CPU model, CPU count, total memory, OS release, platform, Bun
version, the Node version Bun reports, and the version from
`bunx wrangler --version` (or the probe error). `size` never starts an engine,
so its per-engine `/info` is recorded as `null`.

## Statistics

Percentiles are nearest-rank: for `n` ascending values,
`rank = ceil(percentile / 100 * n)`, clamped to `1..n`, 1-based. p50 of 50
values is rank 25; p95 of 50 values is rank 48. Latency statistics use
successful samples only; error samples are counted and their messages listed,
never averaged in.

The warm headline is client wall time per card: from sending the request to
reading the last PNG body byte, with `n`, p50, p95, min, max and errors.
`renderMs` and `setupMs` from `x-og-timing` are diagnostic and reported in a
secondary table. There is deliberately no pooled `card = all` row: one slow
card would dominate it and misread as an engine-wide number. When Chromium is
in the run, each engine also gets the geometric mean across cards of
(`engine` wall p50 / Chromium wall p50). PNG output bytes are reported per card
as the p50 of `pngBytes`.

Workerd engines run the bundle `wrangler deploy --dry-run` writes, on the bare
workerd binary, from `.workerd/config.capnp` (`prepareWorkerdBundles` in
`engines.ts` rebuilds both before every warm or cold run). No `wrangler dev`
proxy sits in front: that proxy opens the port before the runtime can serve,
which charged every Worker about 220 ms of local startup on its first request.

Cold start leads with `spawnToPngMs`: just before spawn to the first PNG's last
byte, so runtime boot, module and wasm load, Chromium's browser launch and the
first render all count. `spawnToListenMs`, `firstRenderWallMs` and `setupMs`
are diagnostic. Local workerd is not a Cloudflare edge cold start.

Bundle size leads with raw bytes: Cloudflare limits an uncompressed worker to
64 MiB and has no compressed limit. gzip -9 bytes are secondary.

## workerd timing quantization

workerd quantizes `performance.now()` to 1 ms, so `setupMs` and `renderMs` from
workerd engines are integer milliseconds. Chromium's values have a finer clock.
The headline wall time is measured by the runner in Bun, so it is not affected.

## Testing without real engines

`stub-engine.ts` implements the contract with a fixed PNG, simulated timings,
and optional induced failures.

```sh
rm -rf /tmp/og-bench-stub
bun run bench.ts warm \
  --engines stub-a,stub-b \
  --engine-command-override 'stub-a=bun run runner/bench/stub-engine.ts --name stub-a --port {port}' \
  --engine-port-override stub-a=8901 \
  --engine-command-override 'stub-b=bun run runner/bench/stub-engine.ts --name stub-b --port {port} --timing-shape legacy' \
  --engine-port-override stub-b=8902 \
  --cards text,gradient --warmup 2 --runs 5 --out /tmp/og-bench-stub

bun run bench.ts cold \
  --engines stub-a,stub-b \
  --engine-command-override 'stub-a=bun run runner/bench/stub-engine.ts --name stub-a --port {port}' \
  --engine-port-override stub-a=8901 \
  --engine-command-override 'stub-b=bun run runner/bench/stub-engine.ts --name stub-b --port {port}' \
  --engine-port-override stub-b=8902 \
  --cards text --repeats 3 --out /tmp/og-bench-stub

bun run bench.ts summarize /tmp/og-bench-stub
```

`--timing-shape legacy` emits `{setupMs, renderMs, encodeMs}`; the runner
records those samples as errors with the unexpected key named, which is how the
timing contract stays exact. `--info-requires-render true` makes `/info` answer
503 until the first `/render`, so a successful cold run proves readiness never
touched `/info`.

Synthetic engine commands with `{dir}` run in the repository root; use
repository-relative paths such as `runner/bench/stub-engine.ts`.
