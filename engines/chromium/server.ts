import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { toHtmlDocument } from "../../cards/html.ts";
import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName, type CardName } from "../../cards/index.ts";

const PORT = 8800;
const HOST = "127.0.0.1";

const AVATAR_URL = new URL("../../assets/avatar.png", import.meta.url);
const FONT_URL = new URL("../../assets/Geist-Regular.ttf", import.meta.url);

const playwrightRequire = createRequire(import.meta.url);
const PLAYWRIGHT_VERSION = (playwrightRequire("playwright/package.json") as { version: string }).version;

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function requireExecutablePath(): string {
  const path = process.env["CHROMIUM_EXECUTABLE_PATH"];
  if (path === undefined || path === "") {
    throw new Error("CHROMIUM_EXECUTABLE_PATH is not set; it must name the Chromium binary to drive");
  }
  return path;
}

interface Engine {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly avatarDataUrl: string;
  readonly fontFaceCss: string;
  readonly setupMs: number;
}

function fontFaceCss(font: Buffer): string {
  return `@font-face{font-family:"Geist";src:url(data:font/ttf;base64,${font.toString("base64")}) format("truetype");font-weight:400;font-style:normal}`;
}

async function startEngine(): Promise<Engine> {
  const started = performance.now();
  const avatar = await readFile(AVATAR_URL);
  const font = await readFile(FONT_URL);
  const browser = await chromium.launch({ executablePath: requireExecutablePath() });
  const context = await browser.newContext({
    viewport: { width: CARD_WIDTH, height: CARD_HEIGHT },
    deviceScaleFactor: 1,
  });
  return {
    browser,
    context,
    avatarDataUrl: `data:image/png;base64,${avatar.toString("base64")}`,
    fontFaceCss: fontFaceCss(font),
    setupMs: round(performance.now() - started),
  };
}

let enginePromise: Promise<Engine> | undefined;
let setupClaimed = false;

function engine(): Promise<Engine> {
  enginePromise ??= startEngine();
  return enginePromise;
}

// One browser per process. The first render request reports the startup launch
// as its setup cost; every later request reports setupMs 0.
function claimSetup(): boolean {
  const isCold = !setupClaimed;
  setupClaimed = true;
  return isCold;
}

type ParsedRequest =
  | { readonly ok: true; readonly card: CardName; readonly n: number }
  | { readonly ok: false; readonly reason: string };

function badRequest(response: ServerResponse, reason: string): void {
  response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
  response.end(`${reason}\n`);
}

function parseRequest(url: URL): ParsedRequest {
  const card = url.searchParams.get("card");
  if (card === null) {
    return { ok: false, reason: "missing card" };
  }
  if (!isCardName(card)) {
    return { ok: false, reason: `unknown card: ${card}` };
  }
  const n = url.searchParams.get("n");
  if (n === null) {
    return { ok: false, reason: "missing n" };
  }
  if (!/^-?\d+$/.test(n)) {
    return { ok: false, reason: `n must be an integer, got ${JSON.stringify(n)}` };
  }
  const value = Number(n);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, reason: `n is out of range: ${n}` };
  }
  return { ok: true, card, n: value };
}

interface Rendered {
  readonly png: Buffer;
  readonly renderMs: number;
}

async function renderPng(instance: Engine, card: CardName, n: number): Promise<Rendered> {
  const html = toHtmlDocument(buildCard(card, { n, avatarDataUrl: instance.avatarDataUrl }));
  const page = await instance.context.newPage();
  try {
    const started = performance.now();
    await page.setContent(html, { waitUntil: "load" });
    await page.addStyleTag({ content: instance.fontFaceCss });
    await page.evaluate(async () => {
      await document.fonts.load('16px "Geist"');
      await document.fonts.ready;
    });
    const png = await page.screenshot({
      type: "png",
      clip: { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT },
    });
    return { png, renderMs: round(performance.now() - started) };
  } finally {
    await page.close();
  }
}

async function handleRender(url: URL, response: ServerResponse): Promise<void> {
  const parsed = parseRequest(url);
  if (!parsed.ok) {
    badRequest(response, parsed.reason);
    return;
  }

  const isCold = claimSetup();

  const instance = await engine();
  const { png, renderMs } = await renderPng(instance, parsed.card, parsed.n);

  response.writeHead(200, {
    "content-type": "image/png",
    "content-length": png.length,
    "x-og-timing": JSON.stringify({
      setupMs: isCold ? instance.setupMs : 0,
      renderMs,
      encodeMs: null,
    }),
    "x-og-cold": isCold ? "true" : "false",
  });
  response.end(png);
}

function handleInfo(response: ServerResponse): void {
  const body = JSON.stringify({ engine: "chromium", version: PLAYWRIGHT_VERSION });
  response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  response.end(body);
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);
  if (request.method !== "GET") {
    response.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET" });
    response.end("method not allowed\n");
    return;
  }
  if (url.pathname === "/render") {
    await handleRender(url, response);
    return;
  }
  if (url.pathname === "/info") {
    handleInfo(response);
    return;
  }
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("not found\n");
}

const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    console.error(`render failed: ${String(error)}`);
    if (!response.headersSent) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    }
    response.end(`${String(error)}\n`);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`chromium engine listening on http://${HOST}:${PORT}`);
  engine().catch((error: unknown) => {
    console.error(`engine setup failed: ${String(error)}`);
  });
});

function shutdown(): void {
  server.close();
  if (enginePromise !== undefined) {
    enginePromise
      .then((instance) => instance.browser.close())
      .catch(() => undefined)
      .finally(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
