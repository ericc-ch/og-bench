// The only HTTP surface the runner knows: GET /render?card=..&n=.. and the two
// contract headers. Everything is validated so a malformed response is an
// error sample, not silently zero latency.

import type { RenderTiming } from "./types.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const TIMING_KEYS = ["setupMs", "renderMs"] as const;

export interface RenderResult {
  readonly status: number;
  readonly wallMs: number;
  readonly cold: boolean | null;
  readonly timing: RenderTiming | null;
  readonly png: Uint8Array | null;
  readonly pngBytes: number | null;
  readonly error: string | null;
}

export async function requestRender(
  baseUrl: string,
  card: string,
  n: number,
  timeoutMs: number,
): Promise<RenderResult> {
  const url = `${baseUrl}/render?card=${encodeURIComponent(card)}&n=${encodeURIComponent(String(n))}`;
  // The headline metric: from the request send to the last PNG body byte read.
  // `arrayBuffer()` consumes the whole body, so wallMs includes it.
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return {
      status: 0,
      wallMs: performance.now() - startedAt,
      cold: null,
      timing: null,
      png: null,
      pngBytes: null,
      error: `request failed: ${errorMessage(error)}`,
    };
  }

  const errors: string[] = [];
  const status = response.status;
  const timingHeader = response.headers.get("x-og-timing");
  const coldHeader = response.headers.get("x-og-cold");
  const contentType = response.headers.get("content-type");

  let body: Uint8Array | null = null;
  try {
    body = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    errors.push(`body read failed: ${errorMessage(error)}`);
  }
  const wallMs = performance.now() - startedAt;
  const png = status === 200 ? body : null;

  if (status !== 200) {
    errors.push(`status ${status}, expected 200; body: ${bodyPreview(body)}`);
  }
  if (status === 200) {
    if (contentType === null || !contentType.toLowerCase().startsWith("image/png")) {
      errors.push(`content-type "${contentType ?? "(missing)"}" is not image/png`);
    }
    if (png === null) {
      errors.push("no PNG body");
    } else if (!isPng(png)) {
      errors.push(`body is not a PNG (${png.byteLength} bytes)`);
    }
  }

  const cold = parseColdHeader(coldHeader, errors);
  const timing = parseTimingHeader(timingHeader, errors);

  return {
    status,
    wallMs,
    cold,
    timing,
    png,
    pngBytes: png === null ? null : png.byteLength,
    error: errors.length === 0 ? null : errors.join("; "),
  };
}

function parseColdHeader(raw: string | null, errors: string[]): boolean | null {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (raw === null) {
    errors.push('missing "x-og-cold" header');
  } else {
    errors.push(`"x-og-cold" is "${raw}", expected "true" or "false"`);
  }
  return null;
}

function parseTimingHeader(raw: string | null, errors: string[]): RenderTiming | null {
  if (raw === null) {
    errors.push('missing "x-og-timing" header');
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    errors.push(`"x-og-timing" is not JSON: ${errorMessage(error)}`);
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    errors.push('"x-og-timing" is not a JSON object');
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const extra = keys.filter((key) => !(TIMING_KEYS as readonly string[]).includes(key));
  const missing = TIMING_KEYS.filter((key) => !keys.includes(key));
  if (extra.length > 0 || missing.length > 0) {
    errors.push(
      `"x-og-timing" keys are [${keys.join(", ")}], expected exactly ` +
        `[${[...TIMING_KEYS].join(", ")}]${extra.length > 0 ? `; unexpected ${extra.join(", ")}` : ""}` +
        `${missing.length > 0 ? `; missing ${missing.join(", ")}` : ""}`,
    );
    return null;
  }

  const setupMs = readFiniteNumber(record.setupMs, "setupMs", errors);
  const renderMs = readFiniteNumber(record.renderMs, "renderMs", errors);
  if (setupMs === null || renderMs === null) {
    return null;
  }
  return { setupMs, renderMs };
}

function readFiniteNumber(value: unknown, field: string, errors: string[]): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    errors.push(`"x-og-timing".${field} is not a non-negative number`);
    return null;
  }
  return value;
}

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    return false;
  }
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

function bodyPreview(bytes: Uint8Array | null): string {
  if (bytes === null || bytes.byteLength === 0) {
    return "(empty)";
  }
  const preview = new TextDecoder().decode(bytes.slice(0, 200)).replaceAll("\n", " ").trim();
  return preview.length === 0 ? `(${bytes.byteLength} binary bytes)` : preview;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
