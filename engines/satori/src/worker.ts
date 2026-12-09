/// <reference lib="dom" />

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import satori, { init, type Font } from "satori/standalone";
import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName } from "../../../cards/index.ts";
import avatarPng from "../../../assets/avatar.png";
import geist from "../../../assets/Geist-Regular.ttf";
import layoutWasm from "satori/yoga.wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";

const ENGINE = "satori";
const ENGINE_VERSION = "0.32.0";

const FONT: Font = { name: "Geist", data: geist, weight: 400, style: "normal" };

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

interface Setup {
  readonly promise: Promise<void>;
  /** True when this call created the setup promise, so this request did the work. */
  readonly startedHere: boolean;
}

let setup: Setup | null = null;

function getOrStartSetup(): Setup {
  if (setup === null) {
    const promise = (async () => {
      await init(layoutWasm);
      await initWasm(resvgWasm);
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
    const svg = await satori(element as unknown as Parameters<typeof satori>[0], {
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      fonts: [FONT],
    });
    const resvg = new Resvg(svg, { fitTo: { mode: "original" } });
    const rendered = resvg.render();
    const renderMs = performance.now() - renderStart;

    const encodeStart = performance.now();
    // resvg-wasm copies the PNG into a fresh ArrayBuffer; the DOM BodyInit type
    // requires the narrower Uint8Array<ArrayBuffer>.
    const png = rendered.asPng() as Uint8Array<ArrayBuffer>;
    rendered.free();
    resvg.free();
    const encodeMs = performance.now() - encodeStart;

    return new Response(png, {
      headers: {
        "content-type": "image/png",
        "cache-control": "no-store",
        "x-og-timing": JSON.stringify({ setupMs, renderMs, encodeMs }),
        "x-og-cold": String(currentSetup.startedHere),
      },
    });
  },
};
