// Hand-rolled flag parsing. No dependency, no hidden defaults: every flag has
// a declared default, the default is printed in `--help`, and the parser either
// fills it in or fails with a message that names the flag.

export type FlagKind = "text" | "integer" | "list";

export interface FlagSpec {
  /** Flag name without the leading dashes. */
  readonly name: string;
  /** Placeholder shown in help, for example "<a,b|all>". */
  readonly placeholder: string;
  readonly kind: FlagKind;
  /** Raw default parsed exactly like a user value; null means the flag is absent. */
  readonly defaultValue: string | null;
  /** Human text for the default column. */
  readonly defaultText: string;
  /** Minimum accepted integer; null for non-integer flags. */
  readonly min: number | null;
  readonly repeatable: boolean;
  readonly description: string;
}

export interface PositionalSpec {
  readonly name: string;
  readonly description: string;
}

export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  /** Usage line after `bun run bench.ts`. */
  readonly usage: string;
  readonly positionals: readonly PositionalSpec[];
  readonly flags: readonly FlagSpec[];
  readonly notes: readonly string[];
}

export type ParsedValue = string | number | readonly string[];

export type ParsedValues = ReadonlyMap<string, ParsedValue>;

export type ParseOutcome =
  | { readonly help: true }
  | {
      readonly help: false;
      readonly values: ParsedValues;
      readonly positionals: readonly string[];
    };

export class UsageError extends Error {}

export function parseFlags(command: CommandSpec, argv: readonly string[]): ParseOutcome {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }

  const specsByName = new Map<string, FlagSpec>();
  for (const spec of command.flags) {
    specsByName.set(spec.name, spec);
  }

  const values = new Map<string, ParsedValue>();
  const positionals: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index]!;
    index += 1;

    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token.slice(2) : token.slice(2, equalsIndex);
    const spec = specsByName.get(name);
    if (spec === undefined) {
      throw new UsageError(`unknown flag "--${name}" for "${command.name}"`);
    }

    let raw: string;
    if (equalsIndex !== -1) {
      raw = token.slice(equalsIndex + 1);
    } else {
      const next = argv[index];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`flag "--${name}" needs a value`);
      }
      raw = next;
      index += 1;
    }

    if (raw.length === 0) {
      throw new UsageError(`flag "--${name}" needs a non-empty value`);
    }

    if (spec.repeatable) {
      const additions = spec.kind === "list" ? parseListValue(spec, raw) : [raw];
      const existing = values.get(name);
      if (existing === undefined) {
        values.set(name, [...additions]);
      } else {
        values.set(name, [...(existing as readonly string[]), ...additions]);
      }
      continue;
    }

    if (values.has(name)) {
      throw new UsageError(`flag "--${name}" was given more than once`);
    }
    values.set(name, parseSingleValue(spec, raw));
  }

  for (const spec of command.flags) {
    if (values.has(spec.name)) {
      continue;
    }
    if (spec.repeatable) {
      continue;
    }
    if (spec.defaultValue === null) {
      continue;
    }
    values.set(spec.name, parseSingleValue(spec, spec.defaultValue));
  }

  if (positionals.length < command.positionals.length) {
    const missing = command.positionals[positionals.length]!;
    throw new UsageError(`missing required argument <${missing.name}>: ${missing.description}`);
  }
  if (positionals.length > command.positionals.length) {
    throw new UsageError(
      `unexpected argument "${positionals[command.positionals.length]!}": ${command.name} takes ${command.positionals.length} positional argument(s)`,
    );
  }

  return { help: false, values, positionals };
}

function parseSingleValue(spec: FlagSpec, raw: string): ParsedValue {
  if (spec.kind === "integer") {
    return parseInteger(spec, raw);
  }
  if (spec.kind === "list") {
    return parseListValue(spec, raw);
  }
  return raw;
}

function parseListValue(spec: FlagSpec, raw: string): readonly string[] {
  const items = raw.split(",").map((item) => item.trim());
  if (items.some((item) => item.length === 0)) {
    throw new UsageError(`flag "--${spec.name}" has an empty list item in "${raw}"`);
  }
  return items;
}

function parseInteger(spec: FlagSpec, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`flag "--${spec.name}" needs a non-negative integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new UsageError(`flag "--${spec.name}" integer is too large: "${raw}"`);
  }
  if (spec.min !== null && value < spec.min) {
    throw new UsageError(`flag "--${spec.name}" must be at least ${spec.min}, got ${value}`);
  }
  return value;
}

export function requireText(values: ParsedValues, name: string): string {
  const value = values.get(name);
  if (typeof value !== "string") {
    throw new UsageError(`internal: flag "${name}" is not a text value`);
  }
  return value;
}

export function requireInteger(values: ParsedValues, name: string): number {
  const value = values.get(name);
  if (typeof value !== "number") {
    throw new UsageError(`internal: flag "${name}" is not an integer value`);
  }
  return value;
}

export function optionalText(values: ParsedValues, name: string): string | null {  const value = values.get(name);
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new UsageError(`internal: flag "${name}" is not a text value`);
  }
  return value;
}

export function optionalInteger(values: ParsedValues, name: string): number | null {
  const value = values.get(name);
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "number") {
    throw new UsageError(`internal: flag "${name}" is not an integer value`);
  }
  return value;
}

export function optionalList(values: ParsedValues, name: string): readonly string[] | null {
  const value = values.get(name);
  if (value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new UsageError(`internal: flag "${name}" is not a list value`);
  }
  return value as readonly string[];
}

export function requiredList(values: ParsedValues, name: string): readonly string[] {
  const value = optionalList(values, name);
  if (value === null) {
    throw new UsageError(`internal: flag "${name}" is missing`);
  }
  return value;
}

function renderFlagTable(flags: readonly FlagSpec[]): string {
  if (flags.length === 0) {
    return "  (no flags)\n";
  }
  const rows = flags.map((spec) => ({
    left: `--${spec.name} ${spec.placeholder}`.trimEnd(),
    text: `${spec.description} [default: ${spec.defaultText}]`,
  }));
  const width = Math.max(...rows.map((row) => row.left.length));
  return rows.map((row) => `  ${row.left.padEnd(width)}  ${row.text}`).join("\n") + "\n";
}

export function renderCommandHelp(command: CommandSpec, programName: string): string {
  const lines: string[] = [];
  lines.push(`${programName} ${command.usage}`);
  lines.push("");
  lines.push(command.summary);
  lines.push("");
  if (command.positionals.length > 0) {
    lines.push("Arguments:");
    for (const positional of command.positionals) {
      lines.push(`  <${positional.name}>  ${positional.description}`);
    }
    lines.push("");
  }
  lines.push("Flags:");
  lines.push(renderFlagTable(command.flags).trimEnd());
  if (command.notes.length > 0) {
    lines.push("");
    lines.push("Notes:");
    for (const note of command.notes) {
      lines.push(`  ${note}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function renderGlobalHelp(
  commands: readonly CommandSpec[],
  globalNotes: readonly string[],
): string {
  const lines: string[] = [];
  lines.push("og-bench runner");
  lines.push("");
  lines.push("Usage:");
  lines.push("  bun run bench.ts <command> [flags]");
  for (const command of commands) {
    lines.push(`  bun run bench.ts ${command.usage}`);
  }
  lines.push("");
  lines.push("Commands:");
  const width = Math.max(...commands.map((command) => command.name.length));
  for (const command of commands) {
    lines.push(`  ${command.name.padEnd(width)}  ${command.summary}`);
  }
  for (const command of commands) {
    lines.push("");
    lines.push(`### ${command.name}`);
    lines.push("");
    lines.push(`Usage: bun run bench.ts ${command.usage}`);
    lines.push("");
    if (command.positionals.length > 0) {
      lines.push("Arguments:");
      for (const positional of command.positionals) {
        lines.push(`  <${positional.name}>  ${positional.description}`);
      }
      lines.push("");
    }
    lines.push(renderFlagTable(command.flags).trimEnd());
    if (command.notes.length > 0) {
      lines.push("");
      for (const note of command.notes) {
        lines.push(`  ${note}`);
      }
    }
  }
  lines.push("");
  lines.push("Global notes:");
  for (const note of globalNotes) {
    lines.push(`  ${note}`);
  }
  return lines.join("\n") + "\n";
}
