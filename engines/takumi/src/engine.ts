import init, { Renderer, type RendererOptions } from "@takumi-rs/wasm";
import wasmModule from "@takumi-rs/wasm/auto";
import { CARD_HEIGHT, CARD_WIDTH, buildCard, isCardName } from "../../../cards/index.ts";
import { toHtmlDocument } from "../../../cards/html.ts";
import avatarPng from "../../../assets/avatar.png";
import geistRegularTtf from "../../../assets/Geist-Regular.ttf";
import geistBoldTtf from "../../../assets/Geist-Bold.ttf";

const VERSION = "2.22.1";

const FONT_REGULAR = new Uint8Array(geistRegularTtf);
const FONT_BOLD = new Uint8Array(geistBoldTtf);
const AVATAR_DATA_URL = `data:image/png;base64,${toBase64(new Uint8Array(avatarPng))}`;

// Every cross-request cache off: `maxBytes: 0` leaves the shared pool empty,
// and `images`/`glyphs` stop decoded images, SVG rasters and glyph masks being
// kept for the next render. Fonts from registerFont are not a per-render cache
// and stay registered, so rendering is still possible.
export const CACHE_OFF: RendererOptions["cache"] = {
  maxBytes: 0,
  images: "none",
  glyphs: "none",
};

let renderer: Renderer | undefined;

type ParsedN = { readonly ok: true; readonly n: number } | { readonly ok: false; readonly reason: string };

type LoadedRenderer = { readonly renderer: Renderer; readonly cold: boolean; readonly setupMs: number };

export interface TakumiEngine {
  readonly id: string;
  /** Renderer cache options; omitted means the @takumi-rs/wasm default. */
  readonly cache?: RendererOptions["cache"];
}

export interface Worker {
  fetch(request: Request): Promise<Response>;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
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

async function loadRenderer(engine: TakumiEngine): Promise<LoadedRenderer> {
  if (renderer !== undefined) {
    return { renderer, cold: false, setupMs: 0 };
  }
  const start = performance.now();
  await init({ module_or_path: wasmModule });
  const created = new Renderer(engine.cache === undefined ? undefined : { cache: engine.cache });
  await created.registerFont({ name: "Geist", data: FONT_REGULAR, weight: 400, style: "normal" });
  await created.registerFont({ name: "Geist", data: FONT_BOLD, weight: 700, style: "normal" });
  const setupMs = performance.now() - start;
  renderer = created;
  return { renderer: created, cold: true, setupMs };
}

export function createEngine(engine: TakumiEngine): Worker {
  // The one render path: /render builds the card document and /html supplies
  // its own document, then both go through the same renderer call. The builder
  // runs after renderStart so building the card document is part of renderMs.
  async function renderDocument(buildHtml: () => string): Promise<Response> {
    const { renderer: instance, cold, setupMs } = await loadRenderer(engine);
    const renderStart = performance.now();
    const png = await instance.render(buildHtml(), { width: CARD_WIDTH, height: CARD_HEIGHT });
    const renderMs = performance.now() - renderStart;
    return new Response(png, {
      headers: {
        "content-type": "image/png",
        "x-og-timing": JSON.stringify({ setupMs, renderMs }),
        "x-og-cold": String(cold),
      },
    });
  }

  function unprocessable(error: unknown): Response {
    const message = error instanceof Error ? error.message : String(error);
    return textResponse(422, message);
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);

      if (url.pathname === "/info") {
        return Response.json({ engine: engine.id, version: VERSION });
      }

      if (url.pathname === "/html") {
        if (request.method !== "POST") {
          return new Response("method not allowed", {
            status: 405,
            headers: { allow: "POST", "content-type": "text/plain;charset=utf-8" },
          });
        }
        const html = await request.text();
        if (html.length === 0) {
          return textResponse(400, "empty body: POST a full HTML document as UTF-8");
        }
        try {
          return await renderDocument(() => html);
        } catch (error) {
          return unprocessable(error);
        }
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
      return renderDocument(() =>
        toHtmlDocument(buildCard(card, { n: parsed.n, avatarDataUrl: AVATAR_DATA_URL })),
      );
    },
  };
}
