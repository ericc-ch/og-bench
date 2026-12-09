/// <reference lib="dom" />

import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName } from "../../../cards/index.ts";
import avatarPng from "../../../assets/avatar.png";
import geist from "../../../assets/Geist-Regular.ttf";
import { ImageResponse } from "../node_modules/next/dist/compiled/@vercel/og/index.edge.patched.js";

const ENGINE = "next-og";
const ENGINE_VERSION = "16.5.1";

const FONTS = [{ name: "Geist", data: geist, weight: 400 as const, style: "normal" as const }];

// A one-time first-request render. The compiled edge build starts its wasm
// initialization at module scope; this render awaits that work and registers
// the benchmark font, so the cost is reported as setup instead of leaking into
// renderMs.
const SETUP_ELEMENT = {
  type: "div",
  props: {
    style: {
      display: "flex",
      width: 16,
      height: 16,
      fontFamily: "Geist",
      fontSize: 12,
      background: "#000",
      color: "#fff",
    },
    children: "W",
  },
} as const;

let avatarDataUrl: string | null = null;

function getAvatarDataUrl(): string {
  if (avatarDataUrl === null) {
    avatarDataUrl = `data:image/png;base64,${toBase64(new Uint8Array(avatarPng))}`;
  }
  return avatarDataUrl;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function renderPng(element: unknown, width: number, height: number): Promise<ArrayBuffer> {
  const image = new ImageResponse(
    element as unknown as ConstructorParameters<typeof ImageResponse>[0],
    { width, height, fonts: FONTS },
  );
  return image.arrayBuffer();
}

interface Setup {
  readonly promise: Promise<void>;
  /** True when this call created the setup promise, so this request did the work. */
  readonly startedHere: boolean;
}

let setup: Setup | null = null;

function getOrStartSetup(): Setup {
  if (setup === null) {
    const promise = (async () => {
      await renderPng(SETUP_ELEMENT, 16, 16);
    })();
    setup = { promise, startedHere: true };
    return setup;
  }
  return { promise: setup.promise, startedHere: false };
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

    const setupStart = performance.now();
    const currentSetup = getOrStartSetup();
    await currentSetup.promise;
    const setupMs = currentSetup.startedHere ? performance.now() - setupStart : 0;

    const element = buildCard(cardName, { n, avatarDataUrl: getAvatarDataUrl() });

    const renderStart = performance.now();
    const png = await renderPng(element, CARD_WIDTH, CARD_HEIGHT);
    const renderMs = performance.now() - renderStart;

    return new Response(png, {
      headers: {
        "content-type": "image/png",
        "cache-control": "no-store",
        "x-og-timing": JSON.stringify({ setupMs, renderMs, encodeMs: null }),
        "x-og-cold": String(currentSetup.startedHere),
      },
    });
  },
};
