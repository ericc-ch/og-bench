// One CLI: `bun run bench.ts <command> [flags]`. The command specs below are
// the single source of truth for flags, defaults and `--help` text.

import path from "node:path";
import {
  optionalList,
  optionalText,
  parseFlags,
  renderCommandHelp,
  renderGlobalHelp,
  requiredList,
  requireInteger,
  UsageError,
  type CommandSpec,
  type FlagSpec,
  type ParsedValues,
} from "./args.ts";
import { runCold } from "./cold.ts";
import { ENGINE_IDS, prepareWorkerdBundles, resolveEngines, type ResolvedEngine } from "./engines.ts";
import { errorMessage, installSignalHandlers } from "./process.ts";
import {
  parseCardSelection,
  parseCommandOverrides,
  parseEngineSelection,
  parsePortOverrides,
  resolveOutDir,
} from "./selection.ts";
import { runSize } from "./size.ts";
import { runSummarize } from "./summarize.ts";
import { runWarm } from "./warm.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

const ENGINES_FLAG: FlagSpec = {
  name: "engines",
  placeholder: "<id,id|all>",
  kind: "list",
  defaultValue: "all",
  defaultText: "all",
  min: null,
  repeatable: false,
  description: `Engines to run: comma-separated ids, or all (${ENGINE_IDS.join(", ")})`,
};

const COMMAND_OVERRIDE_FLAG: FlagSpec = {
  name: "engine-command-override",
  placeholder: "<id=command>",
  kind: "text",
  defaultValue: null,
  defaultText: "none",
  min: null,
  repeatable: true,
  description:
    "Replace an engine start command (repeatable). {port} and {dir} are substituted; runs via sh -c",
};

const PORT_OVERRIDE_FLAG: FlagSpec = {
  name: "engine-port-override",
  placeholder: "<id=port>",
  kind: "text",
  defaultValue: null,
  defaultText: "none",
  min: null,
  repeatable: true,
  description: "Override an engine port (repeatable); required for ids outside the registry",
};

const OUT_FLAG: FlagSpec = {
  name: "out",
  placeholder: "<dir>",
  kind: "text",
  defaultValue: null,
  defaultText: "results/<timestamp>",
  min: null,
  repeatable: false,
  description: "Output directory, created if missing; relative paths resolve from the cwd",
};

const LISTEN_TIMEOUT_FLAG: FlagSpec = {
  name: "listen-timeout-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "30000",
  defaultText: "30000",
  min: 1,
  repeatable: false,
  description: "How long to wait for the engine port to accept a TCP connection, and for post-render /info verification",
};

const LISTEN_POLL_FLAG: FlagSpec = {
  name: "listen-poll-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "2",
  defaultText: "2",
  min: 1,
  repeatable: false,
  description: "Interval between TCP connect attempts while waiting for the engine port",
};

const REQUEST_TIMEOUT_FLAG: FlagSpec = {
  name: "request-timeout-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "30000",
  defaultText: "30000",
  min: 1,
  repeatable: false,
  description: "Timeout for one /render request including the body read",
};

const PORT_FREE_TIMEOUT_FLAG: FlagSpec = {
  name: "port-free-timeout-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "5000",
  defaultText: "5000",
  min: 1,
  repeatable: false,
  description: "How long to wait for an engine port to stop accepting TCP connections before starting",
};

const WARM_COMMAND: CommandSpec = {
  name: "warm",
  summary: "Start engines, warm up, then measure warm latency per round.",
  usage: "warm [flags]",
  positionals: [],
  flags: [
    ENGINES_FLAG,
    {
      name: "cards",
      placeholder: "<name,name|all>",
      kind: "list",
      defaultValue: "all",
      defaultText: "all",
      min: null,
      repeatable: false,
      description: "Cards to render: comma-separated names, or all",
    },
    {
      name: "warmup",
      placeholder: "<rounds>",
      kind: "integer",
      defaultValue: "5",
      defaultText: "5",
      min: 0,
      repeatable: false,
      description: "Warmup rounds before measuring; requests are sent but not recorded",
    },
    {
      name: "runs",
      placeholder: "<rounds>",
      kind: "integer",
      defaultValue: "50",
      defaultText: "50",
      min: 1,
      repeatable: false,
      description: "Measured rounds; each round requests every card from every engine",
    },
    {
      name: "snapshot-n",
      placeholder: "<n>",
      kind: "integer",
      defaultValue: "7",
      defaultText: "7",
      min: 0,
      repeatable: false,
      description: "n for the snapshot pass that writes png/<engine>/<card>.png; every engine renders the same input",
    },
    OUT_FLAG,
    LISTEN_TIMEOUT_FLAG,
    LISTEN_POLL_FLAG,
    REQUEST_TIMEOUT_FLAG,
    PORT_FREE_TIMEOUT_FLAG,
    COMMAND_OVERRIDE_FLAG,
    PORT_OVERRIDE_FLAG,
  ],
  notes: [
    "Readiness is a TCP connect to the engine port; /info is read only to verify identity and record the version.",
    "For each card, engines are requested in an order rotated by round: round r starts at engine r.",
    "Every request gets a fresh n, unique for the whole run.",
    "Each request appends one JSON line to <out>/samples.jsonl, including failed requests.",
    "After the measured rounds, a snapshot pass renders every card on every engine with --snapshot-n and writes <out>/png/<engine>/<card>.png.",
    "Engine stdout and stderr go to <out>/logs/<engine>.log; engines are stopped by PID process group at the end.",
  ],
};

const COLD_COMMAND: CommandSpec = {
  name: "cold",
  summary: "Start a fresh engine per repeat, time TCP readiness and the first render.",
  usage: "cold [flags]",
  positionals: [],
  flags: [
    ENGINES_FLAG,
    {
      name: "cards",
      placeholder: "<name,name|all>",
      kind: "list",
      defaultValue: "all",
      defaultText: "all",
      min: null,
      repeatable: false,
      description: "Cards to render: comma-separated names, or all",
    },
    {
      name: "repeats",
      placeholder: "<count>",
      kind: "integer",
      defaultValue: "5",
      defaultText: "5",
      min: 1,
      repeatable: false,
      description: "Fresh engine processes per engine and card",
    },
    OUT_FLAG,
    LISTEN_TIMEOUT_FLAG,
    LISTEN_POLL_FLAG,
    REQUEST_TIMEOUT_FLAG,
    PORT_FREE_TIMEOUT_FLAG,
    COMMAND_OVERRIDE_FLAG,
    PORT_OVERRIDE_FLAG,
  ],
  notes: [
    "Readiness is a TCP connect to the engine port, never /info, so the first request the worker sees is /render.",
    "spawnToPngMs is the headline cold metric: just before spawn to the first PNG's last byte read. spawnToListenMs and firstRenderWallMs (request sent to last PNG byte) are diagnostic.",
    "setupMs comes from x-og-timing on that first render; workerd quantizes performance.now() to 1 ms.",
    "/info is read after the first render only to verify engine identity, so it cannot warm the worker early.",
    "Each repeat is a fresh engine process; repeats are interleaved across engines (repeat-major).",
    "Local workerd is not a Cloudflare edge cold start.",
    "Each attempt writes <out>/logs/<engine>-<card>-repeat<N>.log and appends to <out>/cold.json.",
  ],
};

const SIZE_COMMAND: CommandSpec = {
  name: "size",
  summary: "Measure the wrangler dry-run bundle: raw bytes headline, gzip -9 secondary.",
  usage: "size [flags]",
  positionals: [],
  flags: [
    ENGINES_FLAG,
    OUT_FLAG,
    {
      name: "size-timeout-ms",
      placeholder: "<ms>",
      kind: "integer",
      defaultValue: "300000",
      defaultText: "300000",
      min: 1,
      repeatable: false,
      description: "Timeout for one `bunx wrangler deploy --dry-run` run",
    },
    PORT_OVERRIDE_FLAG,
  ],
  notes: [
    "Runs `bunx wrangler deploy --dry-run --outdir <tmp>` in the engine directory; the temp dir is removed afterwards.",
    "Counts only deployed files: README.md and *.map source maps in the outdir are excluded.",
    "Raw bytes are the headline: Cloudflare limits an uncompressed worker to 64 MiB and has no compressed limit.",
    "Non-workerd engines are reported as skipped, never given a fake size.",
    "gzip bytes are secondary: zlib level 9 on each emitted file.",
  ],
};

const SUMMARIZE_COMMAND: CommandSpec = {
  name: "summarize",
  summary: "Write summary.json and summary.md from a run directory.",
  usage: "summarize <DIR>",
  positionals: [{ name: "DIR", description: "Run directory containing samples.jsonl, cold.json or size.json (resolved from the cwd)" }],
  flags: [],
  notes: [
    "Percentile definition: nearest-rank. For n ascending values, rank = ceil(percentile / 100 * n), clamped to 1..n.",
    "p50 of 50 samples is rank 25; p95 of 50 samples is rank 48.",
    "Latency statistics use successful samples only; error samples are counted separately.",
    "Reads samples.jsonl, cold.json, size.json and fidelity/<engine>/fidelity.json when present; writes summary.json and summary.md into DIR.",
    "Warm headline: client wall time per card (p50/p95/min/max) and, per engine, the geometric mean across cards of engine p50 / chromium p50.",
  ],
};

const COMMANDS: readonly CommandSpec[] = [WARM_COMMAND, COLD_COMMAND, SIZE_COMMAND, SUMMARIZE_COMMAND];

const GLOBAL_NOTES: readonly string[] = [
  "Engine ports: chromium 8800, tinybrowser 8801, takumi 8802, satori 8803, vercel-og 8804, cf-wasm-og 8805, next-og 8806, takumi-nocache 8807.",
  "Workerd engines run their `wrangler deploy --dry-run` bundle on bare workerd (engines/<id>/.workerd/config.capnp, rebuilt before every warm or cold run).",
  "Assumption for chromium: engines/chromium/package.json has scripts.start, invoked as `bun run start`; it must listen on its port (the runner sets PORT in the child environment).",
  "Request overrides define an engine: `--engine-command-override <id>=<command>` plus `--engine-port-override <id>=<port>`; unknown ids run in the repository root.",
  "Engine processes run under `setsid` in their own process group and are stopped by PID; Ctrl-C stops every tracked engine.",
  "Default --out is <repo>/results/<UTC timestamp>; --out paths are created if missing.",
  "Exit codes: 0 success, 1 runtime failure, 2 usage error.",
];

interface RunBase {
  readonly engines: readonly ResolvedEngine[];
  readonly outDir: string;
}

interface RunTimeouts {
  readonly requestTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

interface RunListen {
  readonly listenTimeoutMs: number;
  readonly listenPollMs: number;
}

function buildRunBase(
  values: ParsedValues,
  commandResolution: "required" | "skip",
): RunBase {
  const engineIds = parseEngineSelection(requiredList(values, "engines"));
  const commandOverrides = parseCommandOverrides(optionalList(values, "engine-command-override"));
  const portOverrides = parsePortOverrides(optionalList(values, "engine-port-override"));
  const engines = resolveEngines({
    repoRoot: REPO_ROOT,
    ids: engineIds,
    commandOverrides,
    portOverrides,
    commandResolution,
  });
  const outDir = resolveOutDir(REPO_ROOT, optionalText(values, "out"), new Date());
  return { engines, outDir };
}

function readTimeouts(values: ParsedValues): RunTimeouts {
  return {
    requestTimeoutMs: requireInteger(values, "request-timeout-ms"),
    portFreeTimeoutMs: requireInteger(values, "port-free-timeout-ms"),
  };
}

function readListen(values: ParsedValues): RunListen {
  return {
    listenTimeoutMs: requireInteger(values, "listen-timeout-ms"),
    listenPollMs: requireInteger(values, "listen-poll-ms"),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const first = argv[0];
  if (first === undefined) {
    process.stderr.write(renderGlobalHelp(COMMANDS, GLOBAL_NOTES));
    return 2;
  }
  if (first === "--help" || first === "-h" || first === "help") {
    process.stdout.write(renderGlobalHelp(COMMANDS, GLOBAL_NOTES));
    return 0;
  }

  const command = COMMANDS.find((candidate) => candidate.name === first);
  if (command === undefined) {
    process.stderr.write(`error: unknown command "${first}"\n\n`);
    process.stderr.write(renderGlobalHelp(COMMANDS, GLOBAL_NOTES));
    return 2;
  }

  const parsed = parseFlags(command, argv.slice(1));
  if (parsed.help) {
    process.stdout.write(renderCommandHelp(command, "bun run bench.ts"));
    return 0;
  }

  switch (command.name) {
    case "warm": {
      const base = buildRunBase(parsed.values, "required");
      await prepareWorkerdBundles(base.engines);
      await runWarm({
        ...base,
        ...readTimeouts(parsed.values),
        ...readListen(parsed.values),
        cards: parseCardSelection(requiredList(parsed.values, "cards")),
        warmupRounds: requireInteger(parsed.values, "warmup"),
        runs: requireInteger(parsed.values, "runs"),
        snapshotN: requireInteger(parsed.values, "snapshot-n"),
      });
      return 0;
    }
    case "cold": {
      const base = buildRunBase(parsed.values, "required");
      await prepareWorkerdBundles(base.engines);
      await runCold({
        ...base,
        ...readTimeouts(parsed.values),
        ...readListen(parsed.values),
        cards: parseCardSelection(requiredList(parsed.values, "cards")),
        repeats: requireInteger(parsed.values, "repeats"),
      });
      return 0;
    }
    case "size": {
      const base = buildRunBase(parsed.values, "skip");
      await runSize({
        outDir: base.outDir,
        engines: base.engines,
        sizeTimeoutMs: requireInteger(parsed.values, "size-timeout-ms"),
      });
      return 0;
    }
    case "summarize": {
      runSummarize({ dir: parsed.positionals[0]! });
      return 0;
    }
    default:
      throw new Error(`internal: unhandled command "${command.name}"`);
  }
}

installSignalHandlers();
main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    if (error instanceof UsageError) {
      process.stderr.write(`run \`bun run bench.ts --help\` for flags and defaults\n`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = 1;
  });
