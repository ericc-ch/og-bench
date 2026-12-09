import type { TinyBrowser } from "@tinybrowser/wasm";
import { instantiate } from "@tinybrowser/wasm/instantiate";
import {
  createWorkersModules,
  createWorkersTransport,
  createWorkersWasi,
  instantiateWorkers,
} from "@tinybrowser/wasm/workers";
import coreWasm from "@tinybrowser/wasm/core.wasm";
import core2Wasm from "@tinybrowser/wasm/core2.wasm";
import core3Wasm from "@tinybrowser/wasm/core3.wasm";
import { CARD_HEIGHT, CARD_WIDTH, buildCard, isCardName, type CardName } from "../../../cards/index.ts";
import { toHtmlDocument } from "../../../cards/html.ts";
import avatarPng from "../../../assets/avatar.png";
import geistTtf from "../../../assets/Geist-Regular.ttf";

const ENGINE = "tinybrowser";
const VERSION = "0.0.19";
const PAGE_URL = "https://og.example/";

const FONT = new Uint8Array(geistTtf);
const AVATAR_DATA_URL = `data:image/png;base64,${toBase64(new Uint8Array(avatarPng))}`;

let browser: TinyBrowser | undefined;

type ParsedN = { readonly ok: true; readonly n: number } | { readonly ok: false; readonly reason: string };

type LoadedBrowser = { readonly browser: TinyBrowser; readonly cold: boolean; readonly setupMs: number };

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x2000));
  }
  return btoa(binary);
}

function textResponse(status: number, reason: string): Response {
  return new Response(reason, {
    status,
    headers: { "content-type": "text/plain;charset=utf-8" },
  });
}

function parseN(params: URLSearchParams): ParsedN {
  const raw = params.get("n");
  if (raw === null) {
    return { ok: false, reason: "missing n: /render?card=<name>&n=<integer>" };
  }
  if (!/^-?\d+$/.test(raw)) {
    return { ok: false, reason: `n must be an integer, got ${JSON.stringify(raw)}` };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, reason: `n is out of range: ${raw}` };
  }
  return { ok: true, n };
}

async function loadBrowser(): Promise<LoadedBrowser> {
  if (browser !== undefined) {
    return { browser, cold: false, setupMs: 0 };
  }
  const start = performance.now();
  const created = await instantiateWorkers({
    instantiate,
    modules: createWorkersModules({ core: coreWasm, core2: core2Wasm, core3: core3Wasm }),
    wasi: createWorkersWasi({ onStdout: () => {} }),
    transport: createWorkersTransport({ fetch }),
    fonts: [FONT],
  });
  const setupMs = performance.now() - start;
  browser = created;
  return { browser: created, cold: true, setupMs };
}

async function render(card: CardName, n: number): Promise<Response> {
  const { browser: engine, cold, setupMs } = await loadBrowser();
  const context = engine.createContext();
  const tab = context.openTab();
  const renderStart = performance.now();
  try {
    tab.setViewport(CARD_WIDTH, CARD_HEIGHT);
    const html = toHtmlDocument(buildCard(card, { n, avatarDataUrl: AVATAR_DATA_URL }));
    await tab.mount(PAGE_URL, html, { waitUntil: "load" });
    const png = await tab.screenshot({ width: CARD_WIDTH, height: CARD_HEIGHT });
    const renderMs = performance.now() - renderStart;
    return new Response(new Uint8Array(png), {
      headers: {
        "content-type": "image/png",
        "x-og-timing": JSON.stringify({ setupMs, renderMs, encodeMs: null }),
        "x-og-cold": String(cold),
      },
    });
  } finally {
    tab.dispose();
    context.dispose();
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/info") {
      return Response.json({ engine: ENGINE, version: VERSION });
    }
    if (url.pathname !== "/render") {
      return textResponse(404, `unknown path: ${url.pathname}`);
    }

    const card = url.searchParams.get("card");
    if (card === null) {
      return textResponse(400, "missing card: /render?card=<name>&n=<integer>");
    }
    if (!isCardName(card)) {
      return textResponse(400, `unknown card: ${JSON.stringify(card)}`);
    }
    const parsed = parseN(url.searchParams);
    if (!parsed.ok) {
      return textResponse(400, parsed.reason);
    }
    return render(card, parsed.n);
  },
};
