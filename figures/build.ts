import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import pixelmatch from "pixelmatch";
import { chromium } from "playwright";
import { PNG } from "pngjs";

// Same comparison parameters as runner/fidelity/compare.ts, so the highlighted
// pixels are exactly the pixels the fidelity table counts.
const THRESHOLD = 0.1;
const INCLUDE_ANTI_ALIASING = true;
const DIFF_RGB: [number, number, number] = [255, 0, 170];
const BASE_SATURATION = 0.25;

const CARDS = ["text", "gradient", "shadow", "avatar", "svg", "long"] as const;
const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];

type Role = "reference" | "subject" | "other";

interface Engine {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
}

const ENGINES: readonly Engine[] = [
  { id: "chromium", name: "Chromium", role: "reference" },
  { id: "tinybrowser", name: "tinybrowser", role: "subject" },
  { id: "takumi-nocache", name: "Takumi", role: "other" },
  { id: "satori", name: "Satori", role: "other" },
  { id: "vercel-og", name: "@vercel/og", role: "other" },
];

const FIDELITY_ENGINES = ["tinybrowser", "takumi-nocache", "satori"] as const;
const FIGURE_WIDTH = 1200;
const FIGURE_HEIGHT = 900;
const DEMO_ENGINES = ["chromium", "tinybrowser", "takumi", "satori"] as const;

const USAGE = `Usage: bun run build.ts --run DIR --speed DIR --out DIR [--gallery DIR --demo-tinybrowser LABEL]

  --run DIR               bench results directory (summary.json, png/, fidelity/)
  --speed DIR             summarized warm + cold run on bare workerd, every card
  --out DIR               where figures are written
  --gallery DIR           demo gallery directory (demos/runner output)
  --demo-tinybrowser TEXT the tinybrowser build the gallery used, shown on demo figures
  --bidi-before FILE      wptreport of webdriver/tests/bidi before a change
  --bidi-after FILE       wptreport of webdriver/tests/bidi after it
  --bidi-before-name TEXT label for the before run
  --bidi-after-name TEXT  label for the after run
  --bidi-title TEXT       title of the BiDi figure

Needs CHROMIUM_EXECUTABLE_PATH to screenshot the figures.`;

interface Options {
  readonly run: string;
  readonly speed: string;
  readonly out: string;
  readonly gallery: string | null;
  readonly demoTinybrowser: string | null;
  readonly bidi: BidiOptions | null;
}

interface BidiOptions {
  readonly before: string;
  readonly after: string;
  readonly beforeName: string;
  readonly afterName: string;
  readonly title: string;
}

function parseOptions(argv: readonly string[]): Options {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !flag.startsWith("--")) {
      throw new Error(`invalid arguments\n\n${USAGE}`);
    }
    flags.set(flag.slice(2), value);
  }
  const run = flags.get("run");
  const speed = flags.get("speed");
  const out = flags.get("out");
  if (run === undefined || speed === undefined || out === undefined) {
    throw new Error(`--run, --speed and --out are required\n\n${USAGE}`);
  }
  const gallery = flags.get("gallery") ?? null;
  const demoTinybrowser = flags.get("demo-tinybrowser") ?? null;
  if ((gallery === null) !== (demoTinybrowser === null)) {
    throw new Error(`--gallery and --demo-tinybrowser go together\n\n${USAGE}`);
  }
  const bidiFlags = ["bidi-before", "bidi-after", "bidi-before-name", "bidi-after-name", "bidi-title"].map((name) => flags.get(name));
  let bidi: BidiOptions | null = null;
  if (bidiFlags.some((value) => value !== undefined)) {
    const [before, after, beforeName, afterName, title] = bidiFlags;
    if (before === undefined || after === undefined || beforeName === undefined || afterName === undefined || title === undefined) {
      throw new Error(`the --bidi-* flags go together\n\n${USAGE}`);
    }
    bidi = { before: resolve(before), after: resolve(after), beforeName, afterName, title };
  }
  return { run: resolve(run), speed: resolve(speed), out: resolve(out), gallery: gallery === null ? null : resolve(gallery), demoTinybrowser, bidi };
}

interface Stat {
  readonly p50: number;
  readonly p99: number;
}

interface Summary {
  readonly generatedAt: string;
  readonly environment: { readonly host: { readonly cpuModel: string; readonly platform: string } };
  readonly infos: readonly { readonly engine: string; readonly version: string }[];
  readonly warm: {
    readonly groups: readonly { readonly engine: string; readonly card: string; readonly samples: number; readonly wallMs: Stat }[];
  };
  readonly cold: {
    readonly groups: readonly { readonly engine: string; readonly card: string | null; readonly samples: number; readonly spawnToPngMs: Stat }[];
  };
  readonly size: {
    readonly engines: readonly { readonly engine: string; readonly status: string; readonly totalRawBytes: number }[];
  };
  readonly fidelity: {
    readonly engines: readonly {
      readonly engine: string;
      readonly cards: readonly { readonly card: string; readonly mismatchedPixels: number; readonly mismatchRatio: number; readonly ssim: number; readonly error: string | null }[];
    }[];
  };
}

function engine(id: string): Engine {
  const found = ENGINES.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`unknown engine ${id}`);
  }
  return found;
}

function versioned(summary: Summary, id: string): string {
  const info = summary.infos.find((entry) => entry.engine === id);
  if (info === undefined) {
    throw new Error(`no version for ${id}`);
  }
  if (id === "chromium") {
    return "Chromium (Playwright)";
  }
  return `${engine(id).name} ${info.version}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function percent(ratio: number): string {
  const value = ratio * 100;
  return value < 1 ? `${value.toFixed(2)}%` : `${value.toFixed(1)}%`;
}

const STYLE = `
@font-face { font-family: Geist; font-weight: 400; src: url("ASSETS/Geist-Regular.ttf"); }
@font-face { font-family: Geist; font-weight: 700; src: url("ASSETS/Geist-Bold.ttf"); }
:root {
  --surface: #ffffff;
  --panel: #f6f6f4;
  --text-primary: #191919;
  --text-secondary: #666666;
  --grid: #e6e6e6;
  --bar-subject: #257de0;
  --bar-reference: #4d4d4d;
  --bar-other: #8f8f8f;
  --tile-border: #e2e2e2;
  --diff: #ff00aa;
}
:root[data-theme="dark"] {
  --surface: #191919;
  --panel: #222222;
  --text-primary: #efefef;
  --text-secondary: #9c9c9c;
  --grid: #333333;
  --bar-subject: #338ced;
  --bar-reference: #c9c9c9;
  --bar-other: #6e6e6e;
  --tile-border: #333333;
  --diff: #ff3dbe;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--surface); }
body { font-family: Geist, sans-serif; color: var(--text-primary); }
.figure { width: FIGURE_WIDTHpx; height: FIGURE_HEIGHTpx; overflow: hidden; display: flex; flex-direction: column;
  padding: 44px 48px 30px; background: var(--surface); }
h1 { margin: 0; font-size: 34px; font-weight: 700; letter-spacing: -0.025em; }
.subtitle { margin: 10px 0 0; font-size: 19px; line-height: 1.45; color: var(--text-secondary); max-width: 1080px; }
.chart { margin-top: 30px; }
.preview { margin-top: 26px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.preview img { display: block; width: 480px; border-radius: 8px; border: 1px solid var(--tile-border); }
.preview span { font-size: 15px; line-height: 1.5; color: var(--text-secondary); text-align: center; }
.note { margin-top: auto; padding-top: 16px; font-size: 14px; line-height: 1.5; color: var(--text-secondary); }
svg text { font-family: Geist, sans-serif; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 18px 24px; margin-top: 22px; }
.grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 26px 28px; margin-top: 24px; }
.tile img { display: block; width: 100%; border-radius: 8px; border: 1px solid var(--tile-border); }
.tile .cap { display: flex; justify-content: space-between; gap: 12px; margin-top: 7px; font-size: 16px; }
.tile .cap b { font-weight: 700; }
.tile .cap span { color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.error { aspect-ratio: 1200 / 630; display: flex; flex-direction: column; justify-content: center; gap: 10px;
  padding: 28px; border-radius: 8px; border: 1px dashed var(--tile-border); background: var(--panel); }
.error b { font-size: 18px; }
.error code { font-size: 13px; line-height: 1.45; color: var(--text-secondary); white-space: pre-wrap; word-break: break-word; }
.key { display: flex; flex-direction: column; justify-content: center; gap: 14px; padding: 24px; font-size: 15px; line-height: 1.5; color: var(--text-secondary); }
.swatch { display: inline-block; width: 14px; height: 14px; border-radius: 3px; background: var(--diff); vertical-align: -2px; margin-right: 8px; }
.panel-title { font-size: 15px; font-weight: 700; margin-bottom: 6px; }
table.heat { border-collapse: separate; border-spacing: 4px; margin-top: 30px; font-variant-numeric: tabular-nums; }
table.heat th { font-size: 18px; font-weight: 400; color: var(--text-secondary); padding: 4px 12px; text-align: left; }
table.heat thead th { text-align: center; }
table.heat td { width: 128px; height: 66px; border-radius: 4px; text-align: center; font-size: 19px; }
`;

function page(theme: Theme, assets: string, body: string): string {
  const style = STYLE.replaceAll("ASSETS", assets)
    .replaceAll("FIGURE_WIDTH", String(FIGURE_WIDTH))
    .replaceAll("FIGURE_HEIGHT", String(FIGURE_HEIGHT));
  return `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${style}</style></head><body>${body}</body></html>`;
}

function frame(title: string, subtitle: string, content: string, note: string): string {
  return `<div class="figure"><h1>${escapeHtml(title)}</h1><p class="subtitle">${subtitle}</p>${content}<div class="note">${note}</div></div>`;
}

interface BarRow {
  readonly label: string;
  readonly value: number;
  readonly valueLabel: string;
  readonly role: Role;
}

interface BarOptions {
  readonly width: number;
  readonly labelWidth: number;
  readonly max: number;
  readonly reference?: { readonly value: number; readonly label: string };
  readonly showLabels: boolean;
  readonly valueGutter?: number;
}

const ROW_HEIGHT = 58;
const BAR_THICKNESS = 24;
const VALUE_GUTTER = 104;
const RADIUS = 4;

function barPath(x0: number, y: number, length: number, thickness: number): string {
  if (length <= 0) {
    return "";
  }
  const r = Math.min(RADIUS, length, thickness / 2);
  const x1 = x0 + length;
  const y1 = y + thickness;
  return `M${x0},${y}H${x1 - r}Q${x1},${y} ${x1},${y + r}V${y1 - r}Q${x1},${y1} ${x1 - r},${y1}H${x0}Z`;
}

function fillFor(role: Role): string {
  switch (role) {
    case "subject":
      return "var(--bar-subject)";
    case "reference":
      return "var(--bar-reference)";
    case "other":
      return "var(--bar-other)";
  }
}

function horizontalBars(rows: readonly BarRow[], options: BarOptions): string {
  const top = options.reference === undefined ? 4 : 34;
  const height = top + rows.length * ROW_HEIGHT + 4;
  const plotLeft = options.showLabels ? options.labelWidth : 0;
  const plotWidth = options.width - plotLeft - (options.valueGutter ?? VALUE_GUTTER);
  const scale = (value: number) => (value / options.max) * plotWidth;
  const parts: string[] = [];
  parts.push(`<line x1="${plotLeft}" x2="${plotLeft}" y1="${top - 4}" y2="${height}" stroke="var(--grid)" stroke-width="1"/>`);
  rows.forEach((row, index) => {
    const y = top + index * ROW_HEIGHT + (ROW_HEIGHT - BAR_THICKNESS) / 2;
    const length = Math.max(scale(row.value), 2);
    const weight = row.role === "subject" ? 700 : 400;
    if (options.showLabels) {
      parts.push(`<text x="${plotLeft - 12}" y="${y + BAR_THICKNESS / 2}" dominant-baseline="central" text-anchor="end" font-size="19" font-weight="${weight}" fill="var(--text-primary)">${escapeHtml(row.label)}</text>`);
    }
    parts.push(`<path d="${barPath(plotLeft, y, length, BAR_THICKNESS)}" fill="${fillFor(row.role)}"/>`);
    parts.push(`<text x="${plotLeft + length + 8}" y="${y + BAR_THICKNESS / 2}" dominant-baseline="central" font-size="18" font-weight="${weight}" fill="var(--text-primary)">${escapeHtml(row.valueLabel)}</text>`);
  });
  if (options.reference !== undefined) {
    const x = plotLeft + scale(options.reference.value);
    parts.push(`<line x1="${x}" x2="${x}" y1="${top - 8}" y2="${height}" stroke="var(--text-secondary)" stroke-width="1" stroke-dasharray="0"/>`);
    parts.push(`<text x="${x}" y="${top - 14}" text-anchor="middle" font-size="16" fill="var(--text-secondary)">${escapeHtml(options.reference.label)}</text>`);
  }
  return `<svg width="${options.width}" height="${height}" viewBox="0 0 ${options.width} ${height}">${parts.join("")}</svg>`;
}

function sourceNote(summary: Summary, run: string, extra: string): string {
  const date = summary.generatedAt.slice(0, 10);
  return `${extra}og-bench <code>${escapeHtml(basename(run))}</code>, ${date}. Every engine on one ${escapeHtml(summary.environment.host.cpuModel)}.`;
}

const RESVG_NOTE = "Satori 0.32 rasterizes with @resvg/resvg-wasm 2.6.2; @vercel/og 1.0.1 bundles Satori 0.29 with resvg-wasm 2.4.1, whose blur is about 6× faster on the shadow card's oversized filter region.";
const ENGINE_NOTES = "Takumi runs with its renderer cache off, and every request changes the card text, so no engine serves a cached frame.";
const WORKERD_NOTE = "Workers run their deploy bundle on bare workerd, the runtime Cloudflare runs; Chromium is Playwright in Node.";

function warmGroup(speed: Summary, id: string, card: string) {
  const group = speed.warm.groups.find((candidate) => candidate.engine === id && candidate.card === card);
  if (group === undefined) {
    throw new Error(`no warm group ${id}/${card}`);
  }
  return group;
}

function coldGroup(speed: Summary, id: string, card: string) {
  const group = speed.cold.groups.find((candidate) => candidate.engine === id && candidate.card === card);
  if (group === undefined) {
    throw new Error(`no cold group ${id}/${card}`);
  }
  return group;
}

function geometricMean(values: readonly number[]): number {
  return Math.exp(values.reduce((total, value) => total + Math.log(value), 0) / values.length);
}

function cardFigures(summary: Summary, speed: Summary, run: string, speedRun: string): Map<string, string> {
  const figures = new Map<string, string>();
  for (const card of CARDS) {
    const rows = ENGINES.map((entry) => {
      const stat = warmGroup(speed, entry.id, card).wallMs;
      return { label: versioned(summary, entry.id), value: stat.p50, valueLabel: `${ms(stat.p50)} · p99 ${ms(stat.p99)}`, role: entry.role };
    });
    const samples = warmGroup(speed, "tinybrowser", card).samples;
    const preview = `<div class="preview"><img src="file://${join(run, "png", "chromium", `${card}.png`)}"><span>The card every engine renders, as Chromium draws it. 1200×630.</span></div>`;
    figures.set(
      `perf-card-${card}`,
      frame(
        `Render time: the “${card}” card`,
        `Median time per request on a running engine, ${samples} requests after warmup, with the 99th percentile. Lower is faster. ${ENGINE_NOTES}`,
        `${preview}<div class="chart">${horizontalBars(rows, { width: 1104, labelWidth: 300, max: Math.max(...rows.map((row) => row.value)), showLabels: true, valueGutter: 230 })}</div>`,
        sourceNote(speed, speedRun, `Client wall time from request sent to last PNG byte. ${WORKERD_NOTE} ${RESVG_NOTE} `),
      ),
    );
  }
  return figures;
}

function warmFigure(summary: Summary, speed: Summary, speedRun: string): string {
  const rows = ENGINES.map((entry) => {
    const mean = geometricMean(CARDS.map((card) => warmGroup(speed, entry.id, card).wallMs.p50));
    return { label: versioned(summary, entry.id), value: mean, valueLabel: ms(mean), role: entry.role };
  });
  const samples = warmGroup(speed, "tinybrowser", "text").samples;
  return frame(
    "Render time, all six cards",
    `Geometric mean over six cards of the median time per request on a running engine, ${samples} requests per card after warmup. Lower is faster. ${ENGINE_NOTES}`,
    `<div class="chart">${horizontalBars(rows, { width: 1104, labelWidth: 300, max: Math.max(...rows.map((row) => row.value)), showLabels: true })}</div>`,
    sourceNote(speed, speedRun, `Client wall time from request sent to last PNG byte. ${WORKERD_NOTE} ${RESVG_NOTE} `),
  );
}

function coldFigure(summary: Summary, speed: Summary, speedRun: string): string {
  const rows = ENGINES.map((entry) => {
    const mean = geometricMean(CARDS.map((card) => coldGroup(speed, entry.id, card).spawnToPngMs.p50));
    return { label: versioned(summary, entry.id), value: mean, valueLabel: ms(mean), role: entry.role };
  });
  const samples = coldGroup(speed, "tinybrowser", "text").samples;
  return frame(
    "Cold start to first image",
    `From starting a fresh engine process to the last byte of its first PNG: runtime boot, code and wasm load, then the first render. Geometric mean over six cards of the median of ${samples} fresh starts. Lower is faster.`,
    `<div class="chart">${horizontalBars(rows, { width: 1104, labelWidth: 300, max: Math.max(...rows.map((row) => row.value)), showLabels: true })}</div>`,
    sourceNote(speed, speedRun, `${WORKERD_NOTE} Chromium's time includes launching the browser. A local start is not a Cloudflare edge cold start. `),
  );
}

function sizeFigure(summary: Summary, run: string): string {
  const rows = ENGINES.filter((entry) => entry.id !== "chromium").map((entry) => {
    const size = summary.size.engines.find((candidate) => candidate.engine === entry.id);
    if (size === undefined || size.status !== "ok") {
      throw new Error(`no size for ${entry.id}`);
    }
    return { label: versioned(summary, entry.id), value: size.totalRawBytes, valueLabel: megabytes(size.totalRawBytes), role: entry.role };
  });
  return frame(
    "Worker bundle size",
    "Uncompressed size of the <code>wrangler deploy --dry-run</code> output, including both Geist font files and the avatar image every engine ships.",
    `<div class="chart">${horizontalBars(rows, { width: 1104, labelWidth: 300, max: Math.max(...rows.map((row) => row.value)), showLabels: true })}</div>`,
    sourceNote(summary, run, "Source maps and README files excluded. "),
  );
}

async function decode(path: string): Promise<PNG> {
  return PNG.sync.read(await readFile(path));
}

async function overlay(referencePath: string, candidatePath: string, outPath: string): Promise<number> {
  const reference = await decode(referencePath);
  const candidate = await decode(candidatePath);
  if (reference.width !== candidate.width || reference.height !== candidate.height) {
    throw new Error(`size mismatch ${candidatePath}`);
  }
  const mask = new PNG({ width: reference.width, height: reference.height });
  const mismatched = pixelmatch(candidate.data, reference.data, mask.data, reference.width, reference.height, {
    threshold: THRESHOLD,
    includeAA: INCLUDE_ANTI_ALIASING,
    diffMask: true,
    diffColor: DIFF_RGB,
    diffColorAlt: DIFF_RGB,
  });
  const composite = new PNG({ width: reference.width, height: reference.height });
  for (let offset = 0; offset < composite.data.length; offset += 4) {
    if (mask.data[offset + 3] !== 0) {
      composite.data[offset] = DIFF_RGB[0];
      composite.data[offset + 1] = DIFF_RGB[1];
      composite.data[offset + 2] = DIFF_RGB[2];
    } else {
      const r = candidate.data[offset] ?? 0;
      const g = candidate.data[offset + 1] ?? 0;
      const b = candidate.data[offset + 2] ?? 0;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      composite.data[offset] = Math.round(luma + (r - luma) * BASE_SATURATION);
      composite.data[offset + 1] = Math.round(luma + (g - luma) * BASE_SATURATION);
      composite.data[offset + 2] = Math.round(luma + (b - luma) * BASE_SATURATION);
    }
    composite.data[offset + 3] = 255;
  }
  await writeFile(outPath, PNG.sync.write(composite));
  return mismatched;
}

function fidelityStats(summary: Summary, id: string, card: string) {
  const report = summary.fidelity.engines.find((entry) => entry.engine === id)?.cards.find((entry) => entry.card === card);
  if (report === undefined || report.error !== null) {
    throw new Error(`no fidelity for ${id}/${card}`);
  }
  return report;
}

async function fidelityFigures(summary: Summary, run: string, out: string): Promise<Map<string, string>> {
  const images = join(out, "img");
  await mkdir(images, { recursive: true });
  const figures = new Map<string, string>();
  const key = `<span class="swatch"></span>Magenta pixels differ from Chromium (pixelmatch threshold ${THRESHOLD}, anti-aliasing counted); the rest is the engine's own render, desaturated.`;
  for (const card of CARDS) {
    const reference = join(run, "png", "chromium", `${card}.png`);
    await copyFile(reference, join(images, `ref-${card}.png`));
    const tiles = [`<div class="tile"><img src="img/ref-${card}.png"><div class="cap"><b>Chromium</b><span>reference</span></div></div>`];
    for (const id of FIDELITY_ENGINES) {
      const file = `overlay-${id}-${card}.png`;
      const counted = await overlay(reference, join(run, "png", id, `${card}.png`), join(images, file));
      const stats = fidelityStats(summary, id, card);
      if (counted !== stats.mismatchedPixels) {
        throw new Error(`overlay count ${counted} != fidelity.json ${stats.mismatchedPixels} for ${id}/${card}`);
      }
      const caption = `<div class="cap"><b>${escapeHtml(versioned(summary, id))}</b><span>${percent(stats.mismatchRatio)} differ · SSIM ${stats.ssim.toFixed(3)}</span></div>`;
      tiles.push(`<div class="tile"><img src="img/${file}">${caption}</div>`);
      if (id === "tinybrowser") {
        figures.set(
          `fidelity-${card}-tinybrowser`,
          frame(
            `tinybrowser vs Chromium: the “${card}” card`,
            key,
            `<div class="tile" style="margin-top:22px"><img src="img/${file}">${caption}</div>`,
            sourceNote(summary, run, ""),
          ),
        );
      }
    }
    figures.set(
      `fidelity-${card}`,
      frame(`Fidelity: the “${card}” card`, key, `<div class="grid2">${tiles.join("")}</div>`, sourceNote(summary, run, "@vercel/og 1.0.1 (Satori 0.29) matches Satori 0.32 pixel for pixel on every card. ")),
    );
  }
  return figures;
}

function heatColor(ratio: number, theme: Theme): { background: string; ink: string } {
  const t = Math.min(ratio / 0.2, 1);
  const light = ["#f0f6fe", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];
  const dark = ["#1f2733", "#0e3d7e", "#1757ac", "#2370cd", "#257de0", "#338ced", "#6aabf1", "#9dc8f7"];
  const steps = theme === "light" ? light : dark;
  const index = Math.min(steps.length - 1, Math.round(Math.sqrt(t) * (steps.length - 1)));
  const background = steps[index] ?? steps[0]!;
  const darkInk = theme === "light" ? index <= 3 : index >= 5;
  return { background, ink: darkInk ? "#191919" : "#ffffff" };
}

function fidelityOverview(summary: Summary, run: string, theme: Theme): string {
  const ids = FIDELITY_ENGINES;
  const head = `<tr><th></th>${CARDS.map((card) => `<th>${card}</th>`).join("")}</tr>`;
  const body = ids
    .map((id) => {
      const cells = CARDS.map((card) => {
        const stats = fidelityStats(summary, id, card);
        const color = heatColor(stats.mismatchRatio, theme);
        return `<td style="background:${color.background};color:${color.ink}">${percent(stats.mismatchRatio)}</td>`;
      }).join("");
      const weight = engine(id).role === "subject" ? "font-weight:700;color:var(--text-primary)" : "";
      return `<tr><th style="${weight}">${escapeHtml(versioned(summary, id))}</th>${cells}</tr>`;
    })
    .join("");
  return frame(
    "Pixels that differ from Chromium",
    `Share of the 1200×630 pixels that pixelmatch (threshold 0.1, anti-aliasing counted) flags against Chromium's render of the same card. ${theme === "dark" ? "Brighter" : "Darker"} cells are further from Chromium. @vercel/og 1.0.1 (Satori 0.29) matches Satori 0.32 on every card.`,
    `<table class="heat"><thead>${head}</thead><tbody>${body}</tbody></table>`,
    sourceNote(summary, run, ""),
  );
}

async function demoFigures(gallery: string, out: string, tinybrowserLabel: string): Promise<Map<string, string>> {
  const images = join(out, "img");
  await mkdir(images, { recursive: true });
  const figures = new Map<string, string>();
  const demos = (await readdir(gallery, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "logs")
    .map((entry) => entry.name)
    .sort();
  const names: Record<(typeof DEMO_ENGINES)[number], string> = {
    chromium: "Chromium",
    tinybrowser: tinybrowserLabel,
    takumi: "Takumi",
    satori: "Satori (satori-html)",
  };
  for (const demo of demos) {
    const tiles: string[] = [];
    for (const id of DEMO_ENGINES) {
      const png = join(gallery, demo, `${id}.png`);
      const error = join(gallery, demo, `${id}.error.txt`);
      if (existsSync(png)) {
        const file = `demo-${demo}-${id}.png`;
        await copyFile(png, join(images, file));
        tiles.push(`<div class="tile"><img src="img/${file}"><div class="cap"><b>${escapeHtml(names[id])}</b>${id === "chromium" ? "<span>reference</span>" : ""}</div></div>`);
      } else if (existsSync(error)) {
        const message = (await readFile(error, "utf8")).trim().split("\n").slice(0, 6).join("\n").slice(0, 420);
        tiles.push(`<div class="tile"><div class="error"><b>No image</b><code>${escapeHtml(message)}</code></div><div class="cap"><b>${escapeHtml(names[id])}</b></div></div>`);
      } else {
        throw new Error(`no output for ${demo}/${id}`);
      }
    }
    figures.set(
      `demo-${demo}`,
      frame(
        `Demo: ${demo}`,
        "The same HTML page sent to each engine. The page runs its own JavaScript and marks itself ready; engines that do not run JavaScript render the markup as-is.",
        `<div class="grid2">${tiles.join("")}</div>`,
        `Rendered with og-bench <code>demos/runner/gallery.ts</code>. Takumi and Satori receive the same HTML; Satori goes through satori-html.`,
      ),
    );
  }
  return figures;
}

interface WptReport {
  readonly results: readonly { readonly test: string; readonly subtests: readonly { readonly status: string }[] }[];
}

interface ModuleTally {
  readonly passed: number;
  readonly total: number;
}

const BIDI_PREFIX = "/webdriver/tests/bidi/";

async function bidiTally(path: string): Promise<Map<string, ModuleTally>> {
  const report = JSON.parse(await readFile(path, "utf8")) as WptReport;
  const tallies = new Map<string, ModuleTally>();
  for (const result of report.results) {
    if (!result.test.startsWith(BIDI_PREFIX)) {
      throw new Error(`not a BiDi test: ${result.test}`);
    }
    const module = result.test.slice(BIDI_PREFIX.length).split("/")[0] ?? "";
    const previous = tallies.get(module) ?? { passed: 0, total: 0 };
    tallies.set(module, {
      passed: previous.passed + result.subtests.filter((subtest) => subtest.status === "PASS").length,
      total: previous.total + result.subtests.length,
    });
  }
  return tallies;
}

function sum(tallies: Map<string, ModuleTally>): ModuleTally {
  let passed = 0;
  let total = 0;
  for (const tally of tallies.values()) {
    passed += tally.passed;
    total += tally.total;
  }
  return { passed, total };
}

function groupedBars(modules: readonly string[], before: Map<string, ModuleTally>, after: Map<string, ModuleTally>): string {
  const labelWidth = 170;
  const width = 1104;
  const plotWidth = width - labelWidth - 120;
  const groupHeight = 44;
  const thickness = 17;
  const max = Math.max(...modules.flatMap((module) => [before.get(module)?.passed ?? 0, after.get(module)?.passed ?? 0]));
  const parts: string[] = [];
  const height = modules.length * groupHeight + 4;
  parts.push(`<line x1="${labelWidth}" x2="${labelWidth}" y1="0" y2="${height}" stroke="var(--grid)" stroke-width="1"/>`);
  modules.forEach((module, index) => {
    const top = index * groupHeight + 6;
    parts.push(`<text x="${labelWidth - 12}" y="${top + thickness + 1}" dominant-baseline="central" text-anchor="end" font-size="17" fill="var(--text-primary)">${escapeHtml(module)}</text>`);
    const rows: [ModuleTally | undefined, Role, number][] = [
      [before.get(module), "other", top],
      [after.get(module), "subject", top + thickness + 2],
    ];
    for (const [tally, role, y] of rows) {
      const passed = tally?.passed ?? 0;
      const total = tally?.total ?? 0;
      const length = Math.max((passed / max) * plotWidth, 2);
      const weight = role === "subject" ? 700 : 400;
      parts.push(`<path d="${barPath(labelWidth, y, length, thickness)}" fill="${fillFor(role)}"/>`);
      parts.push(`<text x="${labelWidth + length + 8}" y="${y + thickness / 2}" dominant-baseline="central" font-size="15" font-weight="${weight}" fill="var(--text-primary)">${passed} / ${total}</text>`);
    }
  });
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join("")}</svg>`;
}

async function bidiFigure(bidi: BidiOptions): Promise<string> {
  const before = await bidiTally(bidi.before);
  const after = await bidiTally(bidi.after);
  const modules = [...new Set([...before.keys(), ...after.keys()])].sort(
    (left, right) => (after.get(right)?.passed ?? 0) - (after.get(left)?.passed ?? 0),
  );
  const totalBefore = sum(before);
  const totalAfter = sum(after);
  const legend = `<div style="display:flex;gap:26px;margin-top:18px;font-size:17px;color:var(--text-secondary)"><span><span class="swatch" style="background:var(--bar-other)"></span>${escapeHtml(bidi.beforeName)}</span><span><span class="swatch" style="background:var(--bar-subject)"></span>${escapeHtml(bidi.afterName)}</span></div>`;
  return frame(
    bidi.title,
    `Passing WPT subtests in <code>webdriver/tests/bidi</code>, per module: <b>${totalBefore.passed}</b> of ${totalBefore.total} before, <b>${totalAfter.passed}</b> of ${totalAfter.total} after. Same WPT checkout for both runs.`,
    `${legend}<div class="chart" style="margin-top:14px">${groupedBars(modules, before, after)}</div>`,
    "One local run of each commit (<code>tools/wpt/cli.py run webdriver --test-types wdspec</code>). The window between the two commits also holds other <code>main</code> commits, including maintainer follow-ups on these PRs. A file that times out before its cases run contributes no subtests, so totals differ.",
  );
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;
  if (executablePath === undefined || executablePath === "") {
    throw new Error("CHROMIUM_EXECUTABLE_PATH is required");
  }
  const summary = JSON.parse(await readFile(join(options.run, "summary.json"), "utf8")) as Summary;
  const speed = JSON.parse(await readFile(join(options.speed, "summary.json"), "utf8")) as Summary;
  await mkdir(options.out, { recursive: true });
  const assets = resolve(import.meta.dir, "..", "assets");

  const themed = new Map<string, (theme: Theme) => string>([
    ["perf-warm", () => warmFigure(summary, speed, options.speed)],
    ["perf-cold", () => coldFigure(summary, speed, options.speed)],
    ["bundle-size", () => sizeFigure(summary, options.run)],
    ["fidelity-overview", (theme) => fidelityOverview(summary, options.run, theme)],
  ]);
  for (const [name, html] of cardFigures(summary, speed, options.run, options.speed)) {
    themed.set(name, () => html);
  }
  for (const [name, html] of await fidelityFigures(summary, options.run, options.out)) {
    themed.set(name, () => html);
  }
  if (options.bidi !== null) {
    const html = await bidiFigure(options.bidi);
    themed.set("bidi", () => html);
  }
  if (options.gallery !== null && options.demoTinybrowser !== null) {
    for (const [name, html] of await demoFigures(options.gallery, options.out, options.demoTinybrowser)) {
      themed.set(name, () => html);
    }
  }

  const browser = await chromium.launch({ executablePath });
  try {
    const context = await browser.newContext({ viewport: { width: FIGURE_WIDTH, height: FIGURE_HEIGHT }, deviceScaleFactor: 2 });
    const tab = await context.newPage();
    for (const [name, build] of themed) {
      for (const theme of THEMES) {
        const htmlPath = join(options.out, `${name}-${theme}.html`);
        await writeFile(htmlPath, page(theme, `file://${assets}`, build(theme)));
        await tab.goto(`file://${htmlPath}`, { waitUntil: "load" });
        await tab.evaluate(async () => {
          await document.fonts.ready;
        });
        const overflow = await tab.locator(".figure").evaluate((figure) => {
          const bottom = figure.getBoundingClientRect().bottom;
          const children = [...figure.children].map((child) => child.getBoundingClientRect().bottom);
          return Math.max(...children) - bottom;
        });
        if (overflow > 0) {
          throw new Error(`${name}-${theme} overflows its ${FIGURE_WIDTH}x${FIGURE_HEIGHT} frame by ${Math.ceil(overflow)}px`);
        }
        await tab.locator(".figure").screenshot({ path: join(options.out, `${name}-${theme}.png`) });
        process.stdout.write(`${name}-${theme}.png\n`);
      }
    }
  } finally {
    await browser.close();
  }
}

await main();
