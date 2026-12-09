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
      name: "encode-ms-mode",
      placeholder: "<null|number>",
      kind: "text",
      defaultValue: "null",
      defaultText: "null",
      min: null,
      repeatable: false,
      description: "Report encodeMs as null or as a random 1..3 ms number",
    },
  ],
  notes: [
    "GET /render accepts the six card names from cards/index.ts and an integer n; anything else is 400.",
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
  const encodeMsMode = optionalText(parsed.values, "encode-ms-mode")!;
  if (encodeMsMode !== "null" && encodeMsMode !== "number") {
    throw new UsageError('--encode-ms-mode must be "null" or "number"');
  }

  const png = Buffer.from(PNG_BASE64, "base64");
  let firstRender = true;
  let renderCount = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);

      if (request.method !== "GET") {
        return text(405, `stub engine supports GET only, got ${request.method}`);
      }
      if (url.pathname === "/info") {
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

      const encodeMs =
        encodeMsMode === "number" ? Math.round((1 + Math.random() * 2) * 1000) / 1000 : null;

      return new Response(png, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(png.byteLength),
          "x-og-timing": JSON.stringify({ setupMs, renderMs, encodeMs }),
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
