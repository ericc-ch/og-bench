// Reads the raw outputs and writes summary.json + summary.md.
//
// Percentiles are nearest-rank, stated exactly:
//   rank = ceil(percentile / 100 * n), clamped to 1..n, 1-based, over ascending
//   values. p50 of 50 values is rank 25; p95 of 50 values is rank 48.
// Latency statistics are computed over successful samples only (error === null);
// error samples are counted, never averaged in.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CARD_NAMES, type CardName } from "../../cards/index.ts";
import type {
  ColdReport,
  ColdSample,
  RenderTiming,
  SizeEngine,
  SizeFile,
  SizeReport,
  WarmSample,
} from "./types.ts";

const PERCENTILE_DEFINITION =
  "For n ascending values, rank = ceil(percentile / 100 * n), clamped to 1..n; " +
  "the value at that 1-based rank is reported. Latency statistics use successful samples only.";

export interface SummarizeOptions {
  readonly dir: string;
}

export interface SeriesStats {
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly mean: number | null;
}

export interface ErrorTally {
  readonly message: string;
  readonly count: number;
}

export interface WarmGroupSummary {
  readonly engine: string;
  /** null means the row pools every card for that engine. */
  readonly card: string | null;
  readonly samples: number;
  readonly errors: number;
  readonly errorTallies: readonly ErrorTally[];
  readonly wallMs: SeriesStats;
  readonly renderMs: SeriesStats;
}

export interface ColdGroupSummary {
  readonly engine: string;
  readonly card: string | null;
  readonly samples: number;
  readonly errors: number;
  readonly errorTallies: readonly ErrorTally[];
  readonly spawnToReadyMs: SeriesStats;
  readonly firstRenderWallMs: SeriesStats;
  readonly setupMs: SeriesStats;
}

export interface Summary {
  readonly generatedAt: string;
  readonly sourceDir: string;
  readonly percentile: {
    readonly method: "nearest-rank";
    readonly definition: string;
  };
  readonly warm: {
    readonly sampleCount: number;
    readonly errorCount: number;
    readonly groups: readonly WarmGroupSummary[];
  } | null;
  readonly cold: {
    readonly groups: readonly ColdGroupSummary[];
  } | null;
  readonly size: {
    readonly engines: readonly SizeEngine[];
  } | null;
}

export function runSummarize(options: SummarizeOptions): void {
  const dir = path.resolve(process.cwd(), options.dir);
  const samplesPath = path.join(dir, "samples.jsonl");
  const coldPath = path.join(dir, "cold.json");
  const sizePath = path.join(dir, "size.json");

  const hasSamples = existsSync(samplesPath);
  const hasCold = existsSync(coldPath);
  const hasSize = existsSync(sizePath);
  if (!hasSamples && !hasCold && !hasSize) {
    throw new Error(
      `nothing to summarize in ${dir}: expected samples.jsonl, cold.json or size.json`,
    );
  }

  const warmSamples = hasSamples ? parseWarmSamplesFile(samplesPath) : null;
  const coldReport = hasCold ? parseColdReportFile(coldPath) : null;
  const sizeReport = hasSize ? parseSizeReportFile(sizePath) : null;

  const summary: Summary = {
    generatedAt: new Date().toISOString(),
    sourceDir: dir,
    percentile: { method: "nearest-rank", definition: PERCENTILE_DEFINITION },
    warm:
      warmSamples === null
        ? null
        : {
            sampleCount: warmSamples.length,
            errorCount: warmSamples.filter((sample) => sample.error !== null).length,
            groups: summarizeWarm(warmSamples),
          },
    cold: coldReport === null ? null : { groups: summarizeCold(coldReport) },
    size: sizeReport === null ? null : { engines: sizeReport.engines },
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
    return { count: 0, p50: null, p95: null, mean: null };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    count: values.length,
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
    mean: sum / values.length,
  };
}

function summarizeWarm(samples: readonly WarmSample[]): readonly WarmGroupSummary[] {
  const engineOrder = firstAppearanceOrder(samples.map((sample) => sample.engine));
  const byPair = new Map<string, WarmSample[]>();
  const byEngine = new Map<string, WarmSample[]>();
  for (const sample of samples) {
    const pairKey = `${sample.engine}\u0000${sample.card}`;
    pushInto(byPair, pairKey, sample);
    pushInto(byEngine, sample.engine, sample);
  }

  const pairGroups = [...byPair.values()]
    .map((group) => warmGroup(group[0]!.engine, group[0]!.card, group))
    .sort(
      (left, right) =>
        compareNumbers(engineOrder.get(left.engine)!, engineOrder.get(right.engine)!) ||
        compareCards(left.card!, right.card!),
    );
  const engineGroups = [...byEngine.values()]
    .map((group) => warmGroup(group[0]!.engine, null, group))
    .sort((left, right) => compareNumbers(engineOrder.get(left.engine)!, engineOrder.get(right.engine)!));

  return [...pairGroups, ...engineGroups];
}

function warmGroup(
  engine: string,
  card: string | null,
  samples: readonly WarmSample[],
): WarmGroupSummary {
  const successful = samples.filter((sample) => sample.error === null);
  return {
    engine,
    card,
    samples: samples.length,
    errors: samples.length - successful.length,
    errorTallies: tallyErrors(samples),
    wallMs: seriesStats(successful.map((sample) => sample.wallMs)),
    renderMs: seriesStats(
      successful
        .map((sample) => sample.timing)
        .filter((timing): timing is RenderTiming => timing !== null)
        .map((timing) => timing.renderMs),
    ),
  };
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

  return [...pairGroups, ...engineGroups];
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
    spawnToReadyMs: seriesStats(nonNull(successful.map((sample) => sample.spawnToReadyMs))),
    firstRenderWallMs: seriesStats(nonNull(successful.map((sample) => sample.wallMs))),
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
  renderSizeSection(summary, lines);

  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- Latency statistics ignore error samples; the error count column keeps them visible.",
  );
  lines.push(
    '- `card = all` rows pool every card for that engine, so they are not averages of averages.',
  );
  lines.push(
    "- Wall time is client `performance.now()` around fetch including the body read. `renderMs`, `setupMs` and `encodeMs` come from `x-og-timing`.",
  );
  lines.push("");
  return lines.join("\n");
}

function renderWarmSection(summary: Summary, lines: string[]): void {
  lines.push("## Warm latency (ms)");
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
      [
        "engine",
        "card",
        "n",
        "errors",
        "wall p50",
        "wall p95",
        "wall mean",
        "render p50",
        "render p95",
        "render mean",
      ],
      summary.warm.groups.map((group) => [
        group.engine,
        group.card ?? "all",
        String(group.samples),
        String(group.errors),
        formatNumber(group.wallMs.p50),
        formatNumber(group.wallMs.p95),
        formatNumber(group.wallMs.mean),
        formatNumber(group.renderMs.p50),
        formatNumber(group.renderMs.p95),
        formatNumber(group.renderMs.mean),
      ]),
    ),
  );
  lines.push("");

  const errorGroups = summary.warm.groups.filter(
    (group) => group.errors > 0 && group.card !== null,
  );
  if (errorGroups.length > 0) {
    lines.push("### Warm errors");
    lines.push("");
    for (const group of errorGroups) {
      const messages = group.errorTallies
        .map((tally) => `${tally.count}x ${mdCell(tally.message)}`)
        .join("; ");
      lines.push(`- ${group.engine}/${group.card ?? "all"}: ${messages}`);
    }
    lines.push("");
  }
}

function renderColdSection(summary: Summary, lines: string[]): void {
  lines.push("## Cold start (ms)");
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

  lines.push(
    "| engine | card | n | errors | ready p50 | ready mean | first render p50 | first render mean | setup p50 | setup mean |",
  );
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const group of summary.cold.groups) {
    lines.push(
      `| ${mdCell(group.engine)} | ${mdCell(group.card ?? "all")} | ${group.samples} | ${group.errors} | ` +
        `${formatNumber(group.spawnToReadyMs.p50)} | ${formatNumber(group.spawnToReadyMs.mean)} | ` +
        `${formatNumber(group.firstRenderWallMs.p50)} | ${formatNumber(group.firstRenderWallMs.mean)} | ` +
        `${formatNumber(group.setupMs.p50)} | ${formatNumber(group.setupMs.mean)} |`,
    );
  }
  lines.push("");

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
      lines.push(`- ${group.engine}/${group.card ?? "all"}: ${messages}`);
    }
    lines.push("");
  }
}

function renderSizeSection(summary: Summary, lines: string[]): void {
  lines.push("## Bundle size");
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

  lines.push("| engine | status | files | raw bytes | gzip bytes | gzip/raw | reason |");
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
    cards: arrayField(record, "cards", filePath).map((value, index) => {
      if (typeof value !== "string") {
        throw new Error(`${filePath}.cards[${index}]: expected a string`);
      }
      return value;
    }),
    engines: arrayField(record, "engines", filePath).map((value, index) => {
      if (typeof value !== "string") {
        throw new Error(`${filePath}.engines[${index}]: expected a string`);
      }
      return value;
    }),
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
    spawnToReadyMs: nullableNumberField(record, "spawnToReadyMs", where, 0),
    wallMs: nullableNumberField(record, "wallMs", where, 0),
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

function timingField(record: Record<string, unknown>, where: string): RenderTiming | null {
  const value = record.timing;
  if (value === null) {
    return null;
  }
  const timing = asRecord(value, `${where}.timing`);
  return {
    setupMs: numberField(timing, "setupMs", `${where}.timing`, 0),
    renderMs: numberField(timing, "renderMs", `${where}.timing`, 0),
    encodeMs: nullableNumberField(timing, "encodeMs", `${where}.timing`, 0),
  };
}

function parseJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${filePath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function asRecord(value: unknown, where: string): Record<string, unknown> {  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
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
