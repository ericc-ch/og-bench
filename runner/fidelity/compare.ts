import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { ssim } from "ssim.js";

// Fixed comparison parameters: the report must mean the same thing every run,
// so they are not flags.
const THRESHOLD = 0.1;
const INCLUDE_ANTI_ALIASING = true;
const PNG_EXTENSION = ".png";
const SSIM_DESCRIPTION = "ssim.js 5.0.1 defaults (gaussian window 11, wang downsample, matlab luma)";

const EXIT_MATCH = 0;
const EXIT_MISMATCH = 1;
const EXIT_USAGE = 2;

interface Options {
  readonly reference: string;
  readonly candidate: string;
  readonly out: string;
}

type ParsedOptions = { readonly ok: true; readonly options: Options } | { readonly ok: false; readonly reason: string };

interface Size {
  readonly width: number;
  readonly height: number;
}

interface ComparedCard {
  readonly mismatchedPixels: number;
  readonly mismatchRatio: number;
  readonly ssim: number;
  readonly width: number;
  readonly height: number;
}

interface FailedCard {
  readonly error: string;
  readonly referenceSize: Size | null;
  readonly candidateSize: Size | null;
}

type CardReport = ComparedCard | FailedCard;

interface CardResult {
  readonly card: string;
  readonly report: CardReport;
}

const USAGE = `Usage: bun run compare.ts --reference DIR --candidate DIR --out DIR

Compares <card>.png files present in both directories. Writes
<out>/<card>.diff.png and <out>/fidelity.json.

Flags:
  --reference DIR  Directory of reference PNGs (for example Chromium output).
  --candidate DIR  Directory of candidate PNGs.
  --out DIR        Directory for diff images and fidelity.json.

Comparison is fixed so reports stay comparable:
  pixelmatch threshold ${THRESHOLD}, anti-aliased pixels COUNT as mismatches
  (includeAA: true). SSIM is the mean SSIM over the RGBA frames using
  ${SSIM_DESCRIPTION}.
PNGs of different sizes are reported as errors, never resized.
Exit status: ${EXIT_MATCH} every card matches, ${EXIT_MISMATCH} a card differs
or failed, ${EXIT_USAGE} invalid arguments.`;

function invalid(reason: string): ParsedOptions {
  return { ok: false, reason };
}

function usageFailure(reason: string): number {
  console.error(`${reason}\n\n${USAGE}`);
  return EXIT_USAGE;
}

function parseOptions(argv: readonly string[]): ParsedOptions {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (flag === undefined) {
      return invalid("missing flag");
    }
    if (flag !== "--reference" && flag !== "--candidate" && flag !== "--out") {
      return invalid(`unknown argument: ${flag}`);
    }
    const value = argv[index + 1];
    if (value === undefined) {
      return invalid(`missing value for ${flag}`);
    }
    if (flags.has(flag)) {
      return invalid(`duplicate flag: ${flag}`);
    }
    flags.set(flag, value);
  }

  const reference = flags.get("--reference");
  const candidate = flags.get("--candidate");
  const out = flags.get("--out");
  if (reference === undefined) {
    return invalid("missing required flag: --reference");
  }
  if (candidate === undefined) {
    return invalid("missing required flag: --candidate");
  }
  if (out === undefined) {
    return invalid("missing required flag: --out");
  }
  return { ok: true, options: { reference, candidate, out } };
}

async function listCards(directory: string): Promise<Map<string, string>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const cards = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(PNG_EXTENSION)) {
      cards.set(basename(entry.name, PNG_EXTENSION), join(directory, entry.name));
    }
  }
  return cards;
}

async function decode(path: string): Promise<PNG> {
  return PNG.sync.read(await readFile(path));
}

function sizeOf(png: PNG): Size {
  return { width: png.width, height: png.height };
}

function meanSsim(reference: PNG, candidate: PNG): number {
  const result = ssim(
    { data: new Uint8ClampedArray(reference.data), width: reference.width, height: reference.height },
    { data: new Uint8ClampedArray(candidate.data), width: candidate.width, height: candidate.height },
  );
  return result.mssim;
}

async function compareCard(card: string, referencePath: string, candidatePath: string, out: string): Promise<CardReport> {
  const reference = await decode(referencePath);
  const candidate = await decode(candidatePath);

  if (reference.width !== candidate.width || reference.height !== candidate.height) {
    return {
      error: "size mismatch",
      referenceSize: sizeOf(reference),
      candidateSize: sizeOf(candidate),
    };
  }

  const diff = new PNG({ width: reference.width, height: reference.height });
  const mismatchedPixels = pixelmatch(reference.data, candidate.data, diff.data, reference.width, reference.height, {
    threshold: THRESHOLD,
    includeAA: INCLUDE_ANTI_ALIASING,
  });
  await writeFile(join(out, `${card}.diff.png`), PNG.sync.write(diff));

  const ssimValue = meanSsim(reference, candidate);
  if (!Number.isFinite(ssimValue)) {
    return {
      error: `ssim.js returned a non-finite mssim (${String(ssimValue)})`,
      referenceSize: sizeOf(reference),
      candidateSize: sizeOf(candidate),
    };
  }

  return {
    mismatchedPixels,
    mismatchRatio: mismatchedPixels / (reference.width * reference.height),
    ssim: ssimValue,
    width: reference.width,
    height: reference.height,
  };
}

function isFailure(report: CardReport): boolean {
  return "error" in report || report.mismatchedPixels > 0;
}

function description(result: CardResult): string {
  const { card, report } = result;
  if ("error" in report) {
    const reference = report.referenceSize === null ? "absent" : `${report.referenceSize.width}x${report.referenceSize.height}`;
    const candidate = report.candidateSize === null ? "absent" : `${report.candidateSize.width}x${report.candidateSize.height}`;
    return `${card}: error: ${report.error} (reference ${reference}, candidate ${candidate})`;
  }
  return `${card}: ${report.mismatchedPixels} mismatched pixels (${(report.mismatchRatio * 100).toFixed(4)}% of ${report.width * report.height}), ssim ${report.ssim.toFixed(4)}`;
}

async function compare(referenceDir: string, candidateDir: string, out: string): Promise<number> {
  const referenceCards = await listCards(referenceDir);
  const candidateCards = await listCards(candidateDir);
  if (referenceCards.size === 0) {
    return usageFailure(`no ${PNG_EXTENSION} files in reference directory: ${referenceDir}`);
  }
  if (candidateCards.size === 0) {
    return usageFailure(`no ${PNG_EXTENSION} files in candidate directory: ${candidateDir}`);
  }

  await mkdir(out, { recursive: true });

  const cards = [...new Set([...referenceCards.keys(), ...candidateCards.keys()])].sort();
  const results: CardResult[] = [];
  let totalPixels = 0;
  let totalMismatched = 0;
  let failures = 0;
  for (const card of cards) {
    const referencePath = referenceCards.get(card);
    const candidatePath = candidateCards.get(card);
    if (referencePath !== undefined && candidatePath !== undefined) {
      const report = await compareCard(card, referencePath, candidatePath, out);
      if ("error" in report) {
        failures += 1;
      } else {
        totalPixels += report.width * report.height;
        totalMismatched += report.mismatchedPixels;
        if (isFailure(report)) {
          failures += 1;
        }
      }
      results.push({ card, report });
    } else if (referencePath !== undefined) {
      const reference = await decode(referencePath);
      results.push({
        card,
        report: { error: "missing in candidate", referenceSize: sizeOf(reference), candidateSize: null },
      });
      failures += 1;
    } else if (candidatePath !== undefined) {
      const candidate = await decode(candidatePath);
      results.push({
        card,
        report: { error: "missing in reference", referenceSize: null, candidateSize: sizeOf(candidate) },
      });
      failures += 1;
    }
  }

  const fidelity: Record<string, CardReport> = Object.fromEntries(results.map((result) => [result.card, result.report]));
  await writeFile(join(out, "fidelity.json"), `${JSON.stringify(fidelity, null, 2)}\n`);

  for (const result of results) {
    console.log(description(result));
  }
  console.log(
    `${results.length} cards, ${totalMismatched}/${totalPixels} pixels mismatched, ${failures} failing card(s)`,
  );

  return failures === 0 ? EXIT_MATCH : EXIT_MISMATCH;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return EXIT_MATCH;
  }
  const parsed = parseOptions(argv);
  if (!parsed.ok) {
    return usageFailure(parsed.reason);
  }
  return compare(parsed.options.reference, parsed.options.candidate, parsed.options.out);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(String(error));
  process.exitCode = EXIT_MISMATCH;
}
