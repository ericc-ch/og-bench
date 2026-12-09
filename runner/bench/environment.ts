// Environment metadata written into run.json, cold.json and size.json.
// Host facts are deliberately name-free: CPU model, CPU count, memory, OS
// release and platform only. The hostname and the user name are never read.

import { cpus, platform, release, totalmem } from "node:os";
import type { ResolvedEngine } from "./engines.ts";
import { errorMessage, runCommand } from "./process.ts";
import type { EnvironmentInfo, HostInfo, VersionProbe } from "./types.ts";

const WRANGLER_VERSION_TIMEOUT_MS = 60000;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

export function collectHostInfo(): HostInfo {
  const processors = cpus();
  const first = processors[0];
  return {
    platform: platform(),
    osRelease: release(),
    cpuModel: first === undefined ? null : first.model,
    cpuCount: processors.length,
    totalMemoryBytes: totalmem(),
  };
}

export function collectBunVersion(): string {
  return Bun.version;
}

export function collectNodeVersion(): string | null {
  return process.versions.node ?? null;
}

/**
 * Runs `bunx wrangler --version` once in one workerd engine directory. With no
 * registry workerd engine selected there is nothing to probe, and that reason
 * is recorded instead of a guessed version.
 */
export async function probeWranglerVersion(
  engines: readonly ResolvedEngine[],
): Promise<VersionProbe> {
  const engine = engines.find((candidate) => candidate.runtime === "workerd" && !candidate.synthetic);
  if (engine === undefined) {
    return {
      version: null,
      error: "no registry workerd engine selected; wrangler was not probed",
    };
  }

  let result;
  try {
    result = await runCommand({
      command: "bunx wrangler --version",
      cwd: engine.directory,
      timeoutMs: WRANGLER_VERSION_TIMEOUT_MS,
    });
  } catch (error) {
    return { version: null, error: `failed to run bunx wrangler: ${errorMessage(error)}` };
  }

  if (result.timedOut) {
    return {
      version: null,
      error: `bunx wrangler --version did not finish within ${WRANGLER_VERSION_TIMEOUT_MS} ms in ${engine.directoryRelative}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      version: null,
      error:
        `bunx wrangler --version exited with code ${result.exitCode} in ${engine.directoryRelative}: ` +
        tail(result.stderr.length > 0 ? result.stderr : result.stdout),
    };
  }

  const output = `${result.stdout}\n${result.stderr}`.replace(ANSI_PATTERN, "").trim();
  const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(output);
  if (match === null) {
    return {
      version: null,
      error: `bunx wrangler --version printed no version in ${engine.directoryRelative}: ${tail(output)}`,
    };
  }
  return { version: match[0], error: null };
}

export async function collectEnvironment(
  engines: readonly ResolvedEngine[],
): Promise<EnvironmentInfo> {
  return {
    host: collectHostInfo(),
    bunVersion: collectBunVersion(),
    nodeVersion: collectNodeVersion(),
    wrangler: await probeWranglerVersion(engines),
  };
}

function tail(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length > 500 ? `...${trimmed.slice(-500)}` : trimmed;
}
