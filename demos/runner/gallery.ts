// Demos gallery: POST every demos/pages/*.html to every engine's /html
// endpoint, keep the PNGs (or the error body), and write a side-by-side
// gallery.html with Chromium first as the reference.
//
// Engines are not started here by hand: the registry, the start commands and
// the process lifecycle come from runner/bench, so the gallery exercises the
// same engine processes the benchmark does.

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  optionalText,
  parseFlags,
  renderCommandHelp,
  requireInteger,
  requiredList,
  UsageError,
  type CommandSpec,
  type FlagSpec,
  type ParsedValues,
} from "../../runner/bench/args.ts";
import { resolveEngines, type ResolvedEngine } from "../../runner/bench/engines.ts";
import { isPng } from "../../runner/bench/http.ts";
import {
  errorMessage,
  installSignalHandlers,
  startEngine,
  type RunningEngine,
} from "../../runner/bench/process.ts";
import { parseEngineSelection } from "../../runner/bench/selection.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

// Only these engines implement POST /html. "all" means these four, never the
// element-tree engines that have no HTML entry point.
const DEMO_ENGINE_IDS = ["chromium", "tinybrowser", "takumi", "satori"] as const;

const LISTEN_POLL_MS = 10;
const PORT_FREE_TIMEOUT_MS = 5000;

const PAGES_FLAG: FlagSpec = {
  name: "pages",
  placeholder: "<dir>",
  kind: "text",
  defaultValue: null,
  defaultText: "required",
  min: null,
  repeatable: false,
  description: "Directory of *.html demo pages; relative paths resolve from the cwd",
};

const ENGINES_FLAG: FlagSpec = {
  name: "engines",
  placeholder: "<id,id|all>",
  kind: "list",
  defaultValue: "all",
  defaultText: "all",
  min: null,
  repeatable: false,
  description: `Engines to render: comma-separated ids, or all (${DEMO_ENGINE_IDS.join(", ")})`,
};

const OUT_FLAG: FlagSpec = {
  name: "out",
  placeholder: "<dir>",
  kind: "text",
  defaultValue: null,
  defaultText: "required",
  min: null,
  repeatable: false,
  description: "Output directory for PNGs, errors, logs and gallery.html; relative paths resolve from the cwd",
};

const REQUEST_TIMEOUT_FLAG: FlagSpec = {
  name: "request-timeout-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "60000",
  defaultText: "60000",
  min: 1,
  repeatable: false,
  description: "Timeout for one /html request including the whole body read",
};

const LISTEN_TIMEOUT_FLAG: FlagSpec = {
  name: "listen-timeout-ms",
  placeholder: "<ms>",
  kind: "integer",
  defaultValue: "30000",
  defaultText: "30000",
  min: 1,
  repeatable: false,
  description: "How long to wait for an engine port to accept a TCP connection",
};

const GALLERY_COMMAND: CommandSpec = {
  name: "gallery",
  summary: "Render every demo page on every engine and write a side-by-side gallery.",
  usage: "gallery --pages <dir> --engines <id,id|all> --out <dir> [flags]",
  positionals: [],
  flags: [PAGES_FLAG, ENGINES_FLAG, OUT_FLAG, REQUEST_TIMEOUT_FLAG, LISTEN_TIMEOUT_FLAG],
  notes: [
    "Every *.html file directly inside --pages is a demo named after its file without the .html suffix.",
    "Each demo is saved as <out>/<demo>/<engine>.png; a non-200, a network failure or a non-PNG body is saved as <out>/<demo>/<engine>.error.txt with the status and body.",
    "Wall milliseconds run from the request send to the last response body byte read, including setup cost on the engine's first request.",
    "Chromium is always the first column and is labeled as the reference.",
    "Only chromium, tinybrowser, takumi and satori implement POST /html; --engines all means those four.",
    "chromium needs CHROMIUM_EXECUTABLE_PATH set to the browser binary; see engines/chromium/README.md.",
    "Engines start through the runner/bench registry and stop by PID process group at the end.",
  ],
};

interface DemoPage {
  readonly name: string;
  readonly html: string;
}

interface BodyResult {
  readonly status: number;
  readonly wallMs: number;
  readonly body: Uint8Array | null;
  readonly error: string | null;
}

interface RenderOutcome {
  readonly engine: string;
  readonly status: number;
  readonly wallMs: number;
  readonly imageFile: string | null;
  readonly errorText: string | null;
}

interface DemoResult {
  readonly page: DemoPage;
  readonly outcomes: readonly RenderOutcome[];
}

function requireFlag(values: ParsedValues, name: string): string {
  const value = optionalText(values, name);
  if (value === null) {
    throw new UsageError(`missing required flag "--${name}"`);
  }
  return value;
}

function selectEngineIds(values: ParsedValues): readonly string[] {
  const raw = requiredList(values, "engines");
  const ids =
    raw.length === 1 && raw[0] === "all" ? [...DEMO_ENGINE_IDS] : parseEngineSelection(raw);
  const known: readonly string[] = DEMO_ENGINE_IDS;
  for (const id of ids) {
    if (!known.includes(id)) {
      throw new UsageError(
        `engine "${id}" has no POST /html endpoint; demos support ${DEMO_ENGINE_IDS.join(", ")}`,
      );
    }
  }
  return ids;
}

// Chromium is the visual reference, so it is both requested and displayed
// first; every other engine keeps the order the user gave.
function chromiumFirst(engines: readonly ResolvedEngine[]): readonly ResolvedEngine[] {
  return [
    ...engines.filter((engine) => engine.id === "chromium"),
    ...engines.filter((engine) => engine.id !== "chromium"),
  ];
}

function discoverPages(directory: string): readonly DemoPage[] {
  const names = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".html"))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) {
    throw new Error(`no *.html files in ${directory}`);
  }
  const pages: DemoPage[] = [];
  for (const fileName of names) {
    const name = fileName.slice(0, -".html".length);
    if (name.length === 0) {
      throw new Error(`cannot derive a demo name from ${path.join(directory, fileName)}`);
    }
    pages.push({ name, html: readFileSync(path.join(directory, fileName), "utf8") });
  }
  return pages;
}

async function postHtml(running: RunningEngine, html: string, timeoutMs: number): Promise<BodyResult> {
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetch(`${running.baseUrl}/html`, {
      method: "POST",
      headers: { "content-type": "text/html; charset=utf-8" },
      body: html,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      status: 0,
      wallMs: performance.now() - startedAt,
      body: null,
      error: `request failed: ${errorMessage(error)}`,
    };
  }

  let body: Uint8Array | null = null;
  let readError: string | null = null;
  try {
    body = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    readError = `body read failed: ${errorMessage(error)}`;
  }
  return {
    status: response.status,
    wallMs: performance.now() - startedAt,
    body,
    error: readError,
  };
}

function saveOutcome(demoDir: string, engine: string, result: BodyResult): RenderOutcome {
  if (result.status === 200 && result.body !== null && isPng(result.body)) {
    const imageFile = `${engine}.png`;
    rmSync(path.join(demoDir, `${engine}.error.txt`), { force: true });
    writeFileSync(path.join(demoDir, imageFile), result.body);
    return {
      engine,
      status: result.status,
      wallMs: result.wallMs,
      imageFile,
      errorText: null,
    };
  }

  let detail: string;
  if (result.error !== null) {
    detail = result.error;
  } else if (result.status === 200) {
    detail = `response body is not a PNG (${result.body?.byteLength ?? 0} bytes)`;
  } else if (result.body === null || result.body.length === 0) {
    detail = "(empty body)";
  } else {
    detail = new TextDecoder().decode(result.body);
  }
  const errorText = `status ${result.status}\n${detail}\n`;
  rmSync(path.join(demoDir, `${engine}.png`), { force: true });
  writeFileSync(path.join(demoDir, `${engine}.error.txt`), errorText);
  return {
    engine,
    status: result.status,
    wallMs: result.wallMs,
    imageFile: null,
    errorText,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderShot(result: RenderOutcome, demo: string): string {
  const label = result.engine === "chromium" ? "chromium (reference)" : result.engine;
  const timing = `${result.wallMs.toFixed(1)} ms`;
  const meta = result.status === 200 ? timing : `${result.status} · ${timing}`;
  const heading =
    `<h3><span>${escapeHtml(label)}</span><span class="ms">${escapeHtml(meta)}</span></h3>`;

  if (result.imageFile !== null) {
    const src = `${encodeURIComponent(demo)}/${encodeURIComponent(result.imageFile)}`;
    return (
      `<div class="shot">${heading}` +
      `<a href="${src}"><img src="${src}" alt="${escapeHtml(demo)} on ${escapeHtml(result.engine)}"></a>` +
      `</div>`
    );
  }
  return `<div class="shot">${heading}<pre>${escapeHtml(result.errorText ?? "")}</pre></div>`;
}

function galleryHtml(results: readonly DemoResult[]): string {
  const sections = results
    .map((result) => {
      const shots = result.outcomes.map((outcome) => renderShot(outcome, result.page.name)).join("\n");
      return (
        `<section>\n  <h2>${escapeHtml(result.page.name)}</h2>\n` +
        `  <div class="row">\n${shots}\n  </div>\n</section>`
      );
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>og-bench demos</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 32px; background: #f6f7f9; color: #16181d; font: 14px/1.5 system-ui, sans-serif; }
  h1 { margin: 0 0 4px; font-size: 24px; }
  p.intro { margin: 0 0 32px; color: #5b6270; }
  section { margin: 0 0 40px; }
  h2 { margin: 0 0 12px; font-size: 18px; }
  .row { display: flex; gap: 16px; overflow-x: auto; padding-bottom: 8px; }
  .shot { flex: 0 0 auto; width: 600px; }
  .shot h3 { display: flex; justify-content: space-between; gap: 8px; margin: 0 0 6px; font-size: 13px; font-weight: 600; }
  .shot img { display: block; width: 600px; height: 315px; object-fit: contain; background: #fff; border: 1px solid #d7dae0; border-radius: 6px; }
  .shot pre { box-sizing: border-box; width: 600px; min-height: 315px; margin: 0; padding: 12px; overflow: auto; white-space: pre-wrap; background: #fff4f4; border: 1px solid #e3b4b4; border-radius: 6px; color: #7a1f1f; font: 12px/1.45 ui-monospace, monospace; }
  .ms { color: #6b7280; font-weight: 400; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<h1>og-bench demos</h1>
<p class="intro">Every section is one HTML page rendered by each engine through <code>POST /html</code> at 1200x630. Chromium is the reference. Every engine is warmed with one /render before the demos, so wall times exclude setup. An engine restarts after a timed-out request so it cannot delay the next page.</p>
${sections}
</body>
</html>
`;
}

async function runGallery(options: {
  readonly pagesDir: string;
  readonly outDir: string;
  readonly engines: readonly ResolvedEngine[];
  readonly requestTimeoutMs: number;
  readonly listenTimeoutMs: number;
}): Promise<void> {
  const pages = discoverPages(options.pagesDir);
  mkdirSync(options.outDir, { recursive: true });

  const running = new Map<string, RunningEngine>();
  const results: DemoResult[] = [];
  let starts = 0;
  // Starts the engine and sends one warmup /render, so demo wall times never
  // include engine setup.
  const startWarm = async (engine: ResolvedEngine): Promise<RunningEngine> => {
    starts += 1;
    const started = await startEngine(engine, {
      logDir: path.join(options.outDir, "logs"),
      logFileName: `${engine.id}-${starts}.log`,
      listenTimeoutMs: options.listenTimeoutMs,
      listenPollMs: LISTEN_POLL_MS,
      portFreeTimeoutMs: PORT_FREE_TIMEOUT_MS,
    });
    running.set(engine.id, started);
    const warmup = await fetch(`${started.baseUrl}/render?card=text&n=0`, {
      signal: AbortSignal.timeout(options.requestTimeoutMs),
    });
    await warmup.arrayBuffer();
    if (warmup.status !== 200) {
      throw new Error(`engine ${engine.id} warmup /render answered ${warmup.status}`);
    }
    console.log(
      `engine ${engine.id} listening on port ${engine.port} in ${started.listenMs.toFixed(1)} ms, warmed (pid ${started.pid})`,
    );
    return started;
  };
  try {
    for (const engine of options.engines) {
      await startWarm(engine);
    }

    for (const page of pages) {
      const demoDir = path.join(options.outDir, page.name);
      mkdirSync(demoDir, { recursive: true });
      const outcomes: RenderOutcome[] = [];
      for (const engine of options.engines) {
        const instance = running.get(engine.id);
        if (instance === undefined) {
          throw new Error(`internal: engine ${engine.id} is not running`);
        }
        const body = await postHtml(instance, page.html, options.requestTimeoutMs);
        const outcome = saveOutcome(demoDir, engine.id, body);
        if (body.status === 0) {
          // A timed-out request keeps running inside the engine and would delay
          // every later request, so the engine restarts before the next page.
          await instance.stop();
          running.delete(engine.id);
          await startWarm(engine);
        }
        outcomes.push(outcome);
        console.log(
          `${page.name}/${engine.id}: status ${outcome.status} in ${outcome.wallMs.toFixed(1)} ms ` +
            `(${outcome.imageFile ?? "error"})`,
        );
      }
      results.push({ page, outcomes });
    }
  } finally {
    for (const engine of [...running.values()].reverse()) {
      await engine.stop();
    }
  }

  const galleryPath = path.join(options.outDir, "gallery.html");
  writeFileSync(galleryPath, galleryHtml(results));
  const images = results.reduce(
    (count, result) => count + result.outcomes.filter((outcome) => outcome.imageFile !== null).length,
    0,
  );
  const errors = results.reduce((count, result) => count + result.outcomes.length, 0) - images;
  console.log(
    `gallery: ${results.length} demos, ${images} PNGs, ${errors} recorded errors; ${galleryPath}`,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const program = "bun run gallery.ts";
  if (argv.length === 0) {
    process.stderr.write(renderCommandHelp(GALLERY_COMMAND, program));
    return 2;
  }
  const parsed = parseFlags(GALLERY_COMMAND, argv);
  if (parsed.help) {
    process.stdout.write(renderCommandHelp(GALLERY_COMMAND, program));
    return 0;
  }

  const engineIds = selectEngineIds(parsed.values);
  if (
    engineIds.includes("chromium") &&
    (process.env["CHROMIUM_EXECUTABLE_PATH"] ?? "") === ""
  ) {
    throw new Error(
      "CHROMIUM_EXECUTABLE_PATH is not set; it must name the Chromium binary (see engines/chromium/README.md)",
    );
  }

  const engines = chromiumFirst(
    resolveEngines({
      repoRoot: REPO_ROOT,
      ids: engineIds,
      commandOverrides: new Map<string, string>(),
      portOverrides: new Map<string, number>(),
      commandResolution: "required",
    }),
  );

  await runGallery({
    pagesDir: path.resolve(process.cwd(), requireFlag(parsed.values, "pages")),
    outDir: path.resolve(process.cwd(), requireFlag(parsed.values, "out")),
    engines,
    requestTimeoutMs: requireInteger(parsed.values, "request-timeout-ms"),
    listenTimeoutMs: requireInteger(parsed.values, "listen-timeout-ms"),
  });
  return 0;
}

installSignalHandlers();
main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    if (error instanceof UsageError) {
      process.stderr.write(`run \`bun run gallery.ts --help\` for flags and defaults\n`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = 1;
  });
