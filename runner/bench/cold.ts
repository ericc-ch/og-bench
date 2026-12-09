// Cold start: one fresh engine process per repeat and card. Time spawn to the
// complete /info body, then the first /render, then stop the process group.
// The raw samples go to cold.json; summarize builds the table.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CardName } from "../../cards/index.ts";
import type { ResolvedEngine } from "./engines.ts";
import { requestRender } from "./http.ts";
import { errorMessage, startEngine, type RunningEngine } from "./process.ts";
import { createRequestCounter } from "./selection.ts";
import type { ColdReport, ColdSample } from "./types.ts";

export interface ColdOptions {
  readonly outDir: string;
  readonly engines: readonly ResolvedEngine[];
  readonly cards: readonly CardName[];
  readonly repeats: number;
  readonly readyTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

export async function runCold(options: ColdOptions): Promise<void> {
  const startedAt = new Date().toISOString();
  mkdirSync(path.join(options.outDir, "logs"), { recursive: true });
  const nextN = createRequestCounter();
  const samples: ColdSample[] = [];

  for (const engine of options.engines) {
    for (const card of options.cards) {
      for (let repeat = 0; repeat < options.repeats; repeat += 1) {
        const n = nextN();
        const logFileName = `${engine.id}-${card}-repeat${repeat}.log`;
        let running: RunningEngine | null = null;
        let spawnToReadyMs: number | null = null;
        let wallMs: number | null = null;
        let status: number | null = null;
        let cold: boolean | null = null;
        let timing: ColdSample["timing"] = null;
        let pngBytes: number | null = null;
        let error: string | null = null;

        try {
          running = await startEngine(engine, {
            logDir: path.join(options.outDir, "logs"),
            logFileName,
            readyTimeoutMs: options.readyTimeoutMs,
            portFreeTimeoutMs: options.portFreeTimeoutMs,
          });
          spawnToReadyMs = running.readyMs;

          const result = await requestRender(running.baseUrl, card, n, options.requestTimeoutMs);
          wallMs = result.wallMs;
          status = result.status;
          cold = result.cold;
          timing = result.timing;
          pngBytes = result.pngBytes;
          error = result.error;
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
          spawnToReadyMs,
          wallMs,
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
              `ready ${spawnToReadyMs!.toFixed(1)} ms, first render ${wallMs!.toFixed(1)} ms, ` +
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
    samples,
  };
  const reportPath = path.join(options.outDir, "cold.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`cold finished: ${samples.length} samples, report ${reportPath}`);
}
