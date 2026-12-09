// Warm latency: start every selected engine, warm up, then measure rounds with
// the engine order rotated per round so no engine keeps a positional advantage.
// Every sample goes to samples.jsonl. After the measured rounds, a snapshot
// pass renders every card once per engine with the same n (--snapshot-n) and
// writes png/<engine>/<card>.png, so the fidelity pass compares identical input.
//
// Readiness is the engine port accepting a TCP connection; /info is read after
// that only to check identity and record the version. Warm is not a cold
// measurement, so the /info request may load the worker before warmup runs.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CardName } from "../../cards/index.ts";
import { collectEnvironment } from "./environment.ts";
import type { ResolvedEngine } from "./engines.ts";
import { isPng, requestRender } from "./http.ts";
import { startEngine, verifyEngineInfo, type RunningEngine } from "./process.ts";
import { createRequestCounter } from "./selection.ts";
import type { EngineInfo, WarmRunConfig, WarmSample } from "./types.ts";

const MAX_LOGGED_ERRORS = 20;

export interface WarmOptions {
  readonly outDir: string;
  readonly engines: readonly ResolvedEngine[];
  readonly cards: readonly CardName[];
  readonly warmupRounds: number;
  readonly runs: number;
  readonly snapshotN: number;
  readonly listenTimeoutMs: number;
  readonly listenPollMs: number;
  readonly requestTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

interface SnapshotPng {
  readonly engine: string;
  readonly card: string;
  readonly png: Uint8Array;
}

export async function runWarm(options: WarmOptions): Promise<void> {
  const startedAt = new Date().toISOString();
  mkdirSync(path.join(options.outDir, "png"), { recursive: true });
  const samplesPath = path.join(options.outDir, "samples.jsonl");
  writeFileSync(samplesPath, "");

  const environment = await collectEnvironment(options.engines);
  const infos: EngineInfo[] = [];
  const nextN = createRequestCounter();
  const running = new Map<string, RunningEngine>();
  const snapshots: SnapshotPng[] = [];
  let snapshotErrors = 0;
  const totalRounds = options.runs;
  let warmupErrors = 0;
  let measuredSamples = 0;
  let measuredErrors = 0;
  let loggedErrors = 0;

  const logError = (label: string, message: string): void => {
    loggedErrors += 1;
    if (loggedErrors <= MAX_LOGGED_ERRORS) {
      console.error(`error: ${label}: ${message}`);
    } else if (loggedErrors === MAX_LOGGED_ERRORS + 1) {
      console.error(`error: further error lines suppressed after ${MAX_LOGGED_ERRORS}`);
    }
  };

  try {
    for (const engine of options.engines) {
      const started = await startEngine(engine, {
        logDir: path.join(options.outDir, "logs"),
        logFileName: `${engine.id}.log`,
        listenTimeoutMs: options.listenTimeoutMs,
        listenPollMs: options.listenPollMs,
        portFreeTimeoutMs: options.portFreeTimeoutMs,
      });
      running.set(engine.id, started);
      const info = await verifyEngineInfo(engine, started.baseUrl, {
        timeoutMs: options.listenTimeoutMs,
        pollMs: options.listenPollMs,
      });
      infos.push(info);
      console.log(
        `engine ${engine.id} listening on port ${engine.port} in ${started.listenMs.toFixed(1)} ms ` +
          `(version ${info.version}, pid ${started.pid})`,
      );
    }

    for (let round = 0; round < options.warmupRounds; round += 1) {
      for (const card of options.cards) {
        for (const engine of rotated(options.engines, round)) {
          const n = nextN();
          const result = await requestRender(
            running.get(engine.id)!.baseUrl,
            card,
            n,
            options.requestTimeoutMs,
          );
          if (result.error !== null) {
            warmupErrors += 1;
            logError(`warmup ${engine.id}/${card} n=${n}`, result.error);
          }
        }
      }
      console.log(`warmup round ${round + 1}/${options.warmupRounds} done`);
    }

    for (let round = 0; round < totalRounds; round += 1) {
      for (const card of options.cards) {
        for (const engine of rotated(options.engines, round)) {
          const n = nextN();
          const result = await requestRender(
            running.get(engine.id)!.baseUrl,
            card,
            n,
            options.requestTimeoutMs,
          );
          const sample: WarmSample = {
            engine: engine.id,
            card,
            round,
            n,
            wallMs: result.wallMs,
            status: result.status,
            cold: result.cold,
            timing: result.timing,
            pngBytes: result.pngBytes,
            error: result.error,
            at: new Date().toISOString(),
          };
          appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
          measuredSamples += 1;

          if (result.error !== null) {
            measuredErrors += 1;
            logError(`warm ${engine.id}/${card} round=${round} n=${n}`, result.error);
          }
        }
      }
      console.log(
        `round ${round + 1} of ${options.runs} done ` +
          `(${options.cards.length * options.engines.length} requests)`,
      );
    }

    for (const card of options.cards) {
      for (const engine of options.engines) {
        const result = await requestRender(
          running.get(engine.id)!.baseUrl,
          card,
          options.snapshotN,
          options.requestTimeoutMs,
        );
        if (result.status === 200 && result.png !== null && isPng(result.png)) {
          snapshots.push({ engine: engine.id, card, png: result.png });
        } else {
          snapshotErrors += 1;
          logError(`snapshot ${engine.id}/${card} n=${options.snapshotN}`, result.error ?? `status ${result.status}`);
        }
      }
    }
  } finally {
    for (const engine of [...running.values()].reverse()) {
      await engine.stop();
    }
  }

  for (const entry of snapshots) {
    const directory = path.join(options.outDir, "png", entry.engine);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `${entry.card}.png`), entry.png);
  }

  const config: WarmRunConfig = {
    command: "warm",
    startedAt,
    finishedAt: new Date().toISOString(),
    warmupRounds: options.warmupRounds,
    runs: options.runs,
    cards: options.cards,
    engines: options.engines.map((engine) => engine.id),
    snapshotN: options.snapshotN,
    environment,
    infos,
  };
  writeFileSync(
    path.join(options.outDir, "run.json"),
    `${JSON.stringify(config, null, 2)}\n`,
  );

  console.log(
    `warm finished: ${measuredSamples} samples (${measuredErrors} errors), ` +
      `${warmupErrors} warmup errors, ${snapshots.length} snapshot PNGs saved (${snapshotErrors} errors)`,
  );
  console.log(`samples: ${samplesPath}`);
}

function rotated(
  engines: readonly ResolvedEngine[],
  round: number,
): readonly ResolvedEngine[] {
  const offset = round % engines.length;
  return engines.map((_, index) => engines[(index + offset) % engines.length]!);
}
