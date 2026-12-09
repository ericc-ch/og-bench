// Engine process lifecycle: spawn in its own process group, wait for /info,
// stop the whole group by PID (never `pkill -f`), and expose a synchronous
// kill path for SIGINT so a benchmark never leaves an engine behind.

import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ResolvedEngine } from "./engines.ts";
import type { EngineInfo } from "./types.ts";

const ACTIVE_PIDS = new Set<number>();

class EngineIdentityMismatchError extends Error {}

const STOP_GRACE_MS = 5000;
const KILL_WAIT_MS = 2000;
const INFO_ATTEMPT_TIMEOUT_MS = 1000;
const READY_POLL_INTERVAL_MS = 100;
const PORT_POLL_INTERVAL_MS = 100;

export interface RunningEngine {
  readonly engine: ResolvedEngine;
  readonly pid: number;
  readonly baseUrl: string;
  readonly info: EngineInfo;
  /** Measured from just before spawn to the complete /info body. */
  readonly readyMs: number;
  readonly logPath: string;
  stop(): Promise<void>;
}

export interface StartEngineOptions {
  readonly logDir: string;
  readonly logFileName: string;
  readonly readyTimeoutMs: number;
  readonly portFreeTimeoutMs: number;
}

export function startEngine(
  engine: ResolvedEngine,
  options: StartEngineOptions,
): Promise<RunningEngine> {
  return startEngineInner(engine, options);
}

async function startEngineInner(
  engine: ResolvedEngine,
  options: StartEngineOptions,
): Promise<RunningEngine> {
  mkdirSync(options.logDir, { recursive: true });
  const logPath = path.join(options.logDir, options.logFileName);
  writeFileSync(
    logPath,
    `# command: ${engine.command}\n# cwd: ${engine.directory}\n# port: ${engine.port}\n# started: ${new Date().toISOString()}\n\n`,
  );

  const baseUrl = `http://127.0.0.1:${engine.port}`;
  await waitForPortFree(engine, baseUrl, options.portFreeTimeoutMs);

  const logFd = openSync(logPath, "a");
  const startedAt = performance.now();
  let proc: Bun.Subprocess<"ignore", number, number>;
  try {
    proc = Bun.spawn({
      cmd: ["setsid", "sh", "-c", engine.command],
      cwd: engine.directory,
      env: engineEnvironment(engine),
      stdout: logFd,
      stderr: logFd,
      stdin: "ignore",
    });
  } catch (error) {
    closeSync(logFd);
    throw new Error(
      `failed to spawn engine "${engine.id}" with command \`${engine.command}\`: ${errorMessage(error)}`,
    );
  }
  closeSync(logFd);
  ACTIVE_PIDS.add(proc.pid);

  const runningBase = {
    engine,
    pid: proc.pid,
    baseUrl,
    logPath,
  };

  try {
    const info = await waitForInfo(engine, baseUrl, proc, logPath, options.readyTimeoutMs);
    const readyMs = performance.now() - startedAt;
    return {
      ...runningBase,
      info,
      readyMs,
      stop: async (): Promise<void> => {
        await stopProcess(proc, logPath);
      },
    };
  } catch (error) {
    await stopProcess(proc, logPath);
    throw error;
  }
}

function engineEnvironment(engine: ResolvedEngine): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[name] = value;
    }
  }
  env.PORT = String(engine.port);
  return env;
}

async function waitForInfo(
  engine: ResolvedEngine,
  baseUrl: string,
  proc: Bun.Subprocess<"ignore", number, number>,
  logPath: string,
  readyTimeoutMs: number,
): Promise<EngineInfo> {
  const deadline = performance.now() + readyTimeoutMs;
  let lastError = "no /info attempt completed";

  while (true) {
    if (proc.exitCode !== null) {
      throw new Error(
        `engine "${engine.id}" exited with code ${proc.exitCode} before /info answered; log ${logPath}:\n${tailOf(logPath)}`,
      );
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(
        `engine "${engine.id}" did not answer ${baseUrl}/info within ${readyTimeoutMs} ms (${lastError}); log ${logPath}:\n${tailOf(logPath)}`,
      );
    }

    try {
      const info = await fetchInfo(
        baseUrl,
        Math.min(INFO_ATTEMPT_TIMEOUT_MS, Math.max(1, remaining)),
      );
      if (info.engine !== engine.expectedInfoEngine) {
        throw new EngineIdentityMismatchError(
          `engine "${engine.id}" answered /info as "${info.engine}"; expected "${engine.expectedInfoEngine}" (stale server on port ${engine.port}?)`,
        );
      }
      return info;
    } catch (error) {
      if (error instanceof EngineIdentityMismatchError) {
        throw error;
      }
      lastError = errorMessage(error);
    }

    await delay(READY_POLL_INTERVAL_MS);
  }
}

export async function fetchInfo(baseUrl: string, timeoutMs: number): Promise<EngineInfo> {
  const response = await fetch(`${baseUrl}/info`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`GET /info returned status ${response.status}`);
  }
  const parsed: unknown = await response.json();
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("GET /info did not return a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.engine !== "string") {
    throw new Error("GET /info JSON has no string field \"engine\"");
  }
  if (typeof record.version !== "string") {
    throw new Error("GET /info JSON has no string field \"version\"");
  }
  return { engine: record.engine, version: record.version };
}

async function waitForPortFree(
  engine: ResolvedEngine,
  baseUrl: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const occupied = await respondsToInfo(baseUrl);
    if (!occupied) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `port ${engine.port} for engine "${engine.id}" still answers /info after ${timeoutMs} ms; a previous server is still running`,
      );
    }
    await delay(PORT_POLL_INTERVAL_MS);
  }
}

async function respondsToInfo(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/info`, { signal: AbortSignal.timeout(300) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function stopProcess(
  proc: Bun.Subprocess<"ignore", number, number>,
  logPath: string,
): Promise<void> {
  ACTIVE_PIDS.delete(proc.pid);
  killProcessGroup(proc.pid, "SIGTERM");

  const exitedGracefully = await waitForExit(proc, STOP_GRACE_MS);
  if (exitedGracefully) {
    return;
  }

  killProcessGroup(proc.pid, "SIGKILL");
  const exitedAfterKill = await waitForExit(proc, KILL_WAIT_MS);
  if (!exitedAfterKill) {
    console.error(`warning: engine pid ${proc.pid} did not exit after SIGKILL; see ${logPath}`);
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!isNoSuchProcess(error)) {
      try {
        process.kill(pid, signal);
      } catch (innerError) {
        if (!isNoSuchProcess(innerError)) {
          console.error(`warning: failed to send ${signal} to pid ${pid}: ${errorMessage(innerError)}`);
        }
      }
    }
  }
}

function isNoSuchProcess(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ESRCH"
  );
}

async function waitForExit(
  proc: Bun.Subprocess<"ignore", number, number>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([proc.exited.then(() => true), timeout]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export async function runCommand(options: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
}): Promise<CommandResult> {
  const proc = Bun.spawn({
    cmd: ["setsid", "sh", "-c", options.command],
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  ACTIVE_PIDS.add(proc.pid);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(proc.pid, "SIGKILL");
  }, options.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
    ACTIVE_PIDS.delete(proc.pid);
  }
}

export function installSignalHandlers(): void {
  const killEverything = (signal: NodeJS.Signals): void => {
    for (const pid of ACTIVE_PIDS) {
      killProcessGroup(pid, signal);
    }
    ACTIVE_PIDS.clear();
  };
  process.on("SIGINT", () => {
    killEverything("SIGTERM");
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    killEverything("SIGTERM");
    process.exit(143);
  });
}

export function tailOf(filePath: string): string {
  try {
    const text = readFileSync(filePath, "utf8");
    const trimmed = text.trimEnd();
    const maxChars = 4000;
    return trimmed.length > maxChars ? `...${trimmed.slice(-maxChars)}` : trimmed;
  } catch {
    return "(log unavailable)";
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
