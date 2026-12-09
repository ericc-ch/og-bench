import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { toHtmlDocument } from "../../cards/html.ts";
import { buildCard, CARD_HEIGHT, CARD_WIDTH, isCardName, type CardName } from "../../cards/index.ts";

const PORT = 8800;
const HOST = "127.0.0.1";

// The document is served as a real navigation to the same URL tinybrowser mounts
// at. setContent would document.write into about:blank, which drops the Geist
// style the context init script installs at document start.
const PAGE_URL = "https://og.example/";
// Demos inline whole libraries, so /html must accept multi-megabyte documents.
// 64 MiB is far above the largest demo and still bounds memory; above it the
// request is rejected with 413 instead of buffering unbounded input.
const MAX_HTML_BYTES = 64 * 1024 * 1024;

const AVATAR_URL = new URL("../../assets/avatar.png", import.meta.url);
const FONT_REGULAR_URL = new URL("../../assets/Geist-Regular.ttf", import.meta.url);
const FONT_BOLD_URL = new URL("../../assets/Geist-Bold.ttf", import.meta.url);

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
  readonly setupMs: number;
}

function fontFaceCss(regular: Buffer, bold: Buffer): string {
  return (
    `@font-face{font-family:"Geist";src:url(data:font/ttf;base64,${regular.toString("base64")}) format("truetype");font-weight:400;font-style:normal}` +
    `@font-face{font-family:"Geist";src:url(data:font/ttf;base64,${bold.toString("base64")}) format("truetype");font-weight:700;font-style:normal}`
  );
}

async function startEngine(): Promise<Engine> {
  const started = performance.now();
  const avatar = await readFile(AVATAR_URL);
  const regular = await readFile(FONT_REGULAR_URL);
  const bold = await readFile(FONT_BOLD_URL);
  const browser = await chromium.launch({ executablePath: requireExecutablePath() });
  const context = await browser.newContext({
    viewport: { width: CARD_WIDTH, height: CARD_HEIGHT },
    deviceScaleFactor: 1,
  });
  await context.addInitScript(installFontFaces, fontFaceCss(regular, bold));
  return {
    browser,
    context,
    avatarDataUrl: `data:image/png;base64,${avatar.toString("base64")}`,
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

async function withPage<T>(context: BrowserContext, run: (page: Page) => Promise<T>): Promise<T> {
  const page = await context.newPage();
  try {
    return await run(page);
  } finally {
    await page.close();
  }
}

// Runs in every page before its own scripts, so script-driven layout (Mermaid
// measuring labels) sees Geist exactly like the workerd engines, which register
// Geist before the page exists.
function installFontFaces(css: string): void {
  const install = (): boolean => {
    if (document.head === null) {
      return false;
    }
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    return true;
  };
  if (install()) {
    return;
  }
  const observer = new MutationObserver(() => {
    if (install()) {
      observer.disconnect();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
}

type Readiness = "load" | "og-ready";

const OG_READY_TIMEOUT_MS = 10_000;

class NotReadyError extends Error {}

async function capturePng(page: Page, html: string, readiness: Readiness): Promise<Buffer> {
  await page.route(PAGE_URL, (route) =>
    route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }),
  );
  await page.goto(PAGE_URL, { waitUntil: "load" });
  switch (readiness) {
    case "load":
      break;
    case "og-ready":
      try {
        await page.waitForFunction(() => document.documentElement.dataset["ogReady"] === "true", null, {
          timeout: OG_READY_TIMEOUT_MS,
        });
      } catch {
        throw new NotReadyError(`page did not set data-og-ready="true" within ${OG_READY_TIMEOUT_MS} ms`);
      }
      break;
  }
  await page.evaluate(async () => {
    await document.fonts.load('400 16px "Geist"');
    await document.fonts.load('700 16px "Geist"');
    await document.fonts.ready;
  });
  return page.screenshot({
    type: "png",
    clip: { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT },
  });
}

// One page per request, from creation to close, is the whole render cost. The
// builder runs after the clock starts and /render and /html share this path;
// only the document source differs.
async function renderDocument(instance: Engine, buildHtml: () => string, readiness: Readiness): Promise<Rendered> {
  const started = performance.now();
  const png = await withPage(instance.context, (page) => capturePng(page, buildHtml(), readiness));
  return { png, renderMs: round(performance.now() - started) };
}

async function renderPng(instance: Engine, card: CardName, n: number): Promise<Rendered> {
  return renderDocument(instance, () =>
    toHtmlDocument(buildCard(card, { n, avatarDataUrl: instance.avatarDataUrl })),
    "load",
  );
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

type BodyResult =
  | { readonly ok: true; readonly html: string }
  | { readonly ok: false; readonly status: number; readonly reason: string };

// Reads the whole request body as UTF-8. Chunks above the cap are discarded
// while the rest of the body drains, so the client gets a clean 413.
function readHtmlBody(request: IncomingMessage): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer) => {
      if (tooLarge) {
        return;
      }
      bytes += chunk.byteLength;
      if (bytes > MAX_HTML_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) {
        resolve({
          ok: false,
          status: 413,
          reason: `body exceeds ${MAX_HTML_BYTES} bytes`,
        });
        return;
      }
      resolve({ ok: true, html: Buffer.concat(chunks).toString("utf8") });
    });
    request.on("error", reject);
  });
}

// Same page lifetime as /render (fresh page navigated to PAGE_URL, Geist installed by the context init
// script, fonts.ready, 1200x630 clip), plus the og-ready wait after load.
async function handleHtml(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readHtmlBody(request);
  if (!body.ok) {
    response.writeHead(body.status, { "content-type": "text/plain; charset=utf-8" });
    response.end(`${body.reason}\n`);
    return;
  }
  if (body.html.length === 0) {
    badRequest(response, "empty body: POST a full HTML document as UTF-8");
    return;
  }

  const isCold = claimSetup();

  const instance = await engine();
  let rendered: Rendered;
  try {
    rendered = await renderDocument(instance, () => body.html, "og-ready");
  } catch (error) {
    if (error instanceof NotReadyError) {
      response.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
      response.end(`${error.message}\n`);
      return;
    }
    throw error;
  }
  const { png, renderMs } = rendered;

  response.writeHead(200, {
    "content-type": "image/png",
    "content-length": png.length,
    "x-og-timing": JSON.stringify({
      setupMs: isCold ? instance.setupMs : 0,
      renderMs,
    }),
    "x-og-cold": isCold ? "true" : "false",
  });
  response.end(png);
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);

  if (url.pathname === "/html") {
    if (request.method !== "POST") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "POST" });
      response.end("method not allowed\n");
      return;
    }
    await handleHtml(request, response);
    return;
  }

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
