/// <reference lib="dom" />

import { render, type Font } from "@cf-wasm/og/workerd";
import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName } from "../../../cards/index.ts";
import avatarPng from "../../../assets/avatar.png";
import geistRegularTtf from "../../../assets/Geist-Regular.ttf";
import geistBoldTtf from "../../../assets/Geist-Bold.ttf";

const ENGINE = "cf-wasm-og";
const ENGINE_VERSION = "0.5.0";

const FONTS: Font[] = [
  { name: "Geist", data: geistRegularTtf, weight: 400, style: "normal" },
  { name: "Geist", data: geistBoldTtf, weight: 700, style: "normal" },
];
const AVATAR_DATA_URL = `data:image/png;base64,${toBase64(new Uint8Array(avatarPng))}`;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function renderPng(
  element: unknown,
  width: number,
  height: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const { image } = await render(element as unknown as Parameters<typeof render>[0], {
    width,
    height,
    fonts: FONTS,
  }).asPng();
  return image;
}

function badRequest(reason: string): Response {
  return new Response(reason, {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function parseN(raw: string | null): number | null {
  if (raw === null || !/^-?\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/info") {
      if (request.method !== "GET") {
        return new Response("method not allowed", { status: 405 });
      }
      return new Response(JSON.stringify({ engine: ENGINE, version: ENGINE_VERSION }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname !== "/render") {
      return new Response("not found", { status: 404 });
    }
    if (request.method !== "GET") {
      return new Response("method not allowed", { status: 405 });
    }

    const cardName = url.searchParams.get("card");
    if (cardName === null) {
      return badRequest("missing card");
    }
    if (!isCardName(cardName)) {
      return badRequest(`unknown card: ${cardName}`);
    }
    const n = parseN(url.searchParams.get("n"));
    if (n === null) {
      return badRequest("missing or non-integer n");
    }

    const renderStart = performance.now();
    const element = buildCard(cardName, { n, avatarDataUrl: AVATAR_DATA_URL });
    const png = await renderPng(element, CARD_WIDTH, CARD_HEIGHT);
    const renderMs = performance.now() - renderStart;

    return new Response(png, {
      headers: {
        "content-type": "image/png",
        "cache-control": "no-store",
        "x-og-timing": JSON.stringify({ setupMs: 0, renderMs }),
        "x-og-cold": "false",
      },
    });
  },
};
