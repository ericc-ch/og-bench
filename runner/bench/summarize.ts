// Reads the raw outputs and writes summary.json + summary.md.
//
// Percentiles are nearest-rank, stated exactly:
//   rank = ceil(percentile / 100 * n), clamped to 1..n, 1-based, over ascending
//   values. p50 of 50 values is rank 25; p90 is rank 45; p95 is rank 48; p99 is rank 50.
// Latency statistics are computed over successful samples only (error === null);
// error samples are counted, never averaged in.
//
// The warm headline is client wall time per card. There is deliberately no
// pooled `card = all` row: one slow card would dominate it and read as an
// engine-wide number. The renderMs/setupMs table is diagnostic only.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CARD_NAMES, type CardName } from "../../cards/index.ts";
import type {
  ColdReport,
  ColdSample,
  EngineInfo,
  EnvironmentInfo,
  FidelityCardReport,
  FidelityReport,
  PixelSize,
  RenderTiming,
  SizeEngine,
  SizeFile,
  SizeReport,
  WarmSample,
} from "./types.ts";

const PERCENTILE_DEFINITION =
  "For n ascending values, rank = ceil(percentile / 100 * n), clamped to 1..n; " +
  "the value at that 1-based rank is reported. Latency statistics use successful samples only.";

const CLOUDFLARE_LIMIT_NOTE =
  "Cloudflare's worker limit is 64 MiB (67,108,864 bytes) uncompressed; compressed size has no limit.";

export interface SummarizeOptions {
  readonly dir: string;
}

export interface SeriesStats {
  readonly count: number;
  readonly p50: number | null;
  readonly p90: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

export interface ErrorTally {
  readonly message: string;
  readonly count: number;
}

export interface WarmGroupSummary {
  readonly engine: string;
  readonly card: string;
  readonly samples: number;
  readonly errors: number;
  readonly errorTallies: readonly ErrorTally[];
  readonly wallMs: SeriesStats;
  /** Diagnostic: x-og-timing.setupMs. */
  readonly setupMs: SeriesStats;
  /** Diagnostic: x-og-timing.renderMs. */
  readonly renderMs: SeriesStats;
  readonly pngBytes: SeriesStats;
}

export interface CardRelativeP50 {
  readonly card: string;
  readonly engineP50: number;
  readonly chromiumP50: number;
  readonly ratio: number;
}

export interface EngineRelativeP50 {
  readonly engine: string;
  readonly cards: readonly CardRelativeP50[];
  /** Geometric mean of the per-card p50 ratios; null when no card compares. */
  readonly geometricMeanRatio: number | null;
}

export interface ColdGroupSummary {
  readonly engine: string;
  /** null means the row aggregates every card for that engine. */
  readonly card: string | null;
  readonly samples: number;
  readonly errors: number;
  readonly errorTallies: readonly ErrorTally[];
  readonly spawnToListenMs: SeriesStats;
  readonly firstRenderWallMs: SeriesStats;
  readonly spawnToPngMs: SeriesStats;
  readonly setupMs: SeriesStats;
}

export interface FidelityCardRow {
  readonly card: string;
  readonly mismatchedPixels: number | null;
  readonly mismatchRatio: number | null;
  readonly ssim: number | null;
  readonly error: string | null;
}

export interface FidelityEngineSummary {
  readonly engine: string;
  readonly cards: readonly FidelityCardRow[];
}

export interface Summary {
  readonly generatedAt: string;
  readonly sourceDir: string;
  readonly percentile: {
    readonly method: "nearest-rank";
    readonly definition: string;
  };
  /** null when no report carried environment metadata. */
  readonly environment: EnvironmentInfo | null;
  /** Empty when no report recorded engine /info answers. */
  readonly infos: readonly EngineInfo[];
  readonly warm: {
    readonly sampleCount: number;
    readonly errorCount: number;
    readonly groups: readonly WarmGroupSummary[];
    readonly relativeP50: readonly EngineRelativeP50[];
  } | null;
  readonly cold: {
    readonly groups: readonly ColdGroupSummary[];
  } | null;
  readonly size: {
    readonly engines: readonly SizeEngine[];
  } | null;
  readonly fidelity: {
    readonly engines: readonly FidelityEngineSummary[];
  } | null;
}

export function runSummarize(options: SummarizeOptions): void {
  const dir = path.resolve(process.cwd(), options.dir);
  const samplesPath = path.join(dir, "samples.jsonl");
  const coldPath = path.join(dir, "cold.json");
  const sizePath = path.join(dir, "size.json");
  const runPath = path.join(dir, "run.json");
  const fidelityDir = path.join(dir, "fidelity");

  const hasSamples = existsSync(samplesPath);
  const hasCold = existsSync(coldPath);
  const hasSize = existsSync(sizePath);
  const fidelityEngines = readFidelityDir(fidelityDir);
  if (!hasSamples && !hasCold && !hasSize && fidelityEngines.length === 0) {
    throw new Error(
      `nothing to summarize in ${dir}: expected samples.jsonl, cold.json, size.json or fidelity/<engine>/fidelity.json`,
    );
  }

  const warmSamples = hasSamples ? parseWarmSamplesFile(samplesPath) : null;
  const coldReport = hasCold ? parseColdReportFile(coldPath) : null;
  const sizeReport = hasSize ? parseSizeReportFile(sizePath) : null;
  const runMetadata = existsSync(runPath) ? parseRunMetadataFile(runPath) : null;

  const environment =
    runMetadata?.environment ?? coldReport?.environment ?? sizeReport?.environment ?? null;
  const infos =
    runMetadata !== null && runMetadata.infos.length > 0
      ? runMetadata.infos
      : coldReport !== null && coldReport.infos.length > 0
        ? coldReport.infos
        : (sizeReport?.engines.flatMap((engine) => (engine.info === null ? [] : [engine.info])) ?? []);

  const warmGroups = warmSamples === null ? null : summarizeWarm(warmSamples);

  const summary: Summary = {
    generatedAt: new Date().toISOString(),
    sourceDir: dir,
    percentile: { method: "nearest-rank", definition: PERCENTILE_DEFINITION },
    environment,
    infos,
    warm:
      warmSamples === null || warmGroups === null
        ? null
        : {
            sampleCount: warmSamples.length,
            errorCount: warmSamples.filter((sample) => sample.error !== null).length,
            groups: warmGroups,
            relativeP50: relativeP50(warmGroups),
          },
    cold: coldReport === null ? null : { groups: summarizeCold(coldReport) },
    size: sizeReport === null ? null : { engines: sizeReport.engines },
    fidelity: fidelityEngines.length === 0 ? null : { engines: fidelityEngines },
  };

  writeFileSync(path.join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(path.join(dir, "summary.md"), renderMarkdown(summary));
  console.log(`summary written: ${path.join(dir, "summary.json")} and ${path.join(dir, "summary.md")}`);
}

export function nearestRank(sortedAscending: readonly number[], percentile: number): number | null {
  if (sortedAscending.length === 0) {
    return null;
  }
  const rank = Math.min(
    sortedAscending.length,
    Math.max(1, Math.ceil((percentile / 100) * sortedAscending.length)),
  );
  return sortedAscending[rank - 1] ?? null;
}

export function seriesStats(values: readonly number[]): SeriesStats {
  if (values.length === 0) {
    return { count: 0, p50: null, p90: null, p95: null, p99: null, min: null, max: null, mean: null };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    count: values.length,
    p50: nearestRank(sorted, 50),
    p90: nearestRank(sorted, 90),
    p95: nearestRank(sorted, 95),
    p99: nearestRank(sorted, 99),
    min: sorted[0] ?? null,
    max: sorted[sorted.length - 1] ?? null,
    mean: sum / values.length,
  };
}

function summarizeWarm(samples: readonly WarmSample[]): readonly WarmGroupSummary[] {
  const engineOrder = firstAppearanceOrder(samples.map((sample) => sample.engine));
  const byPair = new Map<string, WarmSample[]>();
  for (const sample of samples) {
    pushInto(byPair, `${sample.engine}\u0000${sample.card}`, sample);
  }

  return [...byPair.values()]
    .map((group) => warmGroup(group[0]!.engine, group[0]!.card, group))
    .sort(
      (left, right) =>
        compareNumbers(engineOrder.get(left.engine)!, engineOrder.get(right.engine)!) ||
        compareCards(left.card, right.card),
    );
}

function warmGroup(
  engine: string,
  card: string,
  samples: readonly WarmSample[],
): WarmGroupSummary {
  const successful = samples.filter((sample) => sample.error === null);
  const timings = successful
    .map((sample) => sample.timing)
    .filter((timing): timing is RenderTiming => timing !== null);
  const pngBytes = successful
    .map((sample) => sample.pngBytes)
    .filter((bytes): bytes is number => bytes !== null);
  return {
    engine,
    card,
    samples: samples.length,
    errors: samples.length - successful.length,
    errorTallies: tallyErrors(samples),
    wallMs: seriesStats(successful.map((sample) => sample.wallMs)),
    setupMs: seriesStats(timings.map((timing) => timing.setupMs)),
    renderMs: seriesStats(timings.map((timing) => timing.renderMs)),
    pngBytes: seriesStats(pngBytes),
  };
}

function relativeP50(warm: readonly WarmGroupSummary[]): readonly EngineRelativeP50[] {
  const chromium = warm.filter((group) => group.engine === "chromium");
  if (chromium.length === 0) {
    return [];
  }
  const chromiumP50ByCard = new Map<string, number>();
  for (const group of chromium) {
    const p50 = group.wallMs.p50;
    if (p50 !== null && p50 > 0) {
      chromiumP50ByCard.set(group.card, p50);
    }
  }

  const engineOrder = firstAppearanceOrder(warm.map((group) => group.engine));
  const byEngine = new Map<string, WarmGroupSummary[]>();
  for (const group of warm) {
    pushInto(byEngine, group.engine, group);
  }

  return [...byEngine.entries()]
    .sort(([left], [right]) => compareNumbers(engineOrder.get(left)!, engineOrder.get(right)!))
    .map(([engine, groups]) => {
      const cards: CardRelativeP50[] = [];
      for (const group of groups.sort((left, right) => compareCards(left.card, right.card))) {
        const chromiumP50 = chromiumP50ByCard.get(group.card);
        const engineP50 = group.wallMs.p50;
        if (chromiumP50 === undefined || engineP50 === null) {
          continue;
        }
        cards.push({
          card: group.card,
          engineP50,
          chromiumP50,
          ratio: engineP50 / chromiumP50,
        });
      }
      return { engine, cards, geometricMeanRatio: geometricMean(cards.map((card) => card.ratio)) };
    });
}

function geometricMean(values: readonly number[]): number | null {
  if (values.length === 0 || values.some((value) => value <= 0)) {
    return null;
  }
  const logSum = values.reduce((total, value) => total + Math.log(value), 0);
  return Math.exp(logSum / values.length);
}

function summarizeCold(report: ColdReport): readonly ColdGroupSummary[] {
  const engineOrder = firstAppearanceOrder([
    ...report.engines,
    ...report.samples.map((sample) => sample.engine),
  ]);
  const byPair = new Map<string, ColdSample[]>();
  const byEngine = new Map<string, ColdSample[]>();
  for (const sample of report.samples) {
    pushInto(byPair, `${sample.engine}\u0000${sample.card}`, sample);
    pushInto(byEngine, sample.engine, sample);
  }

  const pairGroups = [...byPair.values()]
    .map((group) => coldGroup(group[0]!.engine, group[0]!.card, group))
    .sort(
      (left, right) =>
        compareNumbers(engineOrder.get(left.engine)!, engineOrder.get(right.engine)!) ||
        compareCards(left.card!, right.card!),
    );
  const engineGroups = [...byEngine.values()]
    .map((group) => coldGroup(group[0]!.engine, null, group))
    .sort((left, right) => compareNumbers(engineOrder.get(left.engine)!, engineOrder.get(right.engine)!));

  return [...engineGroups, ...pairGroups];
}

function coldGroup(
  engine: string,
  card: string | null,
  samples: readonly ColdSample[],
): ColdGroupSummary {
  const successful = samples.filter((sample) => sample.error === null);
  return {
    engine,
    card,
    samples: samples.length,
    errors: samples.length - successful.length,
    errorTallies: tallyErrors(samples),
    spawnToListenMs: seriesStats(nonNull(successful.map((sample) => sample.spawnToListenMs))),
    firstRenderWallMs: seriesStats(nonNull(successful.map((sample) => sample.firstRenderWallMs))),
    spawnToPngMs: seriesStats(nonNull(successful.map((sample) => sample.spawnToPngMs))),
    setupMs: seriesStats(
      nonNull(
        successful
          .map((sample) => sample.timing)
          .filter((timing): timing is RenderTiming => timing !== null)
          .map((timing) => timing.setupMs),
      ),
    ),
  };
}

function tallyErrors(
  samples: readonly Pick<WarmSample, "error">[] | readonly Pick<ColdSample, "error">[],
): readonly ErrorTally[] {
  const counts = new Map<string, number>();
  for (const sample of samples) {
    if (sample.error !== null) {
      counts.set(sample.error, (counts.get(sample.error) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([message, count]) => ({ message, count }))
    .sort((left, right) => right.count - left.count || left.message.localeCompare(right.message));
}

function firstAppearanceOrder(values: readonly string[]): ReadonlyMap<string, number> {
  const order = new Map<string, number>();
  for (const value of values) {
    if (!order.has(value)) {
      order.set(value, order.size);
    }
  }
  return order;
}

function compareCards(left: string, right: string): number {
  return cardRank(left) - cardRank(right) || left.localeCompare(right);
}

function cardRank(card: string): number {
  const index = CARD_NAMES.indexOf(card as CardName);
  return index === -1 ? CARD_NAMES.length : index;
}

function compareNumbers(left: number, right: number): number {
  return left - right;
}

function nonNull(values: readonly (number | null)[]): readonly number[] {
  return values.filter((value): value is number => value !== null);
}

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [value]);
  } else {
    existing.push(value);
  }
}

function renderMarkdown(summary: Summary): string {
  const lines: string[] = [];
  lines.push("# og-bench summary");
  lines.push("");
  lines.push(`- Generated: ${summary.generatedAt}`);
  lines.push(`- Source: \`${summary.sourceDir}\``);
  lines.push(`- Percentiles: nearest-rank; \`rank = ceil(percentile / 100 * n)\`, clamped to \`1..n\`, over ascending values.`);
  if (summary.warm !== null) {
    lines.push(
      `- Warm: ${summary.warm.sampleCount} samples, ${summary.warm.errorCount} error samples`,
    );
  }
  lines.push("");

  renderWarmSection(summary, lines);
  renderColdSection(summary, lines);
  renderFidelitySection(summary, lines);
  renderSizeSection(summary, lines);
  renderEnvironmentSection(summary, lines);

  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- Warm headline is client wall time: from sending the request to reading the last PNG body byte. `renderMs` and `setupMs` are engine diagnostics from `x-og-timing`, not the headline.",
  );
  lines.push(
    "- The warm tables have no pooled `card = all` row: one slow card would dominate a pool and misread as an engine-wide number.",
  );
  lines.push(
    "- Relative p50 is the geometric mean across cards of (engine wall p50 / chromium wall p50) over cards where both engines succeeded.",
  );
  lines.push(
    "- Latency statistics ignore error samples; the error count columns keep them visible.",
  );
  lines.push(
    "- workerd quantizes `performance.now()` to 1 ms, so `renderMs` and `setupMs` from workerd engines are integer milliseconds.",
  );
  lines.push(
    "- Cold readiness is a TCP connect, never `/info`; the headline cold metric is spawn to the first PNG. Local workerd is not a Cloudflare edge cold start.",
  );
  lines.push(
    "- Fidelity counts anti-aliased pixels (pixelmatch `includeAA: true`); SSIM is ssim.js 5.0.1 mean SSIM over the RGBA frames.",
  );
  lines.push(
    `- Bundle size headline is raw bytes. ${CLOUDFLARE_LIMIT_NOTE}`,
  );
  lines.push("");
  return lines.join("\n");
}

function renderWarmSection(summary: Summary, lines: string[]): void {
  lines.push("## Warm wall time (headline, ms)");
  lines.push("");
  lines.push("Client end-to-end time: request sent to the last PNG byte read.");
  lines.push("");
  if (summary.warm === null) {
    lines.push("Not run: no `samples.jsonl`.");
    lines.push("");
    return;
  }
  if (summary.warm.groups.length === 0) {
    lines.push("`samples.jsonl` contains no samples.");
    lines.push("");
    return;
  }

  lines.push("### Per engine and card");
  lines.push("");
  lines.push(
    table(
      ["engine", "card", "n", "errors", "p50", "p90", "p95", "p99", "min", "max"],
      summary.warm.groups.map((group) => [
        group.engine,
        group.card,
        String(group.samples),
        String(group.errors),
        formatNumber(group.wallMs.p50),
        formatNumber(group.wallMs.p90),
        formatNumber(group.wallMs.p95),
        formatNumber(group.wallMs.p99),
        formatNumber(group.wallMs.min),
        formatNumber(group.wallMs.max),
      ]),
    ),
  );
  lines.push("");

  lines.push("### Relative to chromium (wall p50 ratio)");
  lines.push("");
  if (summary.warm.relativeP50.length === 0) {
    lines.push("Chromium is not in this run, so no relative p50 is reported.");
  } else {
    lines.push(
      table(
        ["engine", "cards compared", "geometric mean ratio"],
        summary.warm.relativeP50.map((row) => [
          row.engine,
          String(row.cards.length),
          formatRatio(row.geometricMeanRatio),
        ]),
      ),
    );
  }
  lines.push("");

  lines.push("### Engine-reported timing (diagnostic, ms)");
  lines.push("");
  lines.push("`x-og-timing`: `setupMs` is one-time initialization charged to this request, `renderMs` is per-request work. workerd reports integer milliseconds.");
  lines.push("");
  lines.push(
    table(
      ["engine", "card", "setup p50", "render p50", "render p95"],
      summary.warm.groups.map((group) => [
        group.engine,
        group.card,
        formatNumber(group.setupMs.p50),
        formatNumber(group.renderMs.p50),
        formatNumber(group.renderMs.p95),
      ]),
    ),
  );
  lines.push("");

  lines.push("### PNG output bytes");
  lines.push("");
  lines.push(
    table(
      ["engine", "card", "n", "p50 bytes"],
      summary.warm.groups.map((group) => [
        group.engine,
        group.card,
        String(group.pngBytes.count),
        formatBytes(group.pngBytes.p50),
      ]),
    ),
  );
  lines.push("");

  const errorGroups = summary.warm.groups.filter((group) => group.errors > 0);
  if (errorGroups.length > 0) {
    lines.push("### Warm errors");
    lines.push("");
    for (const group of errorGroups) {
      const messages = group.errorTallies
        .map((tally) => `${tally.count}x ${mdCell(tally.message)}`)
        .join("; ");
      lines.push(`- ${group.engine}/${group.card}: ${messages}`);
    }
    lines.push("");
  }
}

function renderColdSection(summary: Summary, lines: string[]): void {
  lines.push("## Cold start (ms)");
  lines.push("");
  lines.push(
    "Headline: spawn to the first PNG. Readiness is a TCP connect to the engine port, so the first request the worker sees is `/render`; spawn-to-listen and first render are diagnostic. Local workerd is not a Cloudflare edge cold start.",
  );
  lines.push("");
  if (summary.cold === null) {
    lines.push("Not run: no `cold.json`.");
    lines.push("");
    return;
  }
  if (summary.cold.groups.length === 0) {
    lines.push("`cold.json` contains no samples.");
    lines.push("");
    return;
  }

  const engineGroups = summary.cold.groups.filter((group) => group.card === null);
  const cardGroups = summary.cold.groups.filter((group) => group.card !== null);

  lines.push("### Per engine");
  lines.push("");
  lines.push(
    table(
      ["engine", "n", "errors", "spawn to PNG p50", "spawn to PNG p95", "first render p50", "first render p95", "first render min", "first render max", "spawn-to-listen p50", "setup p50"],
      engineGroups.map((group) => [
        group.engine,
        String(group.samples),
        String(group.errors),
        formatNumber(group.spawnToPngMs.p50),
        formatNumber(group.spawnToPngMs.p95),
        formatNumber(group.firstRenderWallMs.p50),
        formatNumber(group.firstRenderWallMs.p95),
        formatNumber(group.firstRenderWallMs.min),
        formatNumber(group.firstRenderWallMs.max),
        formatNumber(group.spawnToListenMs.p50),
        formatNumber(group.setupMs.p50),
      ]),
    ),
  );
  lines.push("");

  if (cardGroups.length > 0) {
    lines.push("### Per engine and card");
    lines.push("");
    lines.push(
      table(
        ["engine", "card", "n", "errors", "spawn to PNG p50", "spawn to PNG p95", "first render p50", "first render p95", "spawn-to-listen p50", "setup p50"],
        cardGroups.map((group) => [
          group.engine,
          group.card!,
          String(group.samples),
          String(group.errors),
          formatNumber(group.spawnToPngMs.p50),
          formatNumber(group.spawnToPngMs.p95),
          formatNumber(group.firstRenderWallMs.p50),
          formatNumber(group.firstRenderWallMs.p95),
          formatNumber(group.spawnToListenMs.p50),
          formatNumber(group.setupMs.p50),
        ]),
      ),
    );
    lines.push("");
  }

  const errorGroups = summary.cold.groups.filter(
    (group) => group.errors > 0 && group.card !== null,
  );
  if (errorGroups.length > 0) {
    lines.push("### Cold errors");
    lines.push("");
    for (const group of errorGroups) {
      const messages = group.errorTallies
        .map((tally) => `${tally.count}x ${mdCell(tally.message)}`)
        .join("; ");
      lines.push(`- ${group.engine}/${group.card}: ${messages}`);
    }
    lines.push("");
  }
}

function renderFidelitySection(summary: Summary, lines: string[]): void {
  lines.push("## Fidelity vs chromium");
  lines.push("");
  if (summary.fidelity === null) {
    lines.push("Not run: no `fidelity/<engine>/fidelity.json`.");
    lines.push("");
    return;
  }

  for (const engine of summary.fidelity.engines) {
    if (engine.cards.length === 0) {
      continue;
    }
    lines.push(`### ${engine.engine}`);
    lines.push("");
    lines.push(
      table(
        ["card", "mismatch %", "ssim"],
        engine.cards.map((row) => [
          row.card,
          row.mismatchRatio === null ? "n/a" : `${(row.mismatchRatio * 100).toFixed(4)}%`,
          row.ssim === null ? "n/a" : row.ssim.toFixed(4),
        ]),
      ),
    );
    lines.push("");
    const errors = engine.cards.filter((row) => row.error !== null);
    if (errors.length > 0) {
      lines.push("Errors:");
      lines.push("");
      for (const row of errors) {
        lines.push(`- ${row.card}: ${mdCell(row.error!)}`);
      }
      lines.push("");
    }
  }
}

function renderSizeSection(summary: Summary, lines: string[]): void {
  lines.push("## Bundle size");
  lines.push("");
  lines.push(`Raw bytes are the headline. ${CLOUDFLARE_LIMIT_NOTE}`);
  lines.push("");
  if (summary.size === null) {
    lines.push("Not run: no `size.json`.");
    lines.push("");
    return;
  }
  if (summary.size.engines.length === 0) {
    lines.push("`size.json` contains no engines.");
    lines.push("");
    return;
  }

  lines.push("| engine | status | files | raw bytes | gzip bytes (secondary) | gzip/raw | reason |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- |");
  for (const engine of summary.size.engines) {
    const ratio =
      engine.totalRawBytes === 0
        ? "n/a"
        : `${((engine.totalGzipBytes / engine.totalRawBytes) * 100).toFixed(1)}%`;
    lines.push(
      `| ${mdCell(engine.engine)} | ${engine.status} | ${engine.files.length} | ` +
        `${engine.totalRawBytes} | ${engine.totalGzipBytes} | ${ratio} | ` +
        `${engine.reason === null ? "" : mdCell(engine.reason)} |`,
    );
  }
  lines.push("");

  const fileRows = summary.size.engines.flatMap((engine) =>
    engine.files.map((file) => [
      engine.engine,
      file.path,
      String(file.rawBytes),
      String(file.gzipBytes),
    ]),
  );
  if (fileRows.length > 0) {
    lines.push("### Files");
    lines.push("");
    lines.push(table(["engine", "file", "raw bytes", "gzip bytes"], fileRows));
    lines.push("");
  }
}

function renderEnvironmentSection(summary: Summary, lines: string[]): void {
  lines.push("## Environment");
  lines.push("");
  if (summary.environment === null) {
    lines.push("Not recorded: no `run.json`, `cold.json` or `size.json` with environment metadata.");
  } else {
    const environment = summary.environment;
    const host = environment.host;
    const cpuModel = host.cpuModel === null ? "unknown CPU" : host.cpuModel;
    lines.push(`- Host: ${cpuModel}, ${host.cpuCount} CPUs, ${formatGiB(host.totalMemoryBytes)} RAM, ${host.platform} ${host.osRelease}`);
    lines.push(`- Bun: ${environment.bunVersion}`);
    lines.push(`- Node (as reported by Bun): ${environment.nodeVersion ?? "not reported"}`);
    lines.push(
      `- Wrangler: ${environment.wrangler.version ?? `not probed (${environment.wrangler.error ?? "no reason recorded"})`}`,
    );
  }

  if (summary.infos.length === 0) {
    lines.push("- Engine /info: not recorded.");
  } else {
    lines.push(
      `- Engine /info: ${summary.infos.map((info) => `${info.engine} ${info.version}`).join(", ")}`,
    );
  }
  lines.push("- Hostname and user name are deliberately not recorded.");
  lines.push("");
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines: string[] = [];
  lines.push(`| ${headers.map(mdCell).join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
  for (const row of rows) {
    lines.push(`| ${row.map(mdCell).join(" | ")} |`);
  }
  return lines.join("\n");
}

function formatNumber(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function formatBytes(value: number | null): string {
  return value === null ? "n/a" : String(Math.round(value));
}

function formatRatio(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3);
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function mdCell(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("\n", " ");
}

function parseWarmSamplesFile(filePath: string): readonly WarmSample[] {
  const text = readFileSync(filePath, "utf8");
  const samples: WarmSample[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) {
      continue;
    }
    const where = `${filePath}:${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`${where}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    samples.push(parseWarmSample(parsed, where));
  }
  return samples;
}

function parseWarmSample(value: unknown, where: string): WarmSample {
  const record = asRecord(value, where);
  return {
    engine: stringField(record, "engine", where),
    card: stringField(record, "card", where),
    round: integerField(record, "round", where, 0),
    n: integerField(record, "n", where, 1),
    wallMs: numberField(record, "wallMs", where, 0),
    status: integerField(record, "status", where, 0),
    cold: nullableBooleanField(record, "cold", where),
    timing: timingField(record, where),
    pngBytes: nullableIntegerField(record, "pngBytes", where, 0),
    error: nullableStringField(record, "error", where),
    at: stringField(record, "at", where),
  };
}

interface RunMetadata {
  readonly environment: EnvironmentInfo | null;
  readonly infos: readonly EngineInfo[];
}

function parseRunMetadataFile(filePath: string): RunMetadata {
  const parsed: unknown = parseJsonFile(filePath);
  const record = asRecord(parsed, filePath);
  return {
    environment: optionalField(record, "environment")
      ? parseEnvironment(record.environment, `${filePath}.environment`)
      : null,
    infos: optionalField(record, "infos") ? parseEngineInfos(record.infos, `${filePath}.infos`) : [],
  };
}

function parseColdReportFile(filePath: string): ColdReport {
  const parsed: unknown = parseJsonFile(filePath);
  const record = asRecord(parsed, filePath);
  const samplesRaw = arrayField(record, "samples", filePath);
  const samples = samplesRaw.map((value, index) =>
    parseColdSample(value, `${filePath}.samples[${index}]`),
  );
  return {
    command: "cold",
    startedAt: stringField(record, "startedAt", filePath),
    finishedAt: stringField(record, "finishedAt", filePath),
    repeats: integerField(record, "repeats", filePath, 1),
    cards: stringArrayField(record, "cards", filePath),
    engines: stringArrayField(record, "engines", filePath),
    environment: optionalField(record, "environment")
      ? parseEnvironment(record.environment, `${filePath}.environment`)
      : null,
    infos: optionalField(record, "infos") ? parseEngineInfos(record.infos, `${filePath}.infos`) : [],
    samples,
  };
}

function parseColdSample(value: unknown, where: string): ColdSample {
  const record = asRecord(value, where);
  return {
    engine: stringField(record, "engine", where),
    card: stringField(record, "card", where),
    repeat: integerField(record, "repeat", where, 0),
    n: integerField(record, "n", where, 1),
    spawnToListenMs: nullableNumberField(record, "spawnToListenMs", where, 0),
    firstRenderWallMs: nullableNumberField(record, "firstRenderWallMs", where, 0),
    spawnToPngMs: nullableNumberField(record, "spawnToPngMs", where, 0),
    status: nullableIntegerField(record, "status", where, 0),
    cold: nullableBooleanField(record, "cold", where),
    timing: timingField(record, where),
    pngBytes: nullableIntegerField(record, "pngBytes", where, 0),
    error: nullableStringField(record, "error", where),
    at: stringField(record, "at", where),
  };
}

function parseSizeReportFile(filePath: string): SizeReport {
  const parsed: unknown = parseJsonFile(filePath);
  const record = asRecord(parsed, filePath);
  const enginesRaw = arrayField(record, "engines", filePath);
  const engines = enginesRaw.map((value, index) =>
    parseSizeEngine(value, `${filePath}.engines[${index}]`),
  );
  return {
    command: "size",
    generatedAt: stringField(record, "generatedAt", filePath),
    environment: optionalField(record, "environment")
      ? parseEnvironment(record.environment, `${filePath}.environment`)
      : null,
    engines,
  };
}

function parseSizeEngine(value: unknown, where: string): SizeEngine {
  const record = asRecord(value, where);
  const status = stringField(record, "status", where);
  if (status !== "ok" && status !== "skipped" && status !== "error") {
    throw new Error(`${where}.status: expected "ok", "skipped" or "error"`);
  }
  const files = arrayField(record, "files", where).map((entry, index) =>
    parseSizeFile(entry, `${where}.files[${index}]`),
  );
  return {
    engine: stringField(record, "engine", where),
    status,
    reason: nullableStringField(record, "reason", where),
    info: optionalField(record, "info") ? parseNullableEngineInfo(record.info, `${where}.info`) : null,
    files,
    totalRawBytes: integerField(record, "totalRawBytes", where, 0),
    totalGzipBytes: integerField(record, "totalGzipBytes", where, 0),
  };
}

function parseSizeFile(value: unknown, where: string): SizeFile {
  const record = asRecord(value, where);
  return {
    path: stringField(record, "path", where),
    rawBytes: integerField(record, "rawBytes", where, 0),
    gzipBytes: integerField(record, "gzipBytes", where, 0),
  };
}

function parseEnvironment(value: unknown, where: string): EnvironmentInfo {
  const record = asRecord(value, where);
  const host = asRecord(record.host, `${where}.host`);
  const wrangler = asRecord(record.wrangler, `${where}.wrangler`);
  return {
    host: {
      platform: stringField(host, "platform", `${where}.host`),
      osRelease: stringField(host, "osRelease", `${where}.host`),
      cpuModel: nullableStringField(host, "cpuModel", `${where}.host`),
      cpuCount: integerField(host, "cpuCount", `${where}.host`, 1),
      totalMemoryBytes: integerField(host, "totalMemoryBytes", `${where}.host`, 0),
    },
    bunVersion: stringField(record, "bunVersion", where),
    nodeVersion: nullableStringField(record, "nodeVersion", where),
    wrangler: {
      version: nullableStringField(wrangler, "version", `${where}.wrangler`),
      error: nullableStringField(wrangler, "error", `${where}.wrangler`),
    },
  };
}

function parseEngineInfos(value: unknown, where: string): readonly EngineInfo[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where}: expected an array`);
  }
  return value.map((entry, index) => parseEngineInfo(entry, `${where}[${index}]`));
}

function parseNullableEngineInfo(value: unknown, where: string): EngineInfo | null {
  if (value === null) {
    return null;
  }
  return parseEngineInfo(value, where);
}

function parseEngineInfo(value: unknown, where: string): EngineInfo {
  const record = asRecord(value, where);
  return {
    engine: stringField(record, "engine", where),
    version: stringField(record, "version", where),
  };
}

function timingField(record: Record<string, unknown>, where: string): RenderTiming | null {
  const value = record.timing;
  if (value === null || value === undefined) {
    return null;
  }
  const timing = asRecord(value, `${where}.timing`);
  const keys = Object.keys(timing).sort();
  if (keys.length !== 2 || keys[0] !== "renderMs" || keys[1] !== "setupMs") {
    throw new Error(
      `${where}.timing: expected exactly { setupMs, renderMs }, got keys [${keys.join(", ")}]`,
    );
  }
  return {
    setupMs: numberField(timing, "setupMs", `${where}.timing`, 0),
    renderMs: numberField(timing, "renderMs", `${where}.timing`, 0),
  };
}

function readFidelityDir(directory: string): readonly FidelityEngineSummary[] {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    return [];
  }
  const engines: FidelityEngineSummary[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const reportPath = path.join(directory, entry.name, "fidelity.json");
    if (!existsSync(reportPath)) {
      continue;
    }
    engines.push({
      engine: entry.name,
      cards: summarizeFidelity(parseFidelityReportFile(reportPath)),
    });
  }
  return engines;
}

function parseFidelityReportFile(filePath: string): FidelityReport {
  const parsed: unknown = parseJsonFile(filePath);
  const record = asRecord(parsed, filePath);
  const report: Record<string, FidelityCardReport> = {};
  for (const [card, value] of Object.entries(record)) {
    report[card] = parseFidelityCard(value, `${filePath}.${card}`);
  }
  return report;
}

function parseFidelityCard(value: unknown, where: string): FidelityCardReport {
  const record = asRecord(value, where);
  if (optionalField(record, "error")) {
    return {
      error: stringField(record, "error", where),
      referenceSize: optionalField(record, "referenceSize")
        ? parseNullablePixelSize(record.referenceSize, `${where}.referenceSize`)
        : null,
      candidateSize: optionalField(record, "candidateSize")
        ? parseNullablePixelSize(record.candidateSize, `${where}.candidateSize`)
        : null,
    };
  }
  return {
    mismatchedPixels: integerField(record, "mismatchedPixels", where, 0),
    mismatchRatio: numberField(record, "mismatchRatio", where, 0),
    ssim: finiteNumberField(record, "ssim", where),
    width: integerField(record, "width", where, 1),
    height: integerField(record, "height", where, 1),
  };
}

function parseNullablePixelSize(value: unknown, where: string): PixelSize | null {
  if (value === null) {
    return null;
  }
  return parsePixelSize(value, where);
}

function parsePixelSize(value: unknown, where: string): PixelSize {
  const record = asRecord(value, where);
  return {
    width: integerField(record, "width", where, 1),
    height: integerField(record, "height", where, 1),
  };
}

function summarizeFidelity(report: FidelityReport): readonly FidelityCardRow[] {
  return Object.entries(report)
    .map(([card, entry]): FidelityCardRow => {
      if ("error" in entry) {
        return {
          card,
          mismatchedPixels: null,
          mismatchRatio: null,
          ssim: null,
          error: entry.error,
        };
      }
      return {
        card,
        mismatchedPixels: entry.mismatchedPixels,
        mismatchRatio: entry.mismatchRatio,
        ssim: entry.ssim,
        error: null,
      };
    })
    .sort((left, right) => compareCards(left.card, right.card));
}

function parseJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${filePath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

function optionalField(record: Record<string, unknown>, field: string): boolean {
  return record[field] !== undefined;
}

function stringField(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new Error(`${where}.${field}: expected a string`);
  }
  return value;
}

function nullableStringField(
  record: Record<string, unknown>,
  field: string,
  where: string,
): string | null {
  const value = record[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`${where}.${field}: expected a string or null`);
  }
  return value;
}

function nullableBooleanField(
  record: Record<string, unknown>,
  field: string,
  where: string,
): boolean | null {
  const value = record[field];
  if (value === null || typeof value === "boolean") {
    return value;
  }
  throw new Error(`${where}.${field}: expected a boolean or null`);
}

function stringArrayField(
  record: Record<string, unknown>,
  field: string,
  where: string,
): readonly string[] {
  return arrayField(record, field, where).map((value, index) => {
    if (typeof value !== "string") {
      throw new Error(`${where}.${field}[${index}]: expected a string`);
    }
    return value;
  });
}

function numberField(
  record: Record<string, unknown>,
  field: string,
  where: string,
  min: number,
): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`${where}.${field}: expected a number >= ${min}`);
  }
  return value;
}

function finiteNumberField(
  record: Record<string, unknown>,
  field: string,
  where: string,
): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${where}.${field}: expected a finite number`);
  }
  return value;
}

function nullableNumberField(
  record: Record<string, unknown>,
  field: string,
  where: string,
  min: number,
): number | null {
  const value = record[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`${where}.${field}: expected null or a number >= ${min}`);
  }
  return value;
}

function integerField(
  record: Record<string, unknown>,
  field: string,
  where: string,
  min: number,
): number {
  const value = numberField(record, field, where, min);
  if (!Number.isInteger(value)) {
    throw new Error(`${where}.${field}: expected an integer`);
  }
  return value;
}

function nullableIntegerField(
  record: Record<string, unknown>,
  field: string,
  where: string,
  min: number,
): number | null {
  const value = nullableNumberField(record, field, where, min);
  if (value !== null && !Number.isInteger(value)) {
    throw new Error(`${where}.${field}: expected an integer or null`);
  }
  return value;
}

function arrayField(
  record: Record<string, unknown>,
  field: string,
  where: string,
): readonly unknown[] {
  const value = record[field];
  if (!Array.isArray(value)) {
    throw new Error(`${where}.${field}: expected an array`);
  }
  return value;
}
