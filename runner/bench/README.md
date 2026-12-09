# runner/bench

Measures the engines defined by the repository README's engine contract. It
never imports engine code: every engine is an HTTP server with `GET /info` and
`GET /render`.

## Commands

```
bun run bench.ts warm      [flags]   # warm latency, samples.jsonl + PNGs
bun run bench.ts cold      [flags]   # fresh-process readiness and first render
bun run bench.ts size      [flags]   # wrangler dry-run bundle, raw + gzip -9
bun run bench.ts summarize <DIR>     # summary.json + summary.md
```

Run `bun run bench.ts --help` (or `<command> --help`) for every flag, its
default, and the exit codes. Defaults are also declared in the `CommandSpec`
tables in `bench.ts`, which is the single source of truth for the help output.

## Engine registry

`engines.ts` lists the seven engines and their fixed ports:

| id | port | start |
|---|---|---|
| chromium | 8800 | `bun run start` in `engines/chromium` (reads `scripts.start`) |
| tinybrowser | 8801 | `bunx wrangler dev --port 8801` |
| takumi | 8802 | `bunx wrangler dev --port 8802` |
| satori | 8803 | `bunx wrangler dev --port 8803` |
| vercel-og | 8804 | `bunx wrangler dev --port 8804` |
| cf-wasm-og | 8805 | `bunx wrangler dev --port 8805` |
| next-og | 8806 | `bunx wrangler dev --port 8806` |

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

A start is only successful after `/info` answers with the expected `engine`
field; a different id (for example a stale server on the port) fails fast.
Before spawning, the runner waits for the port to stop answering `/info`.

## Output

`warm` writes, under `--out`:

- `samples.jsonl`: one JSON object per request (including failed requests).
- `png/<engine>/<card>.png`: the snapshot render with `--snapshot-n`, identical input on every engine so fidelity compares like with like.
- `run.json`: run config plus the `n` used for each saved PNG.
- `logs/<engine>.log`: engine stdout and stderr.

`cold` writes `cold.json` plus `logs/<engine>-<card>-repeat<N>.log` per attempt.
`size` writes `size.json`. `summarize` adds `summary.json` and `summary.md`.

## Statistics

Percentiles are nearest-rank: for `n` ascending values,
`rank = ceil(percentile / 100 * n)`, clamped to `1..n`, 1-based. p50 of 50
values is rank 25; p95 of 50 values is rank 48. Latency statistics use
successful samples only; error samples are counted and their messages listed,
never averaged in. `card = all` rows pool the raw samples, so they are not an
average of per-card averages.

Wall time is client `performance.now()` around `fetch`, including the body
read. `renderMs`, `setupMs` and `encodeMs` come from `x-og-timing`.

## Testing without real engines

`stub-engine.ts` implements the contract with a fixed PNG, simulated timings,
and optional induced failures.

```sh
rm -rf /tmp/og-bench-stub
bun run bench.ts warm \
  --engines stub-a,stub-b \
  --engine-command-override 'stub-a=bun run runner/bench/stub-engine.ts --name stub-a --port {port}' \
  --engine-port-override stub-a=8901 \
  --engine-command-override 'stub-b=bun run runner/bench/stub-engine.ts --name stub-b --port {port} --encode-ms-mode number' \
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

Synthetic engine commands with `{dir}` run in the repository root; use
repository-relative paths such as `runner/bench/stub-engine.ts`.

## Notes

- `--runs N` measures exactly N rounds. Engine order rotates each round.
- Every request gets a fresh `n`; the counter spans warmup and measured rounds.
- `size` skips non-workerd engines and engines without `wrangler.toml` instead
  of inventing a number.
