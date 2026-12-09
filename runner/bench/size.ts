// Bundle size: `wrangler deploy --dry-run` into a temporary outdir, then raw
// and gzip -9 bytes per file and in total. Chromium is a Node server, not a
// workerd bundle, so it is reported as skipped instead of faking a size.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { collectEnvironment } from "./environment.ts";
import type { ResolvedEngine } from "./engines.ts";
import { errorMessage, runCommand } from "./process.ts";
import type { SizeEngine, SizeFile, SizeReport } from "./types.ts";

export interface SizeOptions {
  readonly outDir: string;
  readonly engines: readonly ResolvedEngine[];
  readonly sizeTimeoutMs: number;
}

export async function runSize(options: SizeOptions): Promise<void> {
  mkdirSync(options.outDir, { recursive: true });
  const environment = await collectEnvironment(options.engines);
  const results: SizeEngine[] = [];

  for (const engine of options.engines) {
    console.log(`size ${engine.id}: measuring`);
    results.push(await measureEngine(engine, options.sizeTimeoutMs));
  }

  const report: SizeReport = {
    command: "size",
    generatedAt: new Date().toISOString(),
    environment,
    engines: results,
  };
  const reportPath = path.join(options.outDir, "size.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  for (const result of results) {
    if (result.status === "ok") {
      console.log(
        `size ${result.engine}: ${result.files.length} files, ` +
          `${result.totalRawBytes} raw bytes, ${result.totalGzipBytes} gzip bytes`,
      );
    } else {
      console.log(`size ${result.engine}: ${result.status} (${result.reason ?? "no reason"})`);
    }
  }
  console.log(`size finished: report ${reportPath}`);
}

async function measureEngine(engine: ResolvedEngine, timeoutMs: number): Promise<SizeEngine> {
  if (engine.synthetic) {
    return skipped(engine, "synthetic engine defined by a test override; there is no wrangler.toml");
  }
  if (engine.runtime !== "workerd") {
    return skipped(engine, "not a workerd engine; bundle size applies to wrangler deploy output only");
  }
  const wranglerConfig = path.join(engine.directory, "wrangler.toml");
  if (!existsSync(wranglerConfig)) {
    return skipped(engine, `no ${wranglerConfig}`);
  }

  const outdir = mkdtempSync(path.join(tmpdir(), "og-bench-size-"));
  try {
    const command = `bunx wrangler deploy --dry-run --outdir ${shellQuote(outdir)}`;
    let result;
    try {
      result = await runCommand({ command, cwd: engine.directory, timeoutMs });
    } catch (error) {
      return errored(engine, `failed to run wrangler: ${errorMessage(error)}`);
    }

    if (result.timedOut) {
      return errored(engine, `wrangler deploy did not finish within ${timeoutMs} ms`);
    }
    if (result.exitCode !== 0) {
      return errored(
        engine,
        `wrangler deploy exited with code ${result.exitCode}: ${tail(result.stderr || result.stdout)}`,
      );
    }

    const files = listFilesRecursively(outdir)
      .filter((absolutePath) => isDeployedFile(path.relative(outdir, absolutePath)))
      .map((absolutePath) => {
      const relativePath = path.relative(outdir, absolutePath);
      const data = readFileSync(absolutePath);
      return {
        path: relativePath,
        rawBytes: data.byteLength,
        gzipBytes: gzipSync(data, { level: 9 }).byteLength,
      } satisfies SizeFile;
    });

    if (files.length === 0) {
      return errored(engine, `wrangler deploy produced no files in ${outdir}`);
    }

    const totalRawBytes = files.reduce((sum, file) => sum + file.rawBytes, 0);
    const totalGzipBytes = files.reduce((sum, file) => sum + file.gzipBytes, 0);
    return {
      engine: engine.id,
      status: "ok",
      reason: null,
      info: null,
      files,
      totalRawBytes,
      totalGzipBytes,
    };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

function skipped(engine: ResolvedEngine, reason: string): SizeEngine {
  return {
    engine: engine.id,
    status: "skipped",
    reason,
    info: null,
    files: [],
    totalRawBytes: 0,
    totalGzipBytes: 0,
  };
}

function errored(engine: ResolvedEngine, reason: string): SizeEngine {
  return {
    engine: engine.id,
    status: "error",
    reason,
    info: null,
    files: [],
    totalRawBytes: 0,
    totalGzipBytes: 0,
  };
}

function listFilesRecursively(root: string): readonly string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (!statSync(fullPath).isFile()) {
          throw new Error(`unexpected non-file at ${fullPath}`);
        }
        files.push(fullPath);
      } else {
        throw new Error(`unexpected directory entry at ${fullPath}`);
      }
    }
  };
  walk(root);
  return files;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function tail(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length > 2000 ? `...${trimmed.slice(-2000)}` : trimmed;
}

// Wrangler's dry-run outdir also holds a README.md it writes for the reader and
// worker.js.map source maps, which upload only with upload_source_maps and never
// count toward the script size limit.
function isDeployedFile(relativePath: string): boolean {
  return relativePath !== "README.md" && !relativePath.endsWith(".map");
}
