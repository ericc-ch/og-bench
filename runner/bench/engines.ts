// Explicit engine registry. The benchmark runner knows exactly these eight
// engines and nothing else; everything it needs to start one is listed here.
//
// The engines and their ports come from README.md "Engines" and the runner
// contract. Adding an engine means adding a row here, not teaching the runner
// about a new package.
//
// Chromium is the Node reference implementation. Its start command is not a
// Worker, so the runner reads `scripts.start` from
// engines/chromium/package.json. Assumption documented in `--help`: the script
// is invoked as `bun run start` with cwd `engines/chromium`, and it listens on
// the resolved port. The runner always sets PORT for engine children.
//
// Workerd engines run their `wrangler deploy --dry-run` bundle on the bare
// workerd binary from their own node_modules (`prepareWorkerdBundles`), the
// closest local stand-in for a deployed Worker: no wrangler dev proxy in front
// of the runtime, so the port opens only when the Worker can serve.

import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "./args.ts";
import type { EngineInfo } from "./types.ts";

export const ENGINE_IDS = [
  "chromium",
  "tinybrowser",
  "takumi",
  "takumi-nocache",
  "satori",
  "vercel-og",
  "cf-wasm-og",
  "next-og",
] as const;

export type EngineId = (typeof ENGINE_IDS)[number];

export type EngineRuntime = "node" | "workerd";

export type StartSpec =
  | { readonly kind: "workerd" }
  | { readonly kind: "package-script"; readonly script: string };

export interface EngineSpec {
  readonly id: EngineId;
  /** Repository-relative engine directory. */
  readonly directory: string;
  readonly port: number;
  readonly runtime: EngineRuntime;
  readonly start: StartSpec;
}

export const ENGINES: readonly EngineSpec[] = [
  {
    id: "chromium",
    directory: "engines/chromium",
    port: 8800,
    runtime: "node",
    start: { kind: "package-script", script: "start" },
  },
  {
    id: "tinybrowser",
    directory: "engines/tinybrowser",
    port: 8801,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "takumi",
    directory: "engines/takumi",
    port: 8802,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "takumi-nocache",
    directory: "engines/takumi-nocache",
    port: 8807,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "satori",
    directory: "engines/satori",
    port: 8803,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "vercel-og",
    directory: "engines/vercel-og",
    port: 8804,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "cf-wasm-og",
    directory: "engines/cf-wasm-og",
    port: 8805,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
  {
    id: "next-og",
    directory: "engines/next-og",
    port: 8806,
    runtime: "workerd",
    start: { kind: "workerd" },
  },
];

export function findEngineSpec(id: string): EngineSpec | null {
  return ENGINES.find((engine) => engine.id === id) ?? null;
}

export interface ResolvedEngine {
  readonly id: string;
  /** Absolute path to the working directory the command runs in. */
  readonly directory: string;
  /** Repository-relative directory, used in reports and errors. */
  readonly directoryRelative: string;
  readonly port: number;
  readonly runtime: EngineRuntime;
  /** Shell command, run through `sh -c` with `setsid` in a new process group. */
  readonly command: string;
  readonly commandSource: "registry-workerd" | "registry-package-script" | "override" | "none";
  /** True when the id is not one of the registry engines. */
  readonly synthetic: boolean;
  /**
   * Contract check applied to the /info answer. Synthetic engines must report
   * the id they were requested under, which catches a stale server on the port.
   */
  readonly expectedInfoEngine: string;
}

export type CommandResolution = "required" | "skip";

export interface ResolveEnginesOptions {
  readonly repoRoot: string;
  readonly ids: readonly string[];
  readonly commandOverrides: ReadonlyMap<string, string>;
  readonly portOverrides: ReadonlyMap<string, number>;
  /**
   * "required" resolves a start command and validates the engine directory.
   * "skip" only resolves identity, port and runtime, for commands such as
   * `size` that never spawn the engine.
   */
  readonly commandResolution: CommandResolution;
}

export function resolveEngines(options: ResolveEnginesOptions): readonly ResolvedEngine[] {
  const resolved: ResolvedEngine[] = [];
  const seenPorts = new Map<number, string>();

  for (const id of options.ids) {
    const spec = findEngineSpec(id);
    const commandOverride = options.commandOverrides.get(id) ?? null;
    const portOverride = options.portOverrides.get(id) ?? null;

    if (spec === null && portOverride === null) {
      throw new UsageError(
        `unknown engine id "${id}" has no port: pass --engine-port-override ${id}=<port>`,
      );
    }

    const port = portOverride ?? spec!.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError(`engine "${id}" port ${port} is not an integer in 1..65535`);
    }
    const portOwner = seenPorts.get(port);
    if (portOwner !== undefined) {
      throw new UsageError(`engines "${portOwner}" and "${id}" both use port ${port}`);
    }
    seenPorts.set(port, id);

    if (options.commandResolution === "skip") {
      const directory = spec === null ? options.repoRoot : path.join(options.repoRoot, spec.directory);
      resolved.push({
        id,
        directory,
        directoryRelative: spec === null ? "." : spec.directory,
        port,
        runtime: spec === null ? "workerd" : spec.runtime,
        command: "",
        commandSource: "none",
        synthetic: spec === null,
        expectedInfoEngine: id,
      });
      continue;
    }

    if (spec === null && commandOverride === null) {
      throw new UsageError(
        `unknown engine id "${id}": it is not in the registry and no --engine-command-override defines it`,
      );
    }

    if (spec === null) {
      const directory = options.repoRoot;
      resolved.push({
        id,
        directory,
        directoryRelative: ".",
        port,
        runtime: "workerd",
        command: substitutePlaceholders(commandOverride!, port, directory),
        commandSource: "override",
        synthetic: true,
        expectedInfoEngine: id,
      });
      continue;
    }

    const directory = path.join(options.repoRoot, spec.directory);
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      throw new Error(
        `engine "${id}" directory does not exist: ${directory}. The engine workstream may not have created it yet.`,
      );
    }

    let command: string;
    let commandSource: ResolvedEngine["commandSource"];
    if (commandOverride !== null) {
      command = substitutePlaceholders(commandOverride, port, directory);
      commandSource = "override";
    } else if (spec.start.kind === "workerd") {
      command = `${shellQuote(path.join(directory, "node_modules", ".bin", "workerd"))} serve ${shellQuote(path.join(WORKERD_DIR, "config.capnp"))}`;
      commandSource = "registry-workerd";
    } else {
      const packageJsonPath = path.join(directory, "package.json");
      if (!existsSync(packageJsonPath)) {
        throw new Error(
          `engine "${id}" needs ${packageJsonPath} with scripts.${spec.start.script}; the runner assumes a package script because this engine is not a Worker`,
        );
      }
      const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
      const scripts = readScriptsObject(parsed, packageJsonPath);
      const script = scripts[spec.start.script];
      if (typeof script !== "string" || script.trim().length === 0) {
        throw new Error(
          `engine "${id}" has no scripts.${spec.start.script} in ${packageJsonPath}; the runner assumes a package script because this engine is not a Worker`,
        );
      }
      command = `bun run ${spec.start.script}`;
      commandSource = "registry-package-script";
    }

    resolved.push({
      id,
      directory,
      directoryRelative: spec.directory,
      port,
      runtime: spec.runtime,
      command,
      commandSource,
      synthetic: false,
      expectedInfoEngine: id,
    });
  }

  return resolved;
}

function readScriptsObject(parsed: unknown, packageJsonPath: string): Record<string, unknown> {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`${packageJsonPath} is not a JSON object`);
  }
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
    return {};
  }
  return scripts as Record<string, unknown>;
}

// The deploy bundle wrangler would upload, served by bare workerd: no dev
// proxy, no rebuild, no file watcher. Module types follow wrangler's: .js is
// an ES module, .wasm compiled wasm, and the wrangler.toml Data rules data.
const WORKERD_DIR = ".workerd";
const BUNDLE_SKIP = new Set(["README.md"]);

interface WranglerConfig {
  readonly compatibility_date: string;
  readonly compatibility_flags?: readonly string[];
  readonly rules?: readonly { readonly type: string; readonly globs: readonly string[] }[];
}

export async function prepareWorkerdBundles(engines: readonly ResolvedEngine[]): Promise<void> {
  for (const engine of engines) {
    if (engine.commandSource !== "registry-workerd") {
      continue;
    }
    const workerdDir = path.join(engine.directory, WORKERD_DIR);
    const bundleDir = path.join(workerdDir, "bundle");
    rmSync(workerdDir, { recursive: true, force: true });
    const build = Bun.spawnSync({
      cmd: ["bunx", "wrangler", "deploy", "--dry-run", "--outdir", bundleDir],
      cwd: engine.directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0) {
      throw new Error(`engine "${engine.id}": wrangler deploy --dry-run failed:\n${build.stderr.toString()}${build.stdout.toString()}`);
    }
    const config = Bun.TOML.parse(readFileSync(path.join(engine.directory, "wrangler.toml"), "utf8")) as unknown as WranglerConfig;
    const dataGlobs = (config.rules ?? []).filter((rule) => rule.type === "Data").flatMap((rule) => rule.globs.map((glob) => new Bun.Glob(glob)));
    const modules = readdirSync(bundleDir)
      .filter((name) => !BUNDLE_SKIP.has(name) && !name.endsWith(".map"))
      .sort((left, right) => Number(right === "worker.js") - Number(left === "worker.js"))
      .map((name) => {
        const embed = `embed "bundle/${name}"`;
        if (name.endsWith(".js")) {
          return `(name = "${name}", esModule = ${embed})`;
        }
        if (name.endsWith(".wasm")) {
          return `(name = "${name}", wasm = ${embed})`;
        }
        if (dataGlobs.some((glob) => glob.match(name))) {
          return `(name = "${name}", data = ${embed})`;
        }
        throw new Error(`engine "${engine.id}": no module type for bundle file ${name}`);
      });
    if (!modules[0]?.startsWith(`(name = "worker.js"`)) {
      throw new Error(`engine "${engine.id}": bundle has no worker.js`);
    }
    const flags = (config.compatibility_flags ?? []).map((flag) => JSON.stringify(flag)).join(", ");
    writeFileSync(
      path.join(workerdDir, "config.capnp"),
      [
        `using Workerd = import "/workerd/workerd.capnp";`,
        `const config :Workerd.Config = (`,
        `  services = [(name = "main", worker = .worker)],`,
        `  sockets = [(name = "http", address = "127.0.0.1:${engine.port}", http = (), service = "main")],`,
        `);`,
        `const worker :Workerd.Worker = (`,
        `  compatibilityDate = ${JSON.stringify(config.compatibility_date)},`,
        `  compatibilityFlags = [${flags}],`,
        `  modules = [${modules.join(", ")}],`,
        `);`,
        ``,
      ].join("\n"),
    );
  }
}

function substitutePlaceholders(command: string, port: number, directory: string): string {
  const substituted = command.replaceAll("{port}", String(port)).replaceAll("{dir}", directory);
  if (substituted.trim().length === 0) {
    throw new Error("empty command");
  }
  return substituted;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function engineInfoMatches(engine: ResolvedEngine, info: EngineInfo): boolean {
  return info.engine === engine.expectedInfoEngine;
}
