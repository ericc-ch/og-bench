// next/og decides between the edge and node builds at runtime from
// `process.env.NEXT_RUNTIME`, so importing `next/og` under workerd selects the
// node build. src/worker.ts imports the edge build directly instead. That edge
// build resolves its fallback font with
// `fetch(new URL("./Geist-Regular.ttf", import.meta.url))` at module scope,
// which rejects under Wrangler because `import.meta.url` is a `file:` URL.
// Replace it with a Wrangler `Data` import that points at the same
// assets/Geist-Regular.ttf the worker imports, so Wrangler emits the font
// once. The original file is left untouched; `index.edge.patched.js` is what
// src/worker.ts imports.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const engineDir = path.dirname(fileURLToPath(new URL(".", import.meta.url)));
const distDir = path.join(
  engineDir,
  "node_modules",
  "next",
  "dist",
  "compiled",
  "@vercel",
  "og",
);
const sourcePath = path.join(distDir, "index.edge.js");
const patchedPath = path.join(distDir, "index.edge.patched.js");
const declarationPath = path.join(distDir, "index.edge.patched.d.ts");
const fontSource = path.join(engineDir, "..", "..", "assets", "Geist-Regular.ttf");

const fontRelative = path.relative(distDir, fontSource).split(path.sep).join("/");
const fontSpecifier = fontRelative.startsWith(".") ? fontRelative : `./${fontRelative}`;

const fallbackFontPattern =
  /var fallbackFont = fetch\(\s*new URL\("\.\/Geist-Regular\.ttf", import\.meta\.url\)\s*\)\.then\(\(res\) => res\.arrayBuffer\(\)\);/;

const source = readFileSync(sourcePath, "utf8");
const matches = source.match(new RegExp(fallbackFontPattern, "g")) ?? [];
if (matches.length !== 1) {
  throw new Error(
    `${sourcePath} has ${matches.length} fallback-font fetch sites, expected 1. ` +
      "The compiled @vercel/og edge build changed; update scripts/patch.mjs.",
  );
}

const patched = source.replace(
  fallbackFontPattern,
  `import __ogBenchFallbackFont from ${JSON.stringify(fontSpecifier)};\nvar fallbackFont = Promise.resolve(__ogBenchFallbackFont);`,
);

writeFileSync(patchedPath, patched);
writeFileSync(declarationPath, 'export * from "./index.edge.js";\n');

console.log(`patched ${path.relative(engineDir, patchedPath)}`);
