import init, { Renderer } from "@takumi-rs/wasm";
import wasmModule from "@takumi-rs/wasm/auto";
import { CARD_HEIGHT, CARD_WIDTH, buildCard, isCardName, type CardName } from "../../../cards/index.ts";
import { toHtmlDocument } from "../../../cards/html.ts";
import avatarPng from "../../../assets/avatar.png";
import geistTtf from "../../../assets/Geist-Regular.ttf";

const ENGINE = "takumi";
const VERSION = "2.22.1";

const FONT = new Uint8Array(geistTtf);
const AVATAR_DATA_URL = `data:image/png;base64,${toBase64(new Uint8Array(avatarPng))}`;

let renderer: Renderer | undefined;

type ParsedN = { readonly ok: true; readonly n: number } | { readonly ok: false; readonly reason: string };

type LoadedRenderer = { readonly renderer: Renderer; readonly cold: boolean; readonly setupMs: number };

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

async function loadRenderer(): Promise<LoadedRenderer> {
  if (renderer !== undefined) {
    return { renderer, cold: false, setupMs: 0 };
  }
  const start = performance.now();
  await init({ module_or_path: wasmModule });
  const created = new Renderer();
  await created.registerFont({ name: "Geist", data: FONT, weight: 400, style: "normal" });
  const setupMs = performance.now() - start;
  renderer = created;
  return { renderer: created, cold: true, setupMs };
}

async function render(card: CardName, n: number): Promise<Response> {
  const { renderer: engine, cold, setupMs } = await loadRenderer();
  const renderStart = performance.now();
  const html = toHtmlDocument(buildCard(card, { n, avatarDataUrl: AVATAR_DATA_URL }));
  const png = await engine.render(html, { width: CARD_WIDTH, height: CARD_HEIGHT });
  const renderMs = performance.now() - renderStart;
  return new Response(png, {
    headers: {
      "content-type": "image/png",
      "x-og-timing": JSON.stringify({ setupMs, renderMs, encodeMs: null }),
      "x-og-cold": String(cold),
    },
  });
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
