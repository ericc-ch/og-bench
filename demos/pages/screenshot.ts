import { mkdir, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const root = import.meta.dir;
const distDir = join(root, "dist");
const assetsDir = join(root, "..", "..", "assets");

const PAGE_WIDTH = 1200;
const PAGE_HEIGHT = 630;

function requireExecutablePath(): string {
  const path = process.env["CHROMIUM_EXECUTABLE_PATH"];
  if (path === undefined || path === "") {
    throw new Error("CHROMIUM_EXECUTABLE_PATH must name the Chromium binary to drive");
  }
  return path;
}

async function fontFaceCss(): Promise<string> {
  const regular = await readFile(join(assetsDir, "Geist-Regular.ttf"));
  const bold = await readFile(join(assetsDir, "Geist-Bold.ttf"));
  return (
    `@font-face{font-family:"Geist";src:url(data:font/ttf;base64,${regular.toString("base64")}) format("truetype");font-weight:400;font-style:normal}` +
    `@font-face{font-family:"Geist";src:url(data:font/ttf;base64,${bold.toString("base64")}) format("truetype");font-weight:700;font-style:normal}`
  );
}

const outDir = process.argv[2];
if (outDir === undefined) {
  throw new Error("usage: bun run screenshot.ts <out-dir> [page-name ...]");
}
const only = new Set(process.argv.slice(3));

await mkdir(outDir, { recursive: true });
const css = await fontFaceCss();

const browser = await chromium.launch({ executablePath: requireExecutablePath() });
try {
  const context = await browser.newContext({
    viewport: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    deviceScaleFactor: 1,
  });
  await context.addInitScript((fontCss: string) => {
    const install = (): boolean => {
      if (document.head === null) {
        return false;
      }
      const style = document.createElement("style");
      style.textContent = fontCss;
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
  }, css);

  const pages = (await readdir(distDir))
    .filter((entry) => entry.endsWith(".html"))
    .map((entry) => basename(entry, ".html"))
    .filter((name) => only.size === 0 || only.has(name))
    .sort();

  for (const name of pages) {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(message.text());
      }
    });

    await page.goto(pathToFileURL(join(distDir, `${name}.html`)).href, { waitUntil: "load" });
    await page.waitForSelector('html[data-og-ready="true"]', { timeout: 10_000 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.screenshot({ path: join(outDir, `${name}.png`), type: "png" });
    await page.close();

    if (errors.length > 0) {
      throw new Error(`${name}: page reported errors:\n${errors.join("\n")}`);
    }
    console.log(`${name}.png`);
  }
} finally {
  await browser.close();
}
