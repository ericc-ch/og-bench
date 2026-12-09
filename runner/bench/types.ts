// Types shared by the runner commands and the summary writer. Every field is
// serialized to disk, so optional data is modelled as `null` instead of an
// absent key: a reader never has to guess whether a missing field means "not
// measured" or "bug".

/**
 * The `x-og-timing` payload. Both fields are diagnostic, measured inside the
 * engine with `performance.now()`: workerd quantizes that clock to 1 ms, so the
 * values are integer milliseconds there.
 */
export interface RenderTiming {
  readonly setupMs: number;
  readonly renderMs: number;
}

export interface WarmSample {
  readonly engine: string;
  readonly card: string;
  /** Measured round index, 0..runs. */
  readonly round: number;
  /** Unique request id; changes on every request so no engine may cache. */
  readonly n: number;
  /** Client wall time from sending the request to the last PNG body byte read, in milliseconds. */
  readonly wallMs: number;
  /** HTTP status, or 0 when the request never produced a response. */
  readonly status: number;
  readonly cold: boolean | null;
  readonly timing: RenderTiming | null;
  readonly pngBytes: number | null;
  readonly error: string | null;
  readonly at: string;
}

export interface ColdSample {
  readonly engine: string;
  readonly card: string;
  /** Repeat index, 0..repeats-1. Each repeat is a fresh engine process. */
  readonly repeat: number;
  readonly n: number;
  /** Spawn to the first successful TCP connect on the engine port, in milliseconds. */
  readonly spawnToListenMs: number | null;
  /** First /render wall time after TCP listen, from request send to last PNG byte read. */
  readonly firstRenderWallMs: number | null;
  /** Headline cold metric: just before spawn to the first PNG's last byte read. */
  readonly spawnToPngMs: number | null;
  readonly status: number | null;
  readonly cold: boolean | null;
  readonly timing: RenderTiming | null;
  readonly pngBytes: number | null;
  readonly error: string | null;
  readonly at: string;
}

export interface ColdReport {
  readonly command: "cold";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly repeats: number;
  readonly cards: readonly string[];
  readonly engines: readonly string[];
  /** null only for a file written before environment metadata was recorded. */
  readonly environment: EnvironmentInfo | null;
  /** The /info answer of each engine, read after its first render. */
  readonly infos: readonly EngineInfo[];
  readonly samples: readonly ColdSample[];
}

export interface SizeFile {
  readonly path: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface SizeEngine {
  readonly engine: string;
  readonly status: "ok" | "skipped" | "error";
  readonly reason: string | null;
  /**
   * The engine's /info answer when it was read, otherwise null. `size` never
   * starts an engine, so it has nothing to query and records null.
   */
  readonly info: EngineInfo | null;
  readonly files: readonly SizeFile[];
  readonly totalRawBytes: number;
  readonly totalGzipBytes: number;
}

export interface SizeReport {
  readonly command: "size";
  readonly generatedAt: string;
  /** null only for a file written before environment metadata was recorded. */
  readonly environment: EnvironmentInfo | null;
  readonly engines: readonly SizeEngine[];
}

export interface EngineInfo {
  readonly engine: string;
  readonly version: string;
}

/** Host facts that do not identify a user or a machine by name. */
export interface HostInfo {
  readonly platform: string;
  readonly osRelease: string;
  /** `os.cpus()[0].model`; null only when the OS reports no CPUs at all. */
  readonly cpuModel: string | null;
  readonly cpuCount: number;
  readonly totalMemoryBytes: number;
}

/** A tool version probe that can fail; the failure is recorded, never hidden. */
export interface VersionProbe {
  readonly version: string | null;
  readonly error: string | null;
}

export interface EnvironmentInfo {
  readonly host: HostInfo;
  readonly bunVersion: string;
  /** The Node version Bun reports in `process.versions.node`. */
  readonly nodeVersion: string | null;
  /** `bunx wrangler --version` run in one workerd engine directory. */
  readonly wrangler: VersionProbe;
}

export interface WarmRunConfig {
  readonly command: "warm";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly warmupRounds: number;
  readonly runs: number;
  readonly cards: readonly string[];
  readonly engines: readonly string[];
  readonly snapshotN: number;
  readonly environment: EnvironmentInfo;
  readonly infos: readonly EngineInfo[];
}

export interface PixelSize {
  readonly width: number;
  readonly height: number;
}

export interface FidelityComparedCard {
  readonly mismatchedPixels: number;
  readonly mismatchRatio: number;
  /** Mean SSIM from ssim.js over the RGBA frames; 1 means identical structure. */
  readonly ssim: number;
  readonly width: number;
  readonly height: number;
}

export interface FidelityFailedCard {
  readonly error: string;
  readonly referenceSize: PixelSize | null;
  readonly candidateSize: PixelSize | null;
}

export type FidelityCardReport = FidelityComparedCard | FidelityFailedCard;

/** `fidelity.json` as written by `runner/fidelity/compare.ts`. */
export type FidelityReport = Readonly<Record<string, FidelityCardReport>>;
