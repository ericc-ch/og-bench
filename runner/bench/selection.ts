// Selection and override parsing shared by the commands. "all" is only legal
// as the whole value; a typo inside a list is an error, never a silently
// dropped engine.

import path from "node:path";
import { CARD_NAMES, isCardName, type CardName } from "../../cards/index.ts";
import { ENGINE_IDS } from "./engines.ts";
import { UsageError } from "./args.ts";


const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function parseEngineSelection(items: readonly string[]): readonly string[] {
  if (items.length === 1 && items[0] === "all") {
    return [...ENGINE_IDS];
  }
  const seen = new Set<string>();
  for (const id of items) {
    if (id === "all") {
      throw new UsageError('"all" must be the whole --engines value, not a list item');
    }
    if (!ID_PATTERN.test(id)) {
      throw new UsageError(`invalid engine id "${id}": ids match ${ID_PATTERN.source}`);
    }
    if (seen.has(id)) {
      throw new UsageError(`engine "${id}" was selected twice`);
    }
    seen.add(id);
  }
  return items;
}

export function parseCardSelection(items: readonly string[]): readonly CardName[] {
  if (items.length === 1 && items[0] === "all") {
    return [...CARD_NAMES];
  }
  const cards: CardName[] = [];
  const seen = new Set<string>();
  for (const name of items) {
    if (name === "all") {
      throw new UsageError('"all" must be the whole --cards value, not a list item');
    }
    if (!isCardName(name)) {
      throw new UsageError(`unknown card "${name}": known cards are ${CARD_NAMES.join(", ")}`);
    }
    if (seen.has(name)) {
      throw new UsageError(`card "${name}" was selected twice`);
    }
    seen.add(name);
    cards.push(name);
  }
  return cards;
}

export function parseCommandOverrides(raws: readonly string[] | null): ReadonlyMap<string, string> {
  const overrides = new Map<string, string>();
  for (const raw of raws ?? []) {
    const { id, value } = splitOverride(raw, "--engine-command-override");
    if (overrides.has(id)) {
      throw new UsageError(`--engine-command-override "${id}" was given twice`);
    }
    overrides.set(id, value);
  }
  return overrides;
}

export function parsePortOverrides(raws: readonly string[] | null): ReadonlyMap<string, number> {
  const overrides = new Map<string, number>();
  for (const raw of raws ?? []) {
    const { id, value } = splitOverride(raw, "--engine-port-override");
    if (overrides.has(id)) {
      throw new UsageError(`--engine-port-override "${id}" was given twice`);
    }
    if (!/^\d+$/.test(value)) {
      throw new UsageError(`--engine-port-override "${raw}" needs an integer port`);
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError(`--engine-port-override "${raw}" is not a port in 1..65535`);
    }
    overrides.set(id, port);
  }
  return overrides;
}

function splitOverride(raw: string, flag: string): { id: string; value: string } {
  const equalsIndex = raw.indexOf("=");
  if (equalsIndex <= 0 || equalsIndex === raw.length - 1) {
    throw new UsageError(`${flag} needs "<id>=<value>", got "${raw}"`);
  }
  const id = raw.slice(0, equalsIndex).trim();
  const value = raw.slice(equalsIndex + 1).trim();
  if (!ID_PATTERN.test(id)) {
    throw new UsageError(`${flag} has an invalid engine id "${id}"`);
  }
  if (value.length === 0) {
    throw new UsageError(`${flag} has an empty value for "${id}"`);
  }
  return { id, value };
}

export function createRequestCounter(): () => number {
  let value = 0;
  return (): number => {
    value += 1;
    return value;
  };
}

export function resolveOutDir(repoRoot: string, raw: string | null, now: Date): string {
  if (raw === null) {
    return path.join(repoRoot, "results", timestampForPath(now));
  }
  return path.resolve(process.cwd(), raw);
}

function timestampForPath(date: Date): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

export function formatMs(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(2)} ms`;
}

