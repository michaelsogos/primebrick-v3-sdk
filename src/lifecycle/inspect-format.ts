/**
 * inspect-format — the deterministic meta-object formatter (logger-fix wave,
 * repair-be-crosslane-findings Finding 5). The runtime's inspect was measured
 * intrinsically incapable of the ratified byte contract: double quotes even
 * with colors off, redundant nested resets, dimmed punctuation, trailing
 * commas, single-line arrays. A polyglot byte-exact contract must be a
 * DESIGNED format — so this formatter implements the contract directly:
 *
 *   - keys uncolored, plain; punctuation uncolored
 *   - strings single-quoted, green (`\x1b[32m…\x1b[39m`) when color is on
 *   - numbers/bigints/booleans yellow (`\x1b[33m…\x1b[39m`) when color is on
 *   - null/undefined dimmed yellow-free plain keywords (node-shaped: bold-ish
 *     treatment is deliberately omitted — the golden corpus fixes strings,
 *     numbers, booleans, nested objects and arrays; scalars beyond those keep
 *     their plain literal form)
 *   - objects/arrays always multiline, indent +2 per depth, commas ONLY
 *     between entries (never trailing), closing bracket at the key's indent
 *   - protective caps preserved from the util.inspect era: arrays beyond 50
 *     items and strings beyond 2000 chars are truncated node-shaped so a
 *     stray huge object can't flood the buffered writer
 *
 * Color-off output is the same structure with zero ANSI bytes — the two
 * shapes are one code path, the palette is data.
 */

const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RESET_FG = "\x1b[39m";

const MAX_ARRAY_LENGTH = 50;
const MAX_STRING_LENGTH = 2000;

export interface InspectFormatOptions {
  colors: boolean;
}

function paintScalar(text: string, code: string, colors: boolean): string {
  return colors ? `${code}${text}${RESET_FG}` : text;
}

function formatString(value: string, colors: boolean): string {
  const truncated = value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}...` : value;
  // single-quote escaping node-shaped: backslash first, then the quote —
  // control chars stay as-is (the logger meta contract is diagnostic text,
  // not a serialization format — byte fidelity of the message is the point).
  const escaped = truncated.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return paintScalar(`'${escaped}'`, GREEN, colors);
}

function scalar(value: unknown, colors: boolean): string | null {
  if (typeof value === "string") return formatString(value, colors);
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return paintScalar(String(value), YELLOW, colors);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return null;
}

/**
 * Render a plain-object/array value in the contract shape at the given
 * depth. Non-plain values (class instances, functions, Maps…) degrade to
 * their String() form single-quoted — meta is expected JSON-shaped by
 * contract; the degradation is visible, never silent.
 */
export function formatMetaObject(value: unknown, colors: boolean, depth = 0): string {
  const asScalar = scalar(value, colors);
  if (asScalar !== null) return asScalar;

  const indent = "  ".repeat(depth);
  const inner = "  ".repeat(depth + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const shown = value.slice(0, MAX_ARRAY_LENGTH);
    const lines = shown.map((item) => `${inner}${formatMetaObject(item, colors, depth + 1)}`);
    if (value.length > shown.length) {
      lines.push(`${inner}... ${value.length - shown.length} more items`);
    }
    return `[\n${lines.join(",\n")}\n${indent}]`;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const lines = entries.map(([k, v]) => `${inner}${k}: ${formatMetaObject(v, colors, depth + 1)}`);
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }

  return formatString(String(value), colors);
}
