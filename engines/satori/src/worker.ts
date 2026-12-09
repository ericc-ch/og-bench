/// <reference lib="dom" />

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import satori, { init, type Font } from "satori/standalone";
import { html as htmlToSatoriTree } from "satori-html";
import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName } from "../../../cards/index.ts";
import avatarPng from "../../../assets/avatar.png";
import geistRegularTtf from "../../../assets/Geist-Regular.ttf";
import geistBoldTtf from "../../../assets/Geist-Bold.ttf";
import layoutWasm from "satori/yoga.wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";

const ENGINE = "satori";
const ENGINE_VERSION = "0.32.0";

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

function unprocessable(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  return new Response(message, {
    status: 422,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response("method not allowed", {
    status: 405,
    headers: { allow, "content-type": "text/plain; charset=utf-8" },
  });
}

function parseN(raw: string | null): number | null {
  if (raw === null || !/^-?\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

// The one render path after setup: /render builds a card tree and /html gets
// its tree from satori-html, then both go through the same satori + resvg
// rasterization. The builder runs after renderStart so the conversion or the
// card build is part of renderMs, exactly like every other engine.
async function renderTree(build: () => unknown): Promise<Response> {
  const setupStart = performance.now();
  const currentSetup = getOrStartSetup();
  await currentSetup.promise;
  const setupMs = currentSetup.startedHere ? performance.now() - setupStart : 0;

  const renderStart = performance.now();
  const element = build();
  const svg = await satori(element as unknown as Parameters<typeof satori>[0], {
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    fonts: FONTS,
  });
  const resvg = new Resvg(svg, { fitTo: { mode: "original" } });
  const rendered = resvg.render();
  // resvg-wasm copies the PNG into a fresh ArrayBuffer; the DOM BodyInit type
  // requires the narrower Uint8Array<ArrayBuffer>.
  const png = rendered.asPng() as Uint8Array<ArrayBuffer>;
  rendered.free();
  resvg.free();
  const renderMs = performance.now() - renderStart;

  return new Response(png, {
    headers: {
      "content-type": "image/png",
      "cache-control": "no-store",
      "x-og-timing": JSON.stringify({ setupMs, renderMs }),
      "x-og-cold": String(currentSetup.startedHere),
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/info") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      return new Response(JSON.stringify({ engine: ENGINE, version: ENGINE_VERSION }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname === "/html") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      const html = await request.text();
      if (html.length === 0) {
        return badRequest("empty body: POST a full HTML document as UTF-8");
      }
      // Satori has no HTML parser. satori-html turns the document into a Satori
      // element tree; an unsupported document is a reportable 422, not a bug.
      try {
        return await renderTree(() => htmlToSatoriTree(html));
      } catch (error) {
        return unprocessable(error);
      }
    }

    if (url.pathname !== "/render") {
      return new Response("not found", { status: 404 });
    }
    if (request.method !== "GET") {
      return methodNotAllowed("GET");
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

    return renderTree(() => buildCard(cardName, { n, avatarDataUrl: AVATAR_DATA_URL }));
  },
};
