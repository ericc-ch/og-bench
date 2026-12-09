// Types shared by the runner commands and the summary writer. Every field is
// serialized to disk, so optional data is modelled as `null` instead of an
// absent key: a reader never has to guess whether a missing field means "not
// measured" or "bug".

export interface RenderTiming {
  readonly setupMs: number;
  readonly renderMs: number;
  readonly encodeMs: number | null;
}

export interface WarmSample {
  readonly engine: string;
  readonly card: string;
  /** Measured round index, 0..runs. */
  readonly round: number;
  /** Unique request id; changes on every request so no engine may cache. */
  readonly n: number;
  /** Client wall time around fetch including the body read, in milliseconds. */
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
  /** Spawn to a successful /info body read, in milliseconds. */
  readonly spawnToReadyMs: number | null;
  /** First /render wall time after /info answered, in milliseconds. */
  readonly wallMs: number | null;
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
  readonly files: readonly SizeFile[];
  readonly totalRawBytes: number;
  readonly totalGzipBytes: number;
}

export interface SizeReport {
  readonly command: "size";
  readonly generatedAt: string;
  readonly engines: readonly SizeEngine[];
}

export interface EngineInfo {
  readonly engine: string;
  readonly version: string;
}

export interface WarmRunConfig {
  readonly command: "warm";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly warmupRounds: number;
  readonly runs: number;
  readonly cards: readonly string[];
  readonly engines: readonly string[];
  readonly pngManifest: Readonly<Record<string, Readonly<Record<string, number>>>>;
}
