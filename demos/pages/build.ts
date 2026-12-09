import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";

const root = import.meta.dir;
const sourceDir = join(root, "src");
const distDir = join(root, "dist");

const MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

const IMPORT_RE = /@import\s+(?:url\(\s*)?["']?([^"')\s]+)["']?\s*\)?\s*;/g;
const URL_RE = /url\(([^)]+)\)/g;
const FONT_FALLBACK_RE = /,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const STYLE_TAG_RE = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
const VOID_TAG_RE = /<(link|img)\b([^>]*?)\/?>/gi;
const ATTR_RE = /\b([a-z-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;

type TagKind = "script" | "style" | "link" | "img";

interface TagMatch {
  readonly index: number;
  readonly length: number;
  readonly raw: string;
  readonly kind: TagKind;
  readonly attrs: string;
  readonly body: string;
}

function findTags(html: string): TagMatch[] {
  const tags: TagMatch[] = [];
  for (const match of html.matchAll(SCRIPT_TAG_RE)) {
    tags.push({ index: match.index, length: match[0].length, raw: match[0], kind: "script", attrs: match[1] ?? "", body: match[2] ?? "" });
  }
  for (const match of html.matchAll(STYLE_TAG_RE)) {
    tags.push({ index: match.index, length: match[0].length, raw: match[0], kind: "style", attrs: match[1] ?? "", body: match[2] ?? "" });
  }
  for (const match of html.matchAll(VOID_TAG_RE)) {
    const kind = (match[1] ?? "").toLowerCase();
    if (kind !== "link" && kind !== "img") {
      continue;
    }
    tags.push({ index: match.index, length: match[0].length, raw: match[0], kind, attrs: match[2] ?? "", body: "" });
  }
  return tags.sort((left, right) => left.index - right.index);
}

function isInlined(url: string): boolean {
  return /^(?:data:|#)/i.test(url);
}

function isRemote(url: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
}

function resolveLocal(specifier: string, baseDir: string): string {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return resolve(baseDir, specifier);
  }
  return Bun.resolveSync(specifier, baseDir);
}

async function dataUrl(path: string): Promise<string> {
  const mime = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
  const bytes = await readFile(path);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function inlineCssText(css: string, baseDir: string): Promise<string> {
  let expanded = "";
  let cursor = 0;
  for (const match of css.matchAll(IMPORT_RE)) {
    const specifier = match[1];
    if (specifier === undefined) {
      continue;
    }
    expanded += css.slice(cursor, match.index);
    expanded += await inlineCssFile(resolveLocal(specifier, baseDir));
    cursor = match.index + match[0].length;
  }
  expanded += css.slice(cursor);

  const withoutFallbacks = expanded.replace(FONT_FALLBACK_RE, "");

  let rewritten = "";
  cursor = 0;
  for (const match of withoutFallbacks.matchAll(URL_RE)) {
    const raw = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    rewritten += withoutFallbacks.slice(cursor, match.index);
    if (isInlined(raw)) {
      rewritten += `url(${JSON.stringify(raw)})`;
    } else if (isRemote(raw)) {
      throw new Error(`external asset in CSS: ${raw}`);
    } else {
      rewritten += `url(${JSON.stringify(await dataUrl(resolve(baseDir, raw)))})`;
    }
    cursor = match.index + match[0].length;
  }
  rewritten += withoutFallbacks.slice(cursor);
  return rewritten;
}

async function inlineCssFile(path: string): Promise<string> {
  return inlineCssText(await readFile(path, "utf8"), dirname(path));
}

function attribute(attrs: string, name: string): string | null {
  for (const match of attrs.matchAll(ATTR_RE)) {
    if ((match[1] ?? "").toLowerCase() === name) {
      return match[3] ?? match[4] ?? match[5] ?? "";
    }
  }
  return null;
}

async function inlineTag(name: string, tag: TagMatch): Promise<string> {
  switch (tag.kind) {
    case "script": {
      const src = attribute(tag.attrs, "src");
      if (src === null) {
        return tag.raw;
      }
      if (isRemote(src)) {
        throw new Error(`${name}: external script: ${src}`);
      }
      const body = await readFile(resolveLocal(src, sourceDir), "utf8");
      if (/<\/script/i.test(body)) {
        throw new Error(`${name}: ${src} contains a closing script tag and cannot be inlined as text`);
      }
      const attrs = tag.attrs.replace(/\s+src\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
      return `<script${attrs}>${body}</script>`;
    }
    case "style":
      return `<style${tag.attrs}>${await inlineCssText(tag.body, sourceDir)}</style>`;
    case "link": {
      const href = attribute(tag.attrs, "href");
      if (href === null || attribute(tag.attrs, "rel")?.toLowerCase() !== "stylesheet") {
        throw new Error(`${name}: unsupported link element: ${tag.raw}`);
      }
      if (isRemote(href)) {
        throw new Error(`${name}: external stylesheet: ${href}`);
      }
      return `<style>${await inlineCssFile(resolveLocal(href, sourceDir))}</style>`;
    }
    case "img": {
      const src = attribute(tag.attrs, "src");
      if (src === null || isInlined(src)) {
        return tag.raw;
      }
      if (isRemote(src)) {
        throw new Error(`${name}: external image: ${src}`);
      }
      const url = await dataUrl(resolveLocal(src, sourceDir));
      return `<img${tag.attrs.replace(/\bsrc\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i, `src="${url}"`)}>`;
    }
  }
}

async function buildPage(name: string): Promise<number> {
  const source = await readFile(join(sourceDir, `${name}.html`), "utf8");

  let html = "";
  let cursor = 0;
  for (const tag of findTags(source)) {
    html += source.slice(cursor, tag.index);
    html += await inlineTag(name, tag);
    cursor = tag.index + tag.length;
  }
  html += source.slice(cursor);

  await writeFile(join(distDir, `${name}.html`), html);
  return Buffer.byteLength(html);
}

await mkdir(distDir, { recursive: true });
const entries = (await readdir(sourceDir)).filter((entry) => entry.endsWith(".html")).sort();
for (const entry of entries) {
  const name = entry.slice(0, -".html".length);
  const bytes = await buildPage(name);
  console.log(`${name}.html ${(bytes / 1024).toFixed(1)} KiB`);
}
