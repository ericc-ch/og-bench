// Cold start: a fresh engine process per repeat and card. Readiness is the
// engine port accepting a TCP connection, so the first request the worker ever
// sees is /render. After that first render the runner reads /info to check the
// engine identity. The headline cold metric is spawn to the first PNG, so
// runtime boot, module load and the first render all count, however an engine
// splits them around opening its port; spawn-to-listen and first render are
// diagnostic. Repeats are interleaved across engines
// (repeat-major) so no engine holds an advantage from running first or last.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CardName } from "../../cards/index.ts";
import { collectEnvironment } from "./environment.ts";
import type { ResolvedEngine } from "./engines.ts";
import { requestRender } from "./http.ts";
import { errorMessage, startEngine, verifyEngineInfo, type RunningEngine } from "./process.ts";
import { createRequestCounter } from "./selection.ts";
import type { ColdReport, ColdSample, EngineInfo, RenderTiming } from "./types.ts";

export interface ColdOptions {
  readonly outDir: string;
  readonly engines: readonly ResolvedEngine[];
  readonly cards: readonly CardName[];
  readonly repeats: number;
  readonly listenTimeoutMs: number;
  readonly listenPollMs: number;
  readonly requestTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

export async function runCold(options: ColdOptions): Promise<void> {
  const startedAt = new Date().toISOString();
  mkdirSync(path.join(options.outDir, "logs"), { recursive: true });
  const environment = await collectEnvironment(options.engines);
  const infos: EngineInfo[] = [];
  const nextN = createRequestCounter();
  const samples: ColdSample[] = [];

  for (let repeat = 0; repeat < options.repeats; repeat += 1) {
    for (const engine of options.engines) {
      for (const card of options.cards) {
        const n = nextN();
        const logFileName = `${engine.id}-${card}-repeat${repeat}.log`;
        let running: RunningEngine | null = null;
        let spawnToListenMs: number | null = null;
        let firstRenderWallMs: number | null = null;
        let spawnToPngMs: number | null = null;
        let status: number | null = null;
        let cold: boolean | null = null;
        let timing: RenderTiming | null = null;
        let pngBytes: number | null = null;
        let error: string | null = null;

        try {
          running = await startEngine(engine, {
            logDir: path.join(options.outDir, "logs"),
            logFileName,
            listenTimeoutMs: options.listenTimeoutMs,
            listenPollMs: options.listenPollMs,
            portFreeTimeoutMs: options.portFreeTimeoutMs,
          });
          spawnToListenMs = running.listenMs;

          const result = await requestRender(running.baseUrl, card, n, options.requestTimeoutMs);
          spawnToPngMs = performance.now() - running.spawnedAt;
          firstRenderWallMs = result.wallMs;
          status = result.status;
          cold = result.cold;
          timing = result.timing;
          pngBytes = result.pngBytes;
          error = result.error;

          try {
            const info = await verifyEngineInfo(engine, running.baseUrl, {
              timeoutMs: options.listenTimeoutMs,
              pollMs: options.listenPollMs,
            });
            if (!infos.some((known) => known.engine === info.engine)) {
              infos.push(info);
            }
          } catch (infoError) {
            const message = `post-render /info failed: ${errorMessage(infoError)}`;
            error = error === null ? message : `${error}; ${message}`;
          }
        } catch (startupError) {
          error = `engine start failed: ${errorMessage(startupError)}`;
        } finally {
          if (running !== null) {
            await running.stop();
          }
        }

        const sample: ColdSample = {
          engine: engine.id,
          card,
          repeat,
          n,
          spawnToListenMs,
          firstRenderWallMs,
          spawnToPngMs,
          status,
          cold,
          timing,
          pngBytes,
          error,
          at: new Date().toISOString(),
        };
        samples.push(sample);

        if (error === null) {
          console.log(
            `cold ${engine.id}/${card} repeat ${repeat + 1}/${options.repeats}: ` +
              `spawn to PNG ${spawnToPngMs!.toFixed(1)} ms, listen ${spawnToListenMs!.toFixed(1)} ms, first render ${firstRenderWallMs!.toFixed(1)} ms, ` +
              `setup ${timing === null ? "n/a" : `${timing.setupMs.toFixed(1)} ms`}`,
          );
        } else {
          console.error(
            `cold ${engine.id}/${card} repeat ${repeat + 1}/${options.repeats} failed: ${error}`,
          );
        }
      }
    }
  }

  const report: ColdReport = {
    command: "cold",
    startedAt,
    finishedAt: new Date().toISOString(),
    repeats: options.repeats,
    cards: options.cards,
    engines: options.engines.map((engine) => engine.id),
    environment,
    infos,
    samples,
  };
  const reportPath = path.join(options.outDir, "cold.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`cold finished: ${samples.length} samples, report ${reportPath}`);
}
