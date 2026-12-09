// A stub engine implementing the README contract, for testing the runner
// without real engines. It serves a fixed 1x1 PNG, fakes x-og-timing with a
// random renderMs, reports x-og-cold true on the first render only, and can
// inject failures on purpose.
//
// Usage: bun run stub-engine.ts --name <id> --port <port> [flags]

import {
  optionalInteger,
  optionalText,
  parseFlags,
  renderCommandHelp,
  UsageError,
  type CommandSpec,
} from "./args.ts";
import { CARD_NAMES, isCardName } from "../../cards/index.ts";

// 1x1 transparent PNG. Small on purpose: fidelity is not the stub's job.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const STUB_COMMAND: CommandSpec = {
  name: "stub-engine",
  summary: "Stub og-bench engine: fixed PNG, fake timings, optional failures.",
  usage: "--name <id> --port <port> [flags]",
  positionals: [],
  flags: [
    {
      name: "name",
      placeholder: "<id>",
      kind: "text",
      defaultValue: null,
      defaultText: "required",
      min: null,
      repeatable: false,
      description: "Engine id reported by /info",
    },
    {
      name: "port",
      placeholder: "<port>",
      kind: "integer",
      defaultValue: null,
      defaultText: "required",
      min: 1,
      repeatable: false,
      description: "Port to listen on, bound to 127.0.0.1",
    },
    {
      name: "render-ms-min",
      placeholder: "<ms>",
      kind: "integer",
      defaultValue: "1",
      defaultText: "1",
      min: 0,
      repeatable: false,
      description: "Minimum simulated render time",
    },
    {
      name: "render-ms-max",
      placeholder: "<ms>",
      kind: "integer",
      defaultValue: "8",
      defaultText: "8",
      min: 0,
      repeatable: false,
      description: "Maximum simulated render time; must be >= --render-ms-min",
    },
    {
      name: "setup-ms",
      placeholder: "<ms>",
      kind: "integer",
      defaultValue: "25",
      defaultText: "25",
      min: 0,
      repeatable: false,
      description: "Simulated one-time setup, charged to the first render",
    },
    {
      name: "error-every",
      placeholder: "<n>",
      kind: "integer",
      defaultValue: "0",
      defaultText: "0 (never)",
      min: 0,
      repeatable: false,
      description: "Return 500 on every n-th render; 0 disables failures",
    },
    {
      name: "info-requires-render",
      placeholder: "<true|false>",
      kind: "text",
      defaultValue: "false",
      defaultText: "false",
      min: null,
      repeatable: false,
      description: "Answer /info with 503 until the first /render, to prove readiness never calls /info",
    },
    {
      name: "timing-shape",
      placeholder: "<current|legacy>",
      kind: "text",
      defaultValue: "current",
      defaultText: "current",
      min: null,
      repeatable: false,
      description: 'JSON shape for x-og-timing: "current" is {setupMs, renderMs}; "legacy" adds encodeMs to prove the runner rejects it',
    },
  ],
  notes: [
    "GET /render accepts the six card names from cards/index.ts and an integer n; anything else is 400.",
    "x-og-timing is {setupMs, renderMs}; --timing-shape legacy adds encodeMs so the runner records a sample error.",
    "GET /info answers { engine: <name>, version: \"0.0.0-stub\" }.",
    "SIGTERM and SIGINT stop the server and exit 0.",
  ],
};

function main(): void {
  const parsed = parseFlags(STUB_COMMAND, process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(renderCommandHelp(STUB_COMMAND, "bun run stub-engine.ts"));
    return;
  }

  const name = optionalText(parsed.values, "name");
  if (name === null) {
    throw new UsageError("missing required flag --name");
  }
  const port = optionalInteger(parsed.values, "port");
  if (port === null) {
    throw new UsageError("missing required flag --port");
  }
  const renderMinMs = optionalInteger(parsed.values, "render-ms-min")!;
  const renderMaxMs = optionalInteger(parsed.values, "render-ms-max")!;
  if (renderMaxMs < renderMinMs) {
    throw new UsageError("--render-ms-max must be >= --render-ms-min");
  }
  const setupMsParameter = optionalInteger(parsed.values, "setup-ms")!;
  const errorEvery = optionalInteger(parsed.values, "error-every")!;
  const infoRequiresRender = optionalText(parsed.values, "info-requires-render")!;
  if (infoRequiresRender !== "true" && infoRequiresRender !== "false") {
    throw new UsageError('--info-requires-render must be "true" or "false"');
  }
  const timingShape = optionalText(parsed.values, "timing-shape")!;
  if (timingShape !== "current" && timingShape !== "legacy") {
    throw new UsageError('--timing-shape must be "current" or "legacy"');
  }

  const png = Buffer.from(PNG_BASE64, "base64");
  let firstRender = true;
  let renderCount = 0;
  let hasRendered = false;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);

      if (request.method !== "GET") {
        return text(405, `stub engine supports GET only, got ${request.method}`);
      }
      if (url.pathname === "/info") {
        if (infoRequiresRender === "true" && !hasRendered) {
          return text(503, "stub: /info requires a successful /render first");
        }
        return Response.json({ engine: name, version: "0.0.0-stub" });
      }
      if (url.pathname !== "/render") {
        return text(404, `unknown path ${url.pathname}`);
      }

      const card = url.searchParams.get("card");
      if (card === null || !isCardName(card)) {
        return text(400, `unknown or missing card "${card ?? ""}"; known cards: ${CARD_NAMES.join(", ")}`);
      }
      const nRaw = url.searchParams.get("n");
      if (nRaw === null || !/^-?\d+$/.test(nRaw) || !Number.isSafeInteger(Number(nRaw))) {
        return text(400, `missing or non-integer n "${nRaw ?? ""}"`);
      }

      renderCount += 1;
      hasRendered = true;
      if (errorEvery > 0 && renderCount % errorEvery === 0) {
        return text(500, `stub induced failure on render ${renderCount}`);
      }

      const cold = firstRender;
      firstRender = false;

      let setupMs = 0;
      if (cold) {
        const setupStartedAt = performance.now();
        await Bun.sleep(setupMsParameter);
        setupMs = performance.now() - setupStartedAt;
      }

      const simulatedRenderMs =
        renderMinMs + Math.random() * (renderMaxMs - renderMinMs);
      const renderStartedAt = performance.now();
      await Bun.sleep(simulatedRenderMs);
      const renderMs = performance.now() - renderStartedAt;

      const timing =
        timingShape === "legacy"
          ? { setupMs, renderMs, encodeMs: Math.round((1 + Math.random() * 2) * 1000) / 1000 }
          : { setupMs, renderMs };

      return new Response(png, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(png.byteLength),
          "x-og-timing": JSON.stringify(timing),
          "x-og-cold": cold ? "true" : "false",
        },
      });
    },
  });

  console.log(`stub engine "${name}" listening on http://127.0.0.1:${server.port}`);

  const shutdown = (): void => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function text(status: number, message: string): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

main();
